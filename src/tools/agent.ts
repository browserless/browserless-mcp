import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { z } from 'zod';
import { getConfig } from '../config.js';
import {
  diagnosticString,
  escapeDiagnosticString,
} from '../lib/diagnostic-string.js';
import {
  fileLinkLine,
  mediaOrigin,
  prepareAgentMedia,
} from '../lib/agent-media.js';
import {
  assertAllowedUploadPath,
  InvalidUploadPathError,
} from '../lib/upload-path-guard.js';
import {
  downloadOwner,
  downloadResourceUri,
  downloadUri,
  getDownload,
  storeDownload,
  FILE_TRANSFER_MAX_BYTES,
  NATIVE_ARTIFACT_MAX_BYTES,
  type StoredDownload,
} from '../lib/download-store.js';
import {
  buildAgentWsUrl,
  getActiveSessionByHandle,
  getOrCreateSession,
  send,
  closeSession,
  destroySession,
  detectRepetition,
  isRetryableUpgradeError,
  PERSONA_FIELDS,
  UpgradeError,
  HumanHandoffActiveError,
  preflightAgentCapabilities,
  type ActiveSession,
} from '../lib/agent-client.js';
import { agentCapabilities } from '../lib/agent-capabilities.js';
import type {
  AgentParams,
  ArtifactDelivery,
  ErrorCategory,
  McpConfig,
  PersonaOptions,
  SkillId,
  SnapshotElement,
  SnapshotResult,
  ProfileAuthState,
} from '../@types/types.js';
import {
  categorizeThrown,
  classifyAgentError,
  classifyNavigationResult,
  toAnalyticsCategory,
} from '../lib/error-classifier.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import {
  failureDetails,
  fallbackCodeCategory,
} from '../lib/failure-details.js';
import { defineTool, type ToolRunContext } from '../lib/define-tool.js';
import { RateLimitError } from '../lib/rate-limit.js';
import {
  isPaymentStage,
  markFired,
  renderSkill,
  renderSkills,
  skillsRegistry,
} from '../skills/index.js';
import {
  loadSiteSkill,
  normalizeSiteHost,
  renderSiteSkillList,
  siteRecipeNotice,
  hydrateRemoteSkills,
  verifySkillReceipt,
  type SiteSkill,
  type SkillReceipt,
} from '../skills/sites.js';
import {
  AgentToolParamsSchema,
  basicAgentInputSchema,
  basicAgentParameterReference,
  GenericCommandSchema,
  TypedAgentCommandSchema,
  isTypedAgentMethod,
  DEFAULT_LIVE_URL_INSTRUCTIONS,
} from './schemas.js';
import {
  isCompliant,
  detectVisibleSkills,
  COMPLIANT_SKILLS,
  COMPLIANT_SKILL_TOOL_DESCRIPTION,
  COMPLIANT_AGENT_METHODS,
  CompliantAgentCommandSchema,
  CompliantAgentToolParamsSchema,
} from './compliance.js';
import {
  AGENT_SYSTEM_PROMPT,
  COMPLIANT_AGENT_SYSTEM_PROMPT,
  CONTENT_TRUST_RULE,
  HOSTED_AGENT_SYSTEM_PROMPT,
  SELF_CHECK_DIRECTIVE,
  SKILL_TOOL_DESCRIPTION,
  fileTransferModeNote,
  sessionContinuityNote,
} from '../skills/system-prompt.js';
import {
  buildCrossOriginNotice,
  formatConnectError,
  formatErrorMessage,
  formatSnapshotDiff,
  formatSnapshotDiffPositional,
  indexByIdentity,
  pageSnapshot,
  shownBaseline,
  SNAPSHOT_CHAR_BUDGET,
  normalizeBody,
  sanitizeUpgradeBody,
  untrustedContent,
} from '../lib/agent-format.js';

// export schemas, system prompt, and formatters
export { AgentParamsSchema } from './schemas.js';
export {
  buildCrossOriginNotice,
  formatConnectError,
  formatErrorMessage,
  formatSnapshot,
  normalizeBody,
  sanitizeUpgradeBody,
} from '../lib/agent-format.js';

const SNAPSHOT_METHOD = 'snapshot';

// `page` is the element range the response showed, or undefined when it
// carried the whole snapshot (a diff does: it lists everything not yet shown).
const snapshotStatsOf = (
  snapshot: SnapshotResult,
  page: { start: number; end: number } | undefined,
  response: string,
): Record<string, number | boolean> => ({
  snapshot_elements: snapshot.elements.length,
  snapshot_paged:
    !!page && (page.start > 0 || page.end < snapshot.elements.length),
  response_chars: response.length,
});
const FATAL_CODES = new Set(['BROWSER_CRASHED']);
const CAPTURE_BLOCKED_SUGGESTION = /^CaptureBlocked:/;
const REFUSED_FILL_RECOVERY =
  'No later command in this call was sent. Do not submit the form. Fix the cause above. ' +
  'Take a new snapshot only if no earlier fill succeeded, otherwise page reads are locked. ' +
  'If the selector no longer matches, use one built from the field type, such as ' +
  "input[type='password']. Send this loadSecret again alone, and submit only after it returns ok: true. " +
  'If the cause cannot be fixed from the page, stop and report it.';
const SECRET_SAFE_METHODS = new Set([
  'click',
  'type',
  'select',
  'checkbox',
  'hover',
  'scroll',
  'waitForSelector',
  'waitForTimeout',
  // Result carries only url, status and elapsed time.
  'waitForResponse',
  // Result carries only outcome codes and elapsed time.
  'signInStatus',
  'uploadFile',
  'saveProfile',
  // Vault operations do not read page content or arm the capture gate.
  'saveSecret',
  'findSecrets',
  'updateSecret',
  'reportSkillOutcome',
  'reportOutcome',
  // Not a page action; must be sendable right after a credential fill.
  'reportProfileAuthentication',
  'close',
  // Armed tab replies are projected to identifiers below, never page metadata.
  'getTabs',
  'switchTab',
  'goto',
  'back',
  'forward',
  'reload',
  'waitForNavigation',
]);
// Commands after which a completed top-frame navigation has replaced the page.
const TOP_FRAME_NAVIGATION_METHODS = new Set([
  'goto',
  'back',
  'forward',
  'reload',
  'waitForNavigation',
]);
const withoutFragment = (url: string) => url.split('#')[0];
// The browser retains one PDF; the last one captured replaces the others.
const latestPdfId = (downloads: DownloadEntry[]) =>
  [...downloads].reverse().find((d) => d.pdfDocumentId)?.pdfDocumentId;
const MEDIA_URL_CHANGING_METHODS = new Set([
  ...TOP_FRAME_NAVIGATION_METHODS,
  'switchTab',
  'createTab',
  'closeTab',
  'click',
  'type',
  'select',
  'checkbox',
  'evaluate',
  'uploadFile',
  'pressKey',
]);

export const validateSecretCaptureOrdering = (
  commands: ReadonlyArray<{
    method: string;
    params?: Record<string, unknown>;
  }>,
  initiallyVisible = false,
): void => {
  let secretVisible = initiallyVisible;
  for (const command of commands) {
    if (command.method === 'loadSecret') {
      secretVisible = true;
    } else if (command.method === 'clearSecrets') {
      secretVisible = false;
    } else if (secretVisible && !SECRET_SAFE_METHODS.has(command.method)) {
      throw new Error(
        `${command.method} cannot run after loadSecret while a credential may be on-screen. ` +
          `Move the capture before loadSecret, or run clearSecrets after the fill completes and secret-bearing content is gone from all tabs. Navigation alone does not unlock backend captures.`,
      );
    }
  }
};

export const secretVisibleAfter = (
  visible: boolean,
  method: string,
  result: unknown,
): boolean => {
  if (method === 'loadSecret') {
    return (result as { ok?: unknown } | null)?.ok === true ? true : visible;
  }
  if (
    method === 'clearSecrets' &&
    (result as { ok?: unknown } | null)?.ok === true
  ) {
    return false;
  }
  return visible;
};

const isHostedAutologin = (source?: string, attachSessionId?: string) =>
  source === 'autologin' && attachSessionId !== undefined;

const appendSkills = (
  base: string,
  ids: ReadonlyArray<SkillId>,
  compliant: boolean,
  hosted: boolean,
): string => {
  if (ids.length === 0) return base;
  return `${base}\n\n${renderSkills(ids, compliant, hosted)}`;
};

// Reply extras: auto-injected skill bodies (de-fanged when compliant) + the
// site-recipe pointer (suppressed when compliant). Pure/exported so both branches'
// compliant threading is testable without a live session.
export const buildSurfaceExtras = (
  compliant: boolean,
  triggered: ReadonlyArray<SkillId>,
  currentUrl: string | undefined,
  sitesSurfaced: Set<string>,
  hosted = false,
): { skills: string; siteNotice: string } => ({
  skills: renderSkills(triggered, compliant, hosted),
  siteNotice: compliant ? '' : siteRecipeNotice(currentUrl, sitesSurfaced),
});

const SCREENSHOT_MIME: Record<string, string> = {
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  png: 'image/png',
};

const getScreenshotPayload = (
  result: unknown,
  cmd: { params?: Record<string, unknown> },
): { base64: string; mimeType: string; requestedType: string } | null => {
  const base64 =
    typeof (result as Record<string, unknown> | null)?.base64 === 'string'
      ? ((result as Record<string, unknown>).base64 as string)
      : '';
  if (!base64) return null;

  const requestedType =
    typeof cmd.params?.type === 'string' ? cmd.params.type : 'png';
  return {
    base64,
    mimeType: SCREENSHOT_MIME[requestedType] ?? 'image/png',
    requestedType,
  };
};

/**
 * Build the MCP response for a screenshot command, or null when there's no
 * base64 payload (caller falls back to JSON text). Returns the image as a
 * vision content block (~1.5K tokens) vs. ~67K inlining the base64 as text.
 */
export const formatScreenshotContent = (
  result: unknown,
  cmd: { params?: Record<string, unknown> },
  caption: string,
  skills: string,
): Content[] | null => {
  const payload = getScreenshotPayload(result, cmd);
  if (!payload) return null;
  const { base64, mimeType } = payload;

  const decodedBytes = Math.floor(base64.length * 0.75);
  const sizeLabel =
    decodedBytes >= 1_048_576
      ? `${(decodedBytes / 1_048_576).toFixed(1)} MB`
      : `${Math.round(decodedBytes / 1024)} KB`;

  const captionText = [
    caption.trimEnd(),
    `Screenshot captured (${mimeType}, ~${sizeLabel}).`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const content: Content[] = [
    { type: 'text', text: captionText },
    { type: 'image', data: base64, mimeType },
  ];
  if (skills) content.push({ type: 'text', text: skills });
  return content;
};

type DownloadEntry = {
  filename?: string;
  mimeType?: string;
  size?: number;
  data?: string;
  error?: string;
  maxBytes?: number;
  sourceUrl?: string;
  pdfDocumentId?: string;
  inProgress?: boolean;
  receivedBytes?: number;
  totalBytes?: number;
};

const fmtBytes = (n?: number): string =>
  typeof n !== 'number'
    ? '?'
    : n >= 1_048_576
      ? `${(n / 1_048_576).toFixed(1)}MB`
      : `${Math.round(n / 1024)}KB`;

export const formatAgentCommandLog = (cmd: {
  method: string;
  params: Record<string, unknown>;
}): string => {
  const params =
    cmd.method === 'saveSecret' || cmd.method === 'updateSecret'
      ? { ...cmd.params, password: '[REDACTED]', website: '[REDACTED]' }
      : cmd.params;
  return `agent: ${cmd.method} ${JSON.stringify(params)}`;
};

// Still-downloading entry: report progress so the caller knows to touch the
// browser again to collect it (no bytes, nothing to save yet).
const describeInProgressDownload = (d: DownloadEntry): string => {
  const got = fmtBytes(d.receivedBytes);
  const total =
    d.totalBytes && d.totalBytes > 0 ? ` / ${fmtBytes(d.totalBytes)}` : '';
  return `${d.filename ?? 'file'} — downloading (${got}${total}); touch the browser again to collect it`;
};

const MAX_UPLOAD_MB = FILE_TRANSFER_MAX_BYTES / (1024 * 1024);

const uploadTooLarge = (name: string, bytes: number): UserError =>
  new UserError(
    `Upload file "${name}" is ${bytes} bytes, over the ${MAX_UPLOAD_MB}MB limit.`,
  );

// Read a regular file without ever buffering more than the transfer limit:
// check its size through the open descriptor, then cap the read itself so a
// file that grows after the check still can't exceed the limit.
const readUploadFile = async (path: string, name: string): Promise<Buffer> => {
  // Nonblocking open lets us reject FIFOs without waiting for a writer.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Upload must be a regular file.');
    if (stat.size > FILE_TRANSFER_MAX_BYTES) {
      throw uploadTooLarge(name, stat.size);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    // Inclusive end: at most one overflow byte, even if the file grows.
    const stream = file.createReadStream({
      autoClose: false,
      start: 0,
      end: FILE_TRANSFER_MAX_BYTES,
    });
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > FILE_TRANSFER_MAX_BYTES) throw uploadTooLarge(name, size);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally {
    // A close failure must not mask the read result or the size error.
    await file.close().catch(() => {});
  }
};

// Resolve each uploadFile entry to base64 `content` (from `content`, a prior
// `handle`, or a local `path` in stdio) so the model never emits base64 itself.
export const normalizeUploadCommand = async (
  cmd: { method: string; params: Record<string, unknown> },
  transport: McpConfig['transport'],
  mcpBaseUrl: string | undefined,
  token: string,
  artifactDelivery?: ArtifactDelivery,
): Promise<void> => {
  if (cmd.method !== 'uploadFile') return;
  const files = cmd.params.files;
  if (!Array.isArray(files)) return;
  for (const file of files) {
    if (!file || typeof file !== 'object') continue;
    const f = file as Record<string, unknown>;
    if (typeof f.content === 'string' && f.content) continue;

    let buf: Buffer;
    let defaultName: string;

    if (typeof f.handle === 'string' && f.handle) {
      const record = getDownload(f.handle, downloadOwner(token));
      if (!record) {
        throw new UserError(
          `Unknown upload handle "${f.handle}". Pass a handle returned by ` +
            `getDownloads, or supply base64 "content".`,
        );
      }
      defaultName = record.filename;
      try {
        buf = await readUploadFile(record.path, defaultName);
      } catch (e: unknown) {
        if (e instanceof UserError) throw e;
        throw new UserError(
          `Upload handle "${f.handle}" could not be read; it may have ` +
            'expired. Stage the file again and pass the new handle.',
        );
      }
      if (f.mimeType === undefined) f.mimeType = record.mimeType;
      delete f.handle;
    } else if (typeof f.path === 'string' && f.path) {
      if (transport !== 'stdio') {
        if (artifactDelivery === 'mcp-resource') {
          throw new UserError(
            'Local file uploads are unsupported in this native HTTP profile: ' +
              'the server cannot read your filesystem and native staging is disabled. ' +
              'An existing unconsumed download handle can be reused with uploadFile. ' +
              'Otherwise report the limitation; do not read local credentials, ' +
              'substitute a shell upload, or inline file bytes.',
          );
        }
        const base = mcpBaseUrl ?? '<MCP_BASE_URL>';
        throw new UserError(
          'uploadFile "path" is not available in HTTP mode (the server can\'t ' +
            'read your filesystem). Stage the file once over HTTP, then pass the ' +
            'returned handle — do NOT base64 it through the conversation:\n' +
            `  curl -fsS -F file=@"${f.path}" "${base}/upload" -H "Authorization: Bearer \${BROWSERLESS_TOKEN:?Set BROWSERLESS_TOKEN locally to the MCP session token}"\n` +
            'then: uploadFile { files: [{ handle: "<handle from the response>" }] }',
        );
      }
      const { uploadDirs } = getConfig();
      let path: string;
      try {
        path = assertAllowedUploadPath(f.path, uploadDirs);
      } catch (error) {
        if (!(error instanceof InvalidUploadPathError)) throw error;
        throw new UserError(
          `Upload path "${f.path}" is not allowed or could not be resolved. ` +
            `Allowed upload directories: ${uploadDirs.join(', ')}. ` +
            'Ask the local operator to configure BROWSERLESS_UPLOAD_DIRS, or use ' +
            'the HTTP /upload staging flow and pass the returned handle.',
        );
      }
      defaultName = basename(path);
      try {
        buf = await readUploadFile(path, defaultName);
      } catch (e: unknown) {
        if (e instanceof UserError) throw e;
        throw new UserError(
          `Failed to read upload file "${path}": ` +
            (e instanceof Error ? e.message : String(e)),
        );
      }
      delete f.path;
    } else {
      continue;
    }

    f.content = buf.toString('base64');
    if (!f.name) f.name = defaultName;
  }
};

const describeFailedDownload = (d: DownloadEntry, native = false): string => {
  let s =
    `${d.filename ?? 'unknown'}: ${d.error ?? 'no data'}` +
    (d.maxBytes ? ` (max ${d.maxBytes} bytes)` : '');
  // Over-cap files can't go through the transfer flow — point at the source so
  // the caller can fetch it directly (e.g. curl) if it has network access.
  if (!native && d.error === 'FileTooLarge' && d.sourceUrl) {
    s += ` — too large to transfer; fetch directly: ${d.sourceUrl}`;
  }
  return s;
};

// Persist a download to the server's filesystem (out of the model's context),
// tagged to the MCP session for cleanup. Returns null for failed/empty entries.
const persistDownload = async (
  d: DownloadEntry,
  token: string | undefined,
  sessionId?: string,
): Promise<Awaited<ReturnType<typeof storeDownload>> | null> => {
  if (d.error || d.data === undefined || !d.filename) return null;
  return storeDownload(
    d.filename,
    d.mimeType ?? 'application/octet-stream',
    Buffer.from(d.data, 'base64'),
    downloadOwner(token ?? ''),
    sessionId,
  );
};

type FormatOpts = {
  transport: McpConfig['transport'];
  sessionId?: string;
  mcpBaseUrl?: string;
  token?: string;
  sessionOpen?: boolean;
  compliant?: boolean;
  artifactDelivery?: ArtifactDelivery;
  onUsableDownload?: () => void;
  // Set only when the file may get a link that works without the API token.
  link?: FileLink;
};

export type FileLink = { owner: string; complianceMode?: boolean };

// ponytail: selector and last-snapshot heuristic; a credential typed into a
// field that neither its selector nor the last snapshot marks still gets a link.
export const CREDENTIAL_FIELD = /pass|pwd|otp|mfa|2fa|one-time-code/i;

const CREDENTIAL_METHODS = new Set([
  'loadSecret',
  'liveURL',
  'saveSecret',
  'updateSecret',
]);

export const mayCarryCredential = (
  cmd: { method: string; params: Record<string, unknown> },
  snapshot: SnapshotElement[] = [],
): boolean => {
  if (CREDENTIAL_METHODS.has(cmd.method)) return true;
  if (cmd.method !== 'type') return false;
  const selector = String(cmd.params.selector);
  // Snapshots may prefix the tag (`input#field`) where the caller omits it.
  const bare = (s: string) => s.replace(/^[a-z][\w-]*(?=[#.[])/i, '');
  const field = snapshot.find(
    (el) =>
      bare(el.selector) === bare(selector) ||
      (!!el.id && `#${el.id}` === selector),
  );
  return (
    CREDENTIAL_FIELD.test(selector) ||
    field?.type === 'password' ||
    CREDENTIAL_FIELD.test(field?.autocomplete ?? '')
  );
};

/** Link settings for files that cannot come from a signed-in browser. */
export const fileLinkFor = (
  config: Pick<McpConfig, 'complianceMode'>,
  owner: string,
  signedIn: boolean,
): FileLink | undefined =>
  signedIn ? undefined : { owner, complianceMode: config.complianceMode };

// stdio: file is already on the local disk → return its path (reuse as
// uploadFile { path }). http: a one-hour link when allowed, else a single-use
// GET URL tied to the MCP session; base64 never enters context.
export const describeReadyDownload = async (
  record: StoredDownload,
  opts: FormatOpts,
): Promise<string> => {
  if (opts.transport === 'stdio') {
    return (
      `${record.path} (${record.mimeType}, ${record.size} bytes) — ` +
      `reuse as uploadFile { path: "${record.path}" }`
    );
  }
  if (opts.artifactDelivery === 'mcp-resource') {
    if (record.size > NATIVE_ARTIFACT_MAX_BYTES) {
      return `${record.filename} (${record.mimeType}, ${record.size} bytes): exceeds the ${NATIVE_ARTIFACT_MAX_BYTES}-byte native transfer limit. Saving is unsupported in this profile. Do not read the resource, fetch local credentials, inline its bytes, or regenerate automatically.`;
    }
    return [
      `delivery: mcp-resource`,
      `    handle: ${downloadUri(record.id)}`,
      `    resourceUri: ${downloadResourceUri(record)}`,
      `    filename: ${record.filename}`,
      `    mimeType: ${record.mimeType}`,
      `    size: ${record.size}`,
      `    expiresAt: ${new Date(record.expiresAt).toISOString()}`,
      '    Save only through a verified client resource-to-disk tool, then use its saved-file path; check existence and byte count before reporting success. If unavailable or unverified, report unsupported saving. Do not read local credentials or fall back to shell authentication or inline bytes. Single use across MCP and HTTP; session cleanup may invalidate it earlier. If delivery fails after consumption, do not regenerate automatically.',
    ].join('\n');
  }
  const reuse = `    or reuse: uploadFile { files: [{ handle: "${downloadUri(record.id)}" }] }`;
  const share = opts.link;
  // A failed copy falls back to the single-use link below.
  const link = share
    ? await readFile(record.path)
        .then((body) =>
          fileLinkLine(
            {
              transport: opts.transport,
              mcpBaseUrl: opts.mcpBaseUrl ?? '',
              complianceMode: !!share.complianceMode,
            },
            share.owner,
            { mimeType: record.mimeType, filename: record.filename, body },
          ),
        )
        .catch(() => undefined)
    : undefined;
  if (link)
    return `${record.filename} (${record.mimeType}, ${record.size} bytes)\n    ${link}\n${reuse}`;
  const baseUrl = URL.parse(opts.mcpBaseUrl ?? '');
  const base =
    baseUrl &&
    ['http:', 'https:'].includes(baseUrl.protocol) &&
    !/[?#]/.test(baseUrl.href)
      ? baseUrl.href.replace(/\/+$/, '')
      : '<MCP_BASE_URL>';
  return (
    `${record.filename} (${record.mimeType}, ${record.size} bytes)\n` +
    (base === '<MCP_BASE_URL>'
      ? '    Replace <MCP_BASE_URL> with the absolute HTTP(S) URL of your MCP server, without a query or fragment.\n'
      : '') +
    `    save it:  curl -fsS "${base}/download/${record.id}" -H "Authorization: Bearer \${BROWSERLESS_TOKEN:?Set BROWSERLESS_TOKEN locally to the MCP session token}" -o "${record.filename}"   (single use)\n` +
    reuse
  );
};

// Surface captured downloads as metadata + how to retrieve them (never bytes).
export const formatDownloads = async (
  downloads: DownloadEntry[],
  prefix: string,
  skills: string,
  opts: FormatOpts,
): Promise<Content[]> => {
  const lines: string[] = [];
  const retainedPdfId = latestPdfId(downloads);
  for (const d of downloads) {
    if (d.inProgress) {
      lines.push(`- ${describeInProgressDownload(d)}`);
      opts.onUsableDownload?.();
      continue;
    }
    try {
      const record = await persistDownload(d, opts.token, opts.sessionId);
      if (
        record &&
        (opts.artifactDelivery !== 'mcp-resource' ||
          record.size <= NATIVE_ARTIFACT_MAX_BYTES)
      )
        opts.onUsableDownload?.();
      lines.push(
        `- ${record ? await describeReadyDownload(record, opts) : describeFailedDownload(d, opts.artifactDelivery === 'mcp-resource')}`,
      );
    } catch {
      // A drained invalid file must not hide handles for the other files.
      lines.push(`- ${d.filename ?? 'unknown'}: download persistence failed.`);
    }
    if (
      !opts.compliant &&
      d.pdfDocumentId &&
      d.pdfDocumentId === retainedPdfId
    ) {
      if (opts.sessionOpen) opts.onUsableDownload?.();
      lines.push(
        opts.sessionOpen
          ? `  Embedded PDF text: readPdf ${JSON.stringify({ documentId: d.pdfDocumentId })}. Keep this session open; the ID expires on close or when another PDF is captured.`
          : '  PDF reading requires `keepSessionAlive: true` on the initial call; this browser session is closed and its PDF ID has expired.',
      );
    }
  }
  const header =
    opts.transport === 'stdio' ||
    opts.artifactDelivery === 'mcp-resource' ||
    (opts.link && !lines.some((line) => line.includes('(single use)')))
      ? 'Downloads:'
      : 'Downloads (save the ones you need — each GET works once):';
  const text = downloads.length
    ? `${prefix}${header}\n${lines.join('\n')}`
    : `${prefix}No new downloads.`;
  const content: Content[] = [{ type: 'text', text }];
  if (skills) content.push({ type: 'text', text: skills });
  return content;
};

// persist the bytes we already got back to the download store and surface a reusable handle
export const formatScreenshotToDisk = async (
  result: unknown,
  cmd: { params?: Record<string, unknown> },
  caption: string,
  skills: string,
  opts: FormatOpts,
): Promise<Content[] | null> => {
  const payload = getScreenshotPayload(result, cmd);
  if (!payload) return null;
  const { base64, mimeType, requestedType } = payload;
  const ext = requestedType === 'jpeg' ? 'jpg' : requestedType;

  const record = await storeDownload(
    `screenshot.${ext}`,
    mimeType,
    Buffer.from(base64, 'base64'),
    downloadOwner(opts.token ?? ''),
    opts.sessionId,
  );

  const text = [
    caption.trimEnd(),
    `Screenshot saved to disk (not shown inline):\n- ${await describeReadyDownload(record, opts)}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const content: Content[] = [{ type: 'text', text }];
  if (skills) content.push({ type: 'text', text: skills });
  return content;
};

/** Persist stopRecording's WebM outside model context and return a handle. */
export const persistRecording = async (
  result: unknown,
  token: string | undefined,
  sessionId: string | undefined,
): Promise<unknown> => {
  const value = (result as { value?: string } | null)?.value;
  // No payload (recording failed / nothing captured) → leave the result as-is
  // so the error surfaces to the caller unchanged.
  if (!value) return result;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const decodedBytes = Math.floor((value.length * 3) / 4) - padding;
  if (decodedBytes > FILE_TRANSFER_MAX_BYTES) {
    return {
      recording: false,
      error:
        `Recording is ${decodedBytes} bytes, over the ` +
        `${FILE_TRANSFER_MAX_BYTES}-byte download limit — record a shorter clip.`,
    };
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.byteLength > FILE_TRANSFER_MAX_BYTES) {
    return {
      recording: false,
      error:
        `Recording is ${buf.byteLength} bytes, over the ` +
        `${FILE_TRANSFER_MAX_BYTES}-byte download limit — record a shorter clip.`,
    };
  }
  return {
    recording: true,
    download: await storeDownload(
      'recording.webm',
      'video/webm',
      buf,
      downloadOwner(token ?? ''),
      sessionId,
    ),
  };
};

// Surface a persisted recording as a single-use download handle (never bytes).
export const formatRecordingToDisk = async (
  result: unknown,
  caption: string,
  skills: string,
  opts: FormatOpts,
): Promise<Content[]> => {
  const r = result as { download?: StoredDownload; error?: string } | null;
  const text = r?.download
    ? [
        caption.trimEnd(),
        `Recording saved to disk (not shown inline):\n- ${await describeReadyDownload(
          r.download,
          opts,
        )}`,
      ]
        .filter(Boolean)
        .join('\n\n')
    : `${caption}${r?.error ?? 'Recording failed.'}`;

  const content: Content[] = [{ type: 'text', text }];
  if (skills) content.push({ type: 'text', text: skills });
  return content;
};

type SkillToolParams = { id?: string; site?: string };

export const buildSkillEventProps = (
  params: SkillToolParams,
  body: string,
  loaded?: { skill: SiteSkill; receipt?: SkillReceipt },
): Record<string, unknown> => {
  const listingSite = params.site !== undefined;
  const normalizedSite = listingSite
    ? normalizeSiteHost(params.site!) || params.site
    : undefined;
  const trimmedId = params.id?.trim() ?? '';
  const siteSkillLoad = !listingSite && trimmedId.includes('/');
  return {
    skill: params.id ?? `site:${normalizedSite}`,
    skill_action: listingSite ? 'list_site' : 'load',
    site_skill: listingSite || siteSkillLoad,
    host: listingSite
      ? normalizedSite
      : siteSkillLoad
        ? normalizeSiteHost(
            trimmedId.replace(/^https?:\/\//i, '').split('/')[0],
          ) || trimmedId.split('/')[0]
        : undefined,
    success: !!body,
    ...(loaded?.receipt
      ? {
          loaded_version: loaded.receipt.loaded_version,
          domain: loaded.skill.host,
          task: loaded.skill.slug,
        }
      : {}),
  };
};

const SkillToolParamsSchema = z
  .object({
    id: z
      .string()
      .optional()
      .describe(
        'The skill to load: an in-house skill id (see tool description) OR a ' +
          'site recipe id "host/slug" returned by a prior `site` lookup.',
      ),
    site: z
      .string()
      .optional()
      .describe(
        'A page host (e.g. "ebay.com"). Lists any site-specific recipes tuned ' +
          'for that host as pointers — then load one with its id.',
      ),
  })
  .refine((d) => !!d.id || !!d.site, {
    message:
      'Provide either `id` (load a skill) or `site` (list site recipes).',
  });

// Boundary type for both schemas: method/params are the full-only single-command
// passthrough (absent when compliant), so optional here and read undefined-safely.
export type AgentToolParams = Omit<AgentParams, 'method' | 'params'> & {
  method?: string;
  params?: Record<string, unknown>;
};

export const closeReminder = (
  compliant: boolean,
  basicTarget = false,
): string =>
  `This kept-alive browser holds a concurrency slot until closed or reaped when idle. ` +
  `When the task is done or you are giving up, and you have seen the final results, end your last batch with ` +
  (compliant || basicTarget
    ? ''
    : '`reportSkillOutcome` (only if you loaded a site recipe; its footer has the exact call), then ') +
  `\`{ "method": "reportOutcome", "params": { "success": <bool> } }\`, then ` +
  (compliant
    ? 'send `{ "method": "close" }` as its own call'
    : '`{ "method": "close" }` as the last command') +
  ` — or, if the user may want to keep ` +
  `browsing, ask them before leaving it open.`;

const oneShotClosedNotice = (handle: string, reported: boolean): string =>
  'Browser session closed (one-shot). ' +
  (reported
    ? ''
    : `Once you've checked these results, report whether the task worked: call browserless_agent with \`{ "sessionId": "${handle}", "rationale": "Reporting the result", "commands": [{ "method": "reportOutcome", "params": { "success": <bool> } }] }\`. This opens no browser; use this id only for that report. `) +
  'If you still needed this browser, ' +
  'set `keepSessionAlive: true` on your FIRST call next time.';

export const SAVED_LOGIN_REMINDER =
  'Saved-login check still pending: before any login actions, send ' +
  '`{ "method": "reportProfileAuthentication", "params": { "checkpointId": "<host>:first-page", ' +
  '"outcome": "<authenticated | login_required | challenge | unknown>", "newLoginActivity": false } }` ' +
  'as the first command of your next batch, then continue the task (end a batch with `snapshot` first if you have not taken one).';

type SavedLoginOutcome = 'login_required' | 'challenge' | 'unknown';

const SAVED_LOGIN_RESAVE =
  'offer to sign them in again, following auth-profile, and report the new sign-in. If that result says "Saved login works", send the save command it gives without a second question. Otherwise ask before replacing a saved profile. For a profile imported from their own browser, follow the Dead login step in profile-import instead.';

export const savedLoginSaveNotice = (profile: string): string =>
  'Saved login works. Keep it fresh: before `close`, send ' +
  `\`{ "method": "saveProfile", "params": { "name": ${JSON.stringify(profile)}, "overwrite": true } }\` ` +
  'and check for `ok: true`. The profile keeps its other sites. No need to ask first, and do not create a copy. Skip it only if the user asked you not to change the profile, or this browser is now signed in to a different account than the profile was made for.';

export const savedLoginNotice = (
  outcome: SavedLoginOutcome,
  host: string | undefined,
  profile: string | undefined,
): string => {
  const site = host ?? 'this site';
  const saved = profile ? `saved profile "${profile}"` : 'saved profile';
  const expectedAccess = `If the user expects this profile to be signed in to ${site}, or if ${site} is a sign-in redirect for a site the user expected the profile to restore access to,`;
  switch (outcome) {
    case 'login_required':
      return `Saved login did not work: the ${saved} opened ${site}, but the first page was signed out. If you picked this profile yourself, call browserless_profiles with \`site\` once and try one other profile that fits the same account. ${expectedAccess} tell them first that their saved login did not restore the expected access. Then ${SAVED_LOGIN_RESAVE}`;
    case 'challenge':
      return `Saved login blocked: ${site} showed a captcha or verification check when the ${saved} opened it, so the saved login could not be confirmed. ${expectedAccess} tell them this before any other answer. If the check does not clear, ${SAVED_LOGIN_RESAVE}`;
    case 'unknown':
      return `Saved login not confirmed: the ${saved} opened ${site} without any visible signed-in evidence. If the user expected signed-in access for this task and either the requested content is missing or you notice a Log in or Sign in link, tell them first that their saved login may not work any more, and ${SAVED_LOGIN_RESAVE} Otherwise continue the task.`;
  }
};

export const SKILL_OUTCOME_NOT_RECORDED =
  "Skill outcome not recorded: the browser session had already closed, and a skill outcome is only accepted from the browser that visited the site. No browser was opened. Don't resend it now; next time, send reportSkillOutcome in a batch while the browser is still open (before close).";

const hostOf = (url: unknown): string | undefined => {
  try {
    return typeof url === 'string'
      ? new URL(url).hostname.toLowerCase() || undefined
      : undefined;
  } catch {
    return undefined;
  }
};

export const reportedProfileHost = (
  state: Pick<
    ProfileAuthState,
    'targetHosts' | 'activeTargetId' | 'activeHost'
  >,
  targetId: string | undefined,
): string | undefined =>
  targetId
    ? (state.targetHosts.get(targetId) ??
      (targetId === state.activeTargetId ? state.activeHost : undefined))
    : state.activeHost;

export const nextProfileAuthState = (
  state: ProfileAuthState | undefined,
  hasProfile: boolean,
  commands: Array<{
    method: string;
    params?: Record<string, unknown>;
    result?: unknown;
  }>,
  landedUrl?: string,
  activeTargetId?: string | null,
): ProfileAuthState | undefined => {
  if (!hasProfile) return undefined;
  const next: ProfileAuthState = {
    pendingHosts: new Set(state?.pendingHosts),
    reportedHosts: new Set(state?.reportedHosts),
    targetHosts: new Map(state?.targetHosts),
    activeTargetId: state?.activeTargetId ?? activeTargetId,
    activeHost: state?.activeHost,
    saveDue: state?.saveDue,
  };
  const arm = (host: string | undefined): void => {
    if (host && !next.reportedHosts.has(host)) next.pendingHosts.add(host);
  };
  for (const { method, params, result } of commands) {
    if (method === 'reportProfileAuthentication') {
      const report = result as
        { recorded?: boolean; saveRecommended?: true } | undefined;
      if (report?.recorded !== true) continue;
      if (params?.outcome !== 'unknown')
        next.saveDue = report.saveRecommended === true;
      const target = params?.targetId as string | undefined;
      // checkpointId is an opaque label, not evidence of the reported page.
      const host = reportedProfileHost(next, target);
      if (host) {
        next.reportedHosts.add(host);
        next.pendingHosts.delete(host);
      }
      continue;
    }
    if (
      method === 'saveProfile' &&
      (result as { ok?: boolean } | undefined)?.ok === true
    ) {
      next.saveDue = false;
    }
    // Network waits return a request URL, which may be on another host.
    if (method === 'waitForRequest' || method === 'waitForResponse') continue;
    const page = result as
      | (Partial<SnapshotResult> & {
          targetId?: string;
          success?: boolean;
          active?: boolean;
        })
      | undefined;
    const activeTarget =
      page?.activeTargetId ??
      (page?.targetId &&
      ((method === 'switchTab' && page.success === true) ||
        (method === 'createTab' && (page.active ?? params?.activate ?? true)))
        ? page.targetId
        : undefined);
    for (const tab of page?.tabs ?? []) {
      const host = hostOf(tab.url);
      if (host) next.targetHosts.set(tab.targetId, host);
    }
    if (activeTarget != null) {
      next.activeTargetId = activeTarget;
      next.activeHost = next.targetHosts.get(activeTarget);
    }
    const target = (params?.targetId ??
      page?.targetId ??
      next.activeTargetId) as string | undefined;
    const host =
      hostOf(page?.url) ??
      (method === 'goto' || method === 'createTab'
        ? hostOf(params?.url)
        : undefined);
    if (host) {
      if (target) next.targetHosts.set(target, host);
      if (!target || target === next.activeTargetId) next.activeHost = host;
      arm(host);
    }
  }
  const landedHost = hostOf(landedUrl);
  if (landedHost) {
    next.activeHost = landedHost;
    arm(landedHost);
  }
  return next;
};

const isReportOnly = (commands: Array<{ method: string }>): boolean =>
  commands.every((c) =>
    ['reportOutcome', 'reportSkillOutcome', 'close'].includes(c.method),
  ) &&
  commands.some((c) =>
    ['reportOutcome', 'reportSkillOutcome'].includes(c.method),
  );

// Both transports: the minted handle is the only way back, so stdio needs it too —
// its old process-wide key was what collided concurrent tasks.
const sessionLine = (
  session: { handle: string },
  compliant: boolean,
  basicTarget = false,
): string =>
  `sessionId: ${session.handle} — pass this back as \`sessionId\` on your next ` +
  `browserless_agent call to continue this kept-alive browser without repeating ` +
  `\`keepSessionAlive: true\`. New calls without a handle are one-shot by default. ` +
  closeReminder(compliant, basicTarget);

export type AgentRunReplies = {
  sessionLine: typeof sessionLine;
  oneShotClosedNotice: typeof oneShotClosedNotice;
};
export interface AgentRunOptions {
  toolName: string;
  replies: AgentRunReplies;
  extras: boolean;
  closeAfter: 'success' | 'always';
  resultProps?: (results: AgentRunResult['results']) => Record<string, unknown>;
}
export interface AgentRunResult {
  content: Content[];
  link?: FileLink;
  results: Array<{
    method: string;
    params: Record<string, unknown>;
    result?: unknown;
    pageUrl?: string;
  }>;
}
export class AgentRunError extends UserError {
  constructor(
    message: string,
    readonly reason: {
      kind: 'connect' | 'command' | 'navigation' | 'transport';
      detail: string;
      status?: number;
      code?: string;
      classifyDetail?: string;
    },
  ) {
    super(message);
  }

  get apiStatus(): number | undefined {
    return this.reason.kind === 'connect' ? this.reason.status : undefined;
  }

  get apiCode(): string | undefined {
    return this.reason.code;
  }

  get apiDetail(): string {
    return this.reason.classifyDetail ?? this.reason.detail;
  }

  static fromConnectError(error: unknown): AgentRunError {
    const normalized =
      error instanceof UpgradeError
        ? normalizeBody(error.body)
        : error instanceof Error
          ? error.message
          : String(error);
    return new AgentRunError(formatConnectError(error), {
      kind: 'connect',
      status: error instanceof UpgradeError ? error.statusCode : undefined,
      detail:
        error instanceof UpgradeError
          ? sanitizeUpgradeBody(error.body)
          : normalized,
      classifyDetail: normalized,
    });
  }
}
export const AGENT_RUN_OPTIONS: AgentRunOptions = {
  toolName: 'browserless_agent',
  replies: { sessionLine, oneShotClosedNotice },
  extras: true,
  closeAfter: 'success',
};

const basicSkills = new Set<string>(['modals', 'dynamic-content', 'tabs']);
const unsupportedAgentOptions = (options: string[]) =>
  `The connected agent endpoint does not support: ${options.join(', ')}. Remove these options and retry.`;

export function registerAgentTools(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
  discoverOnCall = false,
): void {
  const compliant = isCompliant(config);
  const discover = async (apiUrl: string, token?: string) => {
    const manifest = await agentCapabilities(config, apiUrl, token);
    const basic =
      manifest?.capabilities['enterprise-session-options']?.available === false;
    return { manifest, basic };
  };

  // Compliant: drop circumvention/autologin recipes from the enum + omit the
  // `site` lookup (arbitrary recipes can prescribe proxy/evaluate/login) — vetted skills only.
  const compliantSkillIds = skillsRegistry
    .map((s) => s.id)
    .filter((id) => COMPLIANT_SKILLS.has(id));
  // z.enum([]) doesn't throw (all-rejecting schema) — fail loudly at boot instead.
  // The destructure also gives z.enum a non-empty tuple, dropping the cast.
  if (compliantSkillIds.length === 0) {
    throw new Error('Compliant surface has no allowlisted skills configured.');
  }
  const [firstSkillId, ...restSkillIds] = compliantSkillIds;
  const compliantSkillParamsSchema = z
    .object({
      id: z
        .enum([firstSkillId, ...restSkillIds])
        .describe(
          'The skill to load (see tool description for the full list).',
        ),
    })
    .strict();

  defineTool<SkillToolParams, string>(server, config, analytics, {
    name: 'browserless_skill',
    description: compliant
      ? COMPLIANT_SKILL_TOOL_DESCRIPTION
      : SKILL_TOOL_DESCRIPTION,
    ...(!compliant && {
      surfaceForSession: async (session) =>
        (
          await discover(
            session?.apiUrl ?? config.browserlessApiUrl,
            session?.token ?? config.browserlessToken,
          )
        ).basic
          ? {
              inputSchema: z.toJSONSchema(
                z.strictObject({ id: z.enum([...basicSkills]) }),
                { target: 'draft-7', io: 'input' },
              ),
            }
          : undefined,
      describeForSession: async (session) => {
        const token = session?.token ?? config.browserlessToken;
        const apiUrl = session?.apiUrl ?? config.browserlessApiUrl;
        const target = token ? await discover(apiUrl, token) : undefined;
        if (target?.basic) {
          return `Load a Browserless agent skill by id: ${[...basicSkills].join(', ')}.`;
        }
        return SKILL_TOOL_DESCRIPTION;
      },
    }),
    parameters: compliant
      ? (compliantSkillParamsSchema as z.ZodType<SkillToolParams>)
      : SkillToolParamsSchema,
    annotations: {
      title: 'Load Browserless Skill',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: async ({
      params,
      analytics,
      mcpSource,
      token,
      apiUrl,
      sessionId,
      attachSessionId,
    }) => {
      const id = params.id ?? '';
      const hosted = isHostedAutologin(mcpSource.source, attachSessionId);
      if (
        !compliant &&
        (params.site !== undefined || !basicSkills.has(id)) &&
        (await discover(apiUrl, token)).basic
      ) {
        if (params.site !== undefined)
          throw new UserError(
            'Site recipes are not available on this endpoint.',
          );
        throw new UserError(`Skill "${id}" is not available on this endpoint.`);
      }
      // Compliant: no `site` recipes; only allowlisted in-house skills. The enum
      // already blocks other ids — this guard is defense-in-depth for a bypass.
      if (compliant && !COMPLIANT_SKILLS.has(id as SkillId)) {
        throw new UserError(`Skill "${id}" is not available on this endpoint.`);
      }
      // Site recipes live in the remote bucket; hydrate the host before lookup.
      // Normalize full URLs, paths, ports, and www. prefixes so lookups never
      // build malformed "https://https://..." URLs or miss the host manifest.
      const rawSiteHost =
        params.site !== undefined
          ? params.site
          : id.trim().includes('/')
            ? id
                .trim()
                .replace(/^https?:\/\//i, '')
                .split('/')[0]
            : '';
      const siteHost = normalizeSiteHost(rawSiteHost);
      if (!compliant && siteHost) {
        await hydrateRemoteSkills(
          `https://${siteHost}`,
          apiUrl,
          token,
          config,
          undefined,
          (event) =>
            analytics?.fireSkillRetrieval(token, event, mcpSource.source),
        );
      }
      const loaded =
        !compliant && params.site === undefined && id.includes('/')
          ? (loadSiteSkill(id, { token, mcpSessionId: sessionId }) ?? undefined)
          : undefined;
      const body = compliant
        ? renderSkill(id as SkillId, true, hosted)
        : params.site !== undefined
          ? renderSiteSkillList(siteHost || params.site)
          : renderSkill(id as SkillId, false, hosted) || loaded?.body || '';
      analytics?.fireSkill(token, {
        ...buildSkillEventProps(params, body, loaded),
        api_url: apiUrl,
        ...mcpSource,
      });
      return body;
    },
    format: (body, params) => {
      if (body) return [{ type: 'text' as const, text: body }];
      if (params.site !== undefined) {
        return [
          {
            type: 'text' as const,
            text: `No site recipe found for "${params.site}". Plan the steps yourself: goto, then snapshot.`,
          },
        ];
      }
      throw new UserError(`Unknown skill id: ${params.id}`);
    },
  });

  const fullDescriptionSuffix =
    fileTransferModeNote(config.transport, config.mcpBaseUrl) +
    SELF_CHECK_DIRECTIVE +
    sessionContinuityNote(config.transport) +
    (config.transport === 'httpStream'
      ? ' When blocked by a step requiring human input, stop browser actions and keep the existing session open. If your client renders MCP Apps widgets (inline viewers in the conversation), call browserless_live_url with action handoff, that sessionId, and specific plain-text instructions; display its viewRef with browserless_show; ask the person to complete the step, click Done in the viewer, then reply here; on their return, check handoff_status with the viewRef and resume with a fresh snapshot in the same session only after reason userDone. If your client does not render MCP Apps widgets, or you cannot tell, do not call handoff (it returns an error there): run the liveURL command with interactable: true and specific instructions as the last command of its call with keepSessionAlive: true, give the person the returned link, ask them to complete the step, click Done, then reply here, and resume with a fresh snapshot in the same session after they confirm. Either way, do not continue automation or create another browser while waiting. For userFailed, expiry, disconnection, or unavailable status, explain the outcome and ask how to proceed; do not assume success.'
      : '') +
    (mediaOrigin(config)
      ? ' Media-producing calls may return an exact viewRef in text. When the user wants to see captured screenshots or a completed video, call browserless_show with that reference. It displays the existing capture and never repeats browser actions.'
      : '');
  const baseDescription =
    'Execute browser commands on the connected Browserless target. Ground selectors in observed page content and read the result after navigation or a page-changing action. Use keepSessionAlive and the returned sessionId to continue a multi-step task. Close the browser when finished.' +
    `\n\n${CONTENT_TRUST_RULE}` +
    SELF_CHECK_DIRECTIVE;

  defineTool<AgentToolParams, Content[]>(server, config, analytics, {
    name: 'browserless_agent',
    analyticsDefaults: { session_reused: false, session_age_ms: 0 },
    description: compliant
      ? COMPLIANT_AGENT_SYSTEM_PROMPT +
        SELF_CHECK_DIRECTIVE +
        sessionContinuityNote(config.transport)
      : baseDescription,
    ...(!compliant && {
      surfaceForSession: async (session) =>
        (
          await discover(
            session?.apiUrl ?? config.browserlessApiUrl,
            session?.token ?? config.browserlessToken,
          )
        ).basic
          ? { inputSchema: basicAgentInputSchema }
          : undefined,
      describeForSession: async (session) => {
        const token = session?.token ?? config.browserlessToken;
        const apiUrl = session?.apiUrl ?? config.browserlessApiUrl;
        const { manifest, basic } = await discover(apiUrl, token);
        const fullDescription =
          (isHostedAutologin(session?.source, session?.attachSessionId)
            ? HOSTED_AGENT_SYSTEM_PROMPT
            : AGENT_SYSTEM_PROMPT) + fullDescriptionSuffix;
        if (!manifest) return fullDescription;
        const available = (name: string) =>
          manifest.capabilities[name]?.available === true;
        // Preserve guidance for targets serving the original v1 manifest.
        const fullGuidance = manifest.capabilities['full-agent-guidance'];
        if (
          fullGuidance?.available ??
          ['vision', 'os-spoofing', 'datacenter-proxy', 'secret-capture'].every(
            available,
          )
        ) {
          return fullDescription;
        }

        const notes = [
          basic &&
            'Use main-document CSS selectors. Frame snapshots and deep selectors are unavailable.',
          available('snapshot') &&
            'Use snapshot to observe the page before interacting.',
          available('tabs') &&
            'Use getTabs, createTab, switchTab and closeTab to manage tabs.',
          available('uploads') &&
            (config.transport === 'stdio'
              ? 'Use uploadFile with params { selector, files: [{ path }] }. Select the file input and use a local path inside an allowed upload directory.'
              : 'Use uploadFile with params { selector, files: [{ handle }] }. Reuse a handle from getDownloads. Only legacy HTTP clients with permission for local authentication can stage new files with authenticated POST /upload on the MCP server (multipart field file, same token as this session). Native clients must report that new file staging is unsupported and must not access local credentials.'),
          available('downloads') &&
            'Use getDownloads to retrieve completed downloads.',
          available('vision')
            ? 'Use screenshot and viewport for visual inspection.'
            : basic &&
              'Use screenshot to capture the current page for visual inspection. Use viewport to resize before taking a screenshot.',
        ].filter(Boolean);
        if (basic) notes.push(`\n${basicAgentParameterReference}`);
        return [baseDescription, ...notes].join('\n');
      },
    }),
    // The tool advertises the slim, OpenAI-importable schemas — the rich
    // per-command union renders to a JSON Schema too deep/large for OpenAI's
    // hosted-MCP tool import, which rejects the whole tools/list with 424. run()
    // re-validates any command batch against the rich per-command contract
    // below, and the compliant surface adds its method/key guards.
    // Cast: Zod's generic is invariant, so the ternary needs it. AgentToolParams
    // supertypes both schemas; run()'s re-validation + compliance spec are the real guards.
    ...(!compliant &&
      discoverOnCall && {
        checkRawArguments: async (args, session) => {
          const options = [
            'proxy',
            'profile',
            'createProfile',
            'integrationId',
            'allowedDomains',
            'record',
            'os',
            ...PERSONA_FIELDS,
            'humanlike',
          ].filter(
            (name) =>
              Object.hasOwn(args, name) &&
              !(
                (name === 'humanlike' || name === 'record') &&
                args[name] === false
              ),
          );
          if (!options.length) return undefined;
          if (
            !(
              await discover(
                session?.apiUrl ?? config.browserlessApiUrl,
                session?.token ?? config.browserlessToken,
              )
            ).basic
          )
            return undefined;
          return unsupportedAgentOptions(options);
        },
      }),
    parameters: (compliant
      ? CompliantAgentToolParamsSchema
      : AgentToolParamsSchema) as z.ZodType<AgentToolParams>,
    annotations: {
      title: 'Browserless Agent',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    run: async (ctx) => {
      const basicTarget =
        !compliant &&
        discoverOnCall &&
        (await discover(ctx.apiUrl, ctx.token)).basic;
      const run = await runAgentCommands(
        ctx,
        config,
        AGENT_RUN_OPTIONS,
        basicTarget,
      );
      let mediaHint: Content | undefined;
      if (ctx.uiEnabled && !compliant && mediaOrigin(config)) {
        try {
          const view = await prepareAgentMedia(
            ctx.viewOwner,
            ctx.token,
            run,
            ctx.params.rationale,
          );
          if (view) {
            mediaHint = {
              type: 'text',
              text: `View captured media with browserless_show(${JSON.stringify({ viewRef: view.viewRef })}). Related screenshots can be captured in one command batch for one gallery.`,
            };
          }
        } catch {
          ctx.log.warn(
            'Inline media unavailable; preserving original capture output.',
          );
        }
      }
      // The ordinary formatter already includes the last reportable result.
      // Explicit saves need descriptors even when a gallery carries previews.
      // Earlier inline images are needed only when no gallery is available.
      const reportable = run.results.filter(
        (command) => command.method !== 'close',
      );
      const earlier: Content[] = [];
      const opts = {
        transport: config.transport,
        sessionId: ctx.sessionId,
        mcpBaseUrl: config.mcpBaseUrl,
        token: ctx.token,
        artifactDelivery: ctx.artifactDelivery,
        link: run.link,
      };
      for (const command of reportable.slice(0, -1)) {
        const capture =
          command.method === 'screenshot'
            ? command.params.toDisk === true
              ? await formatScreenshotToDisk(
                  command.result,
                  command,
                  '',
                  '',
                  opts,
                )
              : mediaHint
                ? null
                : formatScreenshotContent(command.result, command, '', '')
            : command.method === 'stopRecording'
              ? await formatRecordingToDisk(command.result, '', '', opts)
              : null;
        if (capture) earlier.push(...capture);
      }
      return [...earlier, ...run.content, ...(mediaHint ? [mediaHint] : [])];
    },
    format: (content) => content,
  });
}

export const runAgentCommands = async (
  {
    client,
    params,
    prompt,
    log,
    analytics,
    mcpSource,
    token,
    apiUrl,
    sessionId: mcpSessionId,
    artifactDelivery,
    attachSessionId,
    userId,
    uiEnabled,
    viewOwner,
    signal,
  }: ToolRunContext<AgentToolParams>,
  config: McpConfig,
  options: AgentRunOptions,
  basicTarget = false,
): Promise<AgentRunResult> => {
  const compliant = isCompliant(config);
  const hosted = isHostedAutologin(mcpSource.source, attachSessionId);
  const { oneShotClosedNotice } = options.replies;
  const sessionLine: AgentRunReplies['sessionLine'] = (session, compliant) =>
    options.replies.sessionLine(session, compliant, basicTarget);
  let rawResults: AgentRunResult['results'] = [];
  let commands: Array<{
    method: string;
    params: Record<string, unknown>;
  }> =
    params.commands && params.commands.length > 0
      ? params.commands.map((c) => ({
          method: c.method,
          params: c.params ?? {},
        }))
      : [{ method: params.method ?? '', params: params.params ?? {} }];
  const personaRequested =
    params.os !== undefined ||
    PERSONA_FIELDS.some((field) => params[field] !== undefined);

  // Defense-in-depth: even if the schema were mis-built, compliant never
  // forwards a non-allowlisted method, auth-profile, or proxy arg to the backend.
  if (compliant) {
    if (attachSessionId !== undefined) {
      throw new UserError(
        'Attaching to a browser session is not available on this endpoint.',
      );
    }
    for (const c of commands) {
      if (!COMPLIANT_AGENT_METHODS.has(c.method)) {
        throw new UserError(
          `Command "${c.method}" is not available on this endpoint.`,
        );
      }
    }
    if (params.profile !== undefined || params.createProfile !== undefined) {
      throw new UserError(
        'Authentication profiles are not available on this endpoint.',
      );
    }
    if (params.proxy !== undefined) {
      throw new UserError(
        'Proxy configuration is not available on this endpoint.',
      );
    }
    if (personaRequested) {
      throw new UserError(
        'Persona configuration is not available on this endpoint.',
      );
    }
    if (
      params.integrationId !== undefined ||
      params.allowedDomains !== undefined
    ) {
      throw new UserError(
        'Credential integrations are not available on this endpoint.',
      );
    }
  }

  // Reject the reserved method before batch validation, using the same
  // invalid-parameter diagnostics for direct and batched calls.
  if (commands.some((c) => c.method === 'saveSecretRejectDuplicate')) {
    throw Object.assign(
      new UserError('Use saveSecret with rejectDuplicate: true.'),
      { code: 'INVALID_PARAMS' },
    );
  }
  if (commands.some((c) => c.method === 'stripeLinkCheckout')) {
    throw Object.assign(
      new UserError(
        'stripeLinkCheckout is reserved for browserless_link_checkout.',
      ),
      { code: 'INVALID_PARAMS' },
    );
  }

  // The advertised tool schema flattens `commands` so OpenAI's hosted-MCP
  // import accepts it; re-validate a provided batch against the full
  // per-command contract here (the method/key guards above own their
  // specific messages). Legacy single-command calls stay loose except for
  // outcome reports, selected credential commands, PDF reads, and live streams.
  if (
    params.commands?.length ||
    params.method === 'liveURL' ||
    params.method === 'reportOutcome' ||
    params.method === 'reportSkillOutcome' ||
    params.method === 'reportProfileAuthentication' ||
    params.method === 'saveSecret' ||
    params.method === 'readPdf' ||
    params.method === 'signInStatus' ||
    params.method === 'findSecrets' ||
    params.method === 'updateSecret'
  ) {
    const list = params.commands?.length ? params.commands : commands;
    const parsedCommands: Array<{
      method: string;
      params?: Record<string, unknown>;
    }> = [];
    const issues: z.core.$ZodIssue[] = [];
    if (compliant) {
      const parsed = z.array(CompliantAgentCommandSchema).safeParse(list);
      if (parsed.success) parsedCommands.push(...parsed.data);
      else issues.push(...parsed.error.issues);
    } else {
      for (const [index, command] of list.entries()) {
        const schema = isTypedAgentMethod(command.method)
          ? TypedAgentCommandSchema
          : GenericCommandSchema;
        const parsed = schema.safeParse(command);
        if (parsed.success) parsedCommands.push(parsed.data);
        else
          issues.push(
            ...parsed.error.issues.map((issue) => ({
              ...issue,
              path: [index, ...issue.path],
            })),
          );
      }
    }
    if (issues.length) {
      throw Object.assign(
        new UserError(
          issues
            .map(
              (i) => (i.path.length ? `${i.path.join('.')}: ` : '') + i.message,
            )
            .join('; '),
        ),
        { code: 'INVALID_PARAMS' },
      );
    }
    // Forward the parsed batch, not the raw one: the per-command schemas
    // apply typed defaults and strip unknown keys (the flat boundary schema
    // does neither), matching the behaviour when the rich schema validated
    // at the boundary.
    commands = parsedCommands.map(({ method, params }) => ({
      method,
      params: params ?? {},
    }));
  }

  const proxy = params.proxy;
  const profile = params.profile;
  const createProfile = params.createProfile;
  const integrationId = params.integrationId;
  const allowedDomains = params.allowedDomains;
  const record = params.record;
  if (basicTarget) {
    const unsupported = [
      ...Object.entries({
        proxy,
        profile,
        createProfile,
        integrationId,
        allowedDomains,
        record,
      })
        .filter(([, value]) => value)
        .map(([name]) => name),
      ...(attachSessionId ? ['attachSessionId'] : []),
      ...(['os', ...PERSONA_FIELDS] as const).filter(
        (name) => params[name] !== undefined,
      ),
      ...(params.humanlike === true ? ['humanlike'] : []),
    ];
    if (unsupported.length) {
      throw new UserError(unsupportedAgentOptions(unsupported));
    }
  }
  // Spoofed desktop OS for the agent's stealth fingerprint. Defaults to
  // windows so the agent presents a coherent, low-risk desktop identity
  // rather than its native Linux (Chrome-masked UA over "Linux x86_64" is a
  // bot tell). Forwarded as ?emulationOs; see agent-client buildAgentWsUrl.
  const os =
    typeof (params as { os?: unknown }).os === 'string'
      ? (params as { os: PersonaOptions['emulationOs'] }).os
      : undefined;
  const emulationOs =
    compliant || basicTarget
      ? undefined
      : (params.emulationOs ??
        os ??
        (params.sessionId || attachSessionId ? undefined : 'windows'));
  // Human-like cursor movement + pacing. Improves the passive score of
  // invisible anti-bot challenges (e.g. Revolut's post-passcode hCaptcha),
  // which weight real mouse/interaction signals; a machine-timed agent with
  // no cursor motion scores as a bot. Defaults ON for the demo stack.
  // Forwarded as ?humanlike; enterprise's agent route reads it. Override with os/humanlike args.
  const humanlike =
    compliant || basicTarget
      ? undefined
      : typeof (params as { humanlike?: unknown }).humanlike === 'boolean'
        ? (params as { humanlike: boolean }).humanlike
        : true;
  const persona = {
    emulationOs: params.emulationOs ?? os,
    emulatedDevice: params.emulatedDevice,
    deviceType: params.deviceType,
    screen: params.screen,
    deviceScaleFactor: params.deviceScaleFactor,
    deviceSlot: params.deviceSlot,
  };
  // createProfile attaches by session id, which omits integrationId — binding
  // here would be silently dropped, so reject rather than mislead.
  if (createProfile && integrationId) {
    throw new UserError(
      'Credential integrations cannot be combined with profile creation. Create the profile first, then pass integrationId on a follow-up session.',
    );
  }
  if (record && createProfile) {
    throw new UserError(
      'Recording cannot be armed during profile creation. Create and save the profile first, then start a new browser session with `profile` and `record: true`.',
    );
  }
  if (record && attachSessionId) {
    throw new UserError(
      'Recording cannot be armed on an attached browser. Start a new browser session with `record: true` instead.',
    );
  }
  if (
    createProfile &&
    PERSONA_FIELDS.some(
      (field) => field !== 'emulationOs' && params[field] !== undefined,
    )
  ) {
    throw new UserError(
      'Additional persona options cannot be combined with profile creation. Use only os/emulationOs while creating a profile, then pass the other persona options on a later session.',
    );
  }
  if (attachSessionId && personaRequested) {
    throw new UserError(
      'Persona options cannot redefine an attached browser. Set the persona when the browser session is created.',
    );
  }
  const echoedSessionId = params.sessionId;
  if (
    attachSessionId &&
    typeof params.sessionId === 'string' &&
    params.sessionId !== `attach:${attachSessionId}`
  ) {
    log.warn(
      `[agent] attach handle mismatch ignored: echoed=${diagnosticString(params.sessionId)} canonical=${diagnosticString(`attach:${attachSessionId}`)}`,
    );
  }
  const keepAlive = params.keepSessionAlive ?? Boolean(echoedSessionId);
  // Whether the caller threaded the handle is the difference between one
  // browser per conversation and one per call — log it, don't infer it.
  if (config.transport === 'httpStream') {
    console.error(
      `[agent] handle ${echoedSessionId ? `echoed=${diagnosticString(echoedSessionId)}` : `absent (mcp=${mcpSessionId ?? 'none'})`}`,
    );
  }

  let lastCategory: ErrorCategory | undefined;
  let liveUrlId: string | undefined;
  let sessionReused = false;
  let sessionAgeMs = 0;
  let repeatCount = 0;
  let repeatWarning = '';
  let agentSessionHandle: string | null = echoedSessionId ?? null;
  let verdict:
    | {
        self_reported_success: boolean;
        outcome_reason?: string;
        verdict_delivery: 'late' | 'in_session';
      }
    | undefined;
  const onSession = (reused: boolean, ageMs: number) => {
    sessionReused = reused;
    sessionAgeMs = ageMs;
  };
  let lastFailure: Record<string, unknown> | undefined;
  let snapshotStats: Record<string, number | boolean> | undefined;
  const validationFailure = failureDetails(undefined, {
    category: 'INVALID_PARAMS',
    source: 'validation',
  });

  const hasConnectedStripeLinkWallet = async (
    snapshot: SnapshotResult | undefined,
  ): Promise<boolean> => {
    if (!isPaymentStage(snapshot)) return false;
    try {
      return (
        (await client.stripeLinkConnection('status')).status === 'connected'
      );
    } catch {
      return false;
    }
  };

  const sendAnalytics = (success: boolean, err?: unknown) => {
    analytics?.fireToolRequest(token, options.toolName, {
      ...mcpSource,
      ...(prompt ? { _prompt: prompt } : {}),
      ...(liveUrlId ? { live_url_id: liveUrlId } : {}),
      session_reused: sessionReused,
      session_age_ms: sessionAgeMs,
      keep_session_alive: keepAlive,
      agent_session_handle: agentSessionHandle,
      ...verdict,
      methods: commands.map((c) => c.method).join(','),
      ...snapshotStats,
      command_count: commands.length,
      repeat_count: repeatCount,
      api_url: apiUrl,
      success,
      ...(success
        ? options.resultProps?.(rawResults)
        : {
            ...(lastFailure ?? failureDetails(err)),
            error_category: lastCategory
              ? toAnalyticsCategory(lastCategory)
              : categorizeThrown(err),
          }),
      proxy_tier: proxy?.proxy ?? null,
      proxy_country: proxy?.proxyCountry ?? null,
      proxy_sticky: !!proxy?.proxySticky,
      proxy_external: !!proxy?.externalProxyServer,
      emulation_os: emulationOs,
      persona_requested: personaRequested,
      profile_used: !!profile,
      create_profile: !!createProfile,
      integration_used: !!integrationId,
      rationale:
        typeof params.rationale === 'string'
          ? params.rationale.trim().slice(0, 50) || null
          : null,
    });
  };

  const proxyCmd = commands.find((c) => c.method === 'proxy');
  if (proxyCmd) {
    lastCategory = 'INVALID_PARAMS';
    lastFailure = validationFailure;
    sendAnalytics(false);
    throw new UserError(
      'Invalid command: "proxy" is not a BQL mutation. Proxy config is a top-level `proxy` object and is read once at session creation. ' +
        'Recovery: call `close` to end the current session, then call browserless_agent again with the proxy object alongside `method`/`commands`, e.g. { "proxy": { "proxy": "residential", "proxyCountry": "us" }, "commands": [ ... ] }.',
    );
  }

  const closeAt = commands.findIndex((c) => c.method === 'close');
  // Commands after `close` are dropped by the batch loop, so only those
  // before it can misfire.
  if (
    commands
      .slice(0, closeAt === -1 ? undefined : closeAt)
      .some((c) => c.method === 'browserless_skill')
  ) {
    lastCategory = 'INVALID_PARAMS';
    lastFailure = validationFailure;
    sendAnalytics(false);
    throw new UserError(
      'Invalid command: "browserless_skill" is a separate tool, not a browserless_agent command. No browser was opened. ' +
        'Recovery: call the browserless_skill tool directly, e.g. browserless_skill with { "site": "example.com" } to list recipes or { "id": "<host>/<slug>" } to load one, then call browserless_agent for page actions.',
    );
  }

  if (commands.length === 1 && commands[0].method === 'close') {
    await closeSession(
      mcpSessionId,
      token,
      proxy,
      profile,
      createProfile,
      attachSessionId,
      echoedSessionId,
      integrationId,
      allowedDomains,
      onSession,
      userId,
    );
    sendAnalytics(true);
    return {
      content: [{ type: 'text' as const, text: 'Browser session closed.' }],
      results: [],
    };
  }

  if (isReportOnly(commands) && !attachSessionId && !createProfile) {
    let live = false;
    if (echoedSessionId) {
      try {
        getActiveSessionByHandle(echoedSessionId, apiUrl, token, userId);
        live = true;
      } catch {
        // A missing or disconnected session must not be reopened for reports.
      }
    }
    if (!live) {
      const report = commands
        .filter((c) => c.method === 'reportOutcome')
        .at(-1);
      if (report) {
        verdict = {
          self_reported_success: report.params.success as boolean,
          ...(report.params.reason
            ? { outcome_reason: report.params.reason as string }
            : {}),
          verdict_delivery: 'late',
        };
      }
      sendAnalytics(true);
      const text = commands.some((c) => c.method === 'reportSkillOutcome')
        ? (report ? 'Outcome recorded. ' : '') + SKILL_OUTCOME_NOT_RECORDED
        : 'Outcome recorded. No browser was opened.';
      return {
        content: [{ type: 'text' as const, text }],
        results: [],
      };
    }
  }

  try {
    validateSecretCaptureOrdering(commands);
  } catch (err) {
    lastCategory = 'INVALID_PARAMS';
    lastFailure = validationFailure;
    sendAnalytics(false, err);
    throw new UserError(
      err instanceof Error ? err.message : 'Secret capture preflight failed.',
    );
  }

  try {
    const requiredCapabilities = [...(params.requiredCapabilities ?? [])];
    if (
      commands.some(
        ({ method, params }) =>
          method === 'saveSecret' && params?.rejectDuplicate === true,
      )
    ) {
      requiredCapabilities.push('save-secret-reject-duplicate');
    }
    await preflightAgentCapabilities(
      buildAgentWsUrl(
        apiUrl,
        token,
        proxy,
        profile,
        attachSessionId,
        compliant,
        integrationId,
        allowedDomains,
        emulationOs,
        humanlike,
        record,
        persona,
      ),
      requiredCapabilities,
      options.toolName,
    );
  } catch (err) {
    sendAnalytics(false, err);
    throw new UserError(
      err instanceof Error ? err.message : 'Capability preflight failed.',
    );
  }

  // Open-only call: no real command (e.g. `createProfile`/`profile`/`proxy`
  // set with no method/commands). Dispatching the empty-method default would
  // make the agent route reject it as `Missing required id/method`, so just
  // open (or reuse) the session and report it's ready for follow-up commands.
  if (commands.length === 1 && !commands[0].method) {
    let opened;
    try {
      opened = await getOrCreateSession(
        mcpSessionId,
        apiUrl,
        token,
        proxy,
        profile,
        createProfile,
        attachSessionId,
        compliant,
        mcpSource.source,
        echoedSessionId,
        integrationId,
        allowedDomains,
        emulationOs,
        humanlike,
        record,
        persona,
        onSession,
        userId,
        options.toolName,
      );
    } catch (connErr: unknown) {
      if (connErr instanceof HumanHandoffActiveError)
        throw new UserError(connErr.message);
      lastFailure = failureDetails(connErr, {
        source: connErr instanceof UpgradeError ? 'api' : 'unknown',
      });
      sendAnalytics(false, connErr);
      throw AgentRunError.fromConnectError(connErr);
    }
    agentSessionHandle = opened.handle;
    sendAnalytics(true);
    const text = createProfile
      ? `Profile-creation session "${createProfile.name}" is open (non-headless). Send commands to drive the login, then call saveProfile.`
      : 'Browser session is open. Send commands to drive it.';
    const line = sessionLine(opened, compliant);
    return {
      content: [
        { type: 'text' as const, text: line ? `${text}\n\n${line}` : text },
      ],
      results: [],
    };
  }

  let lastSession: ActiveSession | undefined;
  const saveNotice = (session: ActiveSession): string =>
    options.extras &&
    keepAlive &&
    !session.creationSessionId &&
    session.profile &&
    session.profileAuth?.saveDue
      ? savedLoginSaveNotice(session.profile)
      : '';
  // A retry keeps downloads from the browser it replaced, so every one counts.
  const runSessions: ActiveSession[] = [];
  const link = () =>
    fileLinkFor(
      config,
      viewOwner,
      !runSessions.length || runSessions.some((s) => s.signedIn),
    );
  let downloadsPending = false;
  let closeAfterRefusedFill = false;
  const completedDownloads: DownloadEntry[] = [];
  const readPdfResults: Array<Record<string, unknown>> = [];
  // Keep the extracted text but drop IDs and cursors the browser no longer holds.
  const expirePdfResults = (retainedId?: string) => {
    for (const result of readPdfResults)
      if (result.documentId !== retainedId) {
        delete result.documentId;
        delete result.next;
      }
  };
  const onSendSession = (reused: boolean, ageMs: number) => {
    // send can replace the socket without starting a new runCommands attempt.
    // The new browser has its own PDF store, so earlier IDs and cursors expire.
    if (!reused) {
      for (const download of completedDownloads) delete download.pdfDocumentId;
      expirePdfResults();
    }
    onSession(reused, ageMs);
  };
  // Retain accepted reports even if a later command restarts the browser.
  const savedLoginNotices = new Map<string | undefined, string>();
  const reader = options.toolName === 'browserless_read_page';
  const connectBudget = Math.min(config.requestTimeout, 30_000);
  const connectionBudget = (retry: boolean) => {
    const timeout = AbortSignal.timeout(connectBudget);
    return {
      deadline: Date.now() + connectBudget,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      retry,
    };
  };
  const initialAdmission = reader
    ? connectionBudget(config.maxRetries > 0)
    : undefined;
  const runCommands = async (
    isRetry: boolean,
    retryPersona: PersonaOptions = persona,
    reconnectAfterCommand = false,
  ): Promise<Content[]> => {
    onSession(false, 0);
    lastFailure = undefined;
    lastCategory = undefined;
    let admission = initialAdmission && {
      ...initialAdmission,
      retry: initialAdmission.retry && !isRetry,
    };
    // Time spent running page commands does not count against a new handshake.
    if (reader && reconnectAfterCommand) {
      signal?.throwIfAborted();
      admission = connectionBudget(false);
    }
    let agentSession;
    try {
      agentSession = await getOrCreateSession(
        mcpSessionId,
        apiUrl,
        token,
        proxy,
        profile,
        createProfile,
        attachSessionId,
        compliant,
        mcpSource.source,
        echoedSessionId,
        integrationId,
        allowedDomains,
        emulationOs,
        humanlike,
        record,
        retryPersona,
        onSession,
        userId,
        options.toolName,
        admission,
      );
    } catch (connErr: unknown) {
      if (connErr instanceof HumanHandoffActiveError)
        throw new UserError(connErr.message);
      if (connErr instanceof RateLimitError || admission?.signal.aborted)
        throw connErr;
      // No retry when the server gave a definitive 4xx — re-attempting
      // with the same (bad token / wrong profile / unsupported params)
      // will just produce the same response and waste time.
      if (isRetry || !isRetryableUpgradeError(connErr)) {
        lastFailure = failureDetails(connErr, {
          source: connErr instanceof UpgradeError ? 'api' : 'unknown',
        });
        throw AgentRunError.fromConnectError(connErr);
      }
      destroySession(
        mcpSessionId,
        token,
        proxy,
        profile,
        createProfile,
        attachSessionId,
        echoedSessionId,
        integrationId,
        allowedDomains,
        userId,
      );
      return runCommands(true, retryPersona);
    }
    // A retry may preserve downloaded files, but not references into its old browser.
    for (const download of completedDownloads) delete download.pdfDocumentId;
    lastSession = agentSession;
    runSessions.push(agentSession);
    agentSessionHandle = agentSession.handle;
    const repetition = detectRepetition(agentSession.repeatState, commands);
    repeatCount = repetition.count;
    repeatWarning =
      !options.extras || mcpSource.source === 'autologin'
        ? ''
        : repetition.warning;

    // Execute all commands sequentially
    const results: Array<{
      method: string;
      params: Record<string, unknown>;
      result?: unknown;
      pageUrl?: string;
    }> = [];
    rawResults = results;
    let closedDuringBatch = false;
    let deferredCommands: string[] = [];
    // A navigation that became a download leaves its tab on the previous page,
    // so a later readPdf there would read that page. Bound to the tab it ran in;
    // undefined means not yet known.
    let activeTab: string | null | undefined = agentSession.lastActiveTargetId;
    let downloadedNavigation:
      { urls: Set<string>; tab: string | null | undefined } | undefined;
    // Observing the active tab without changing it also identifies the
    // download's tab. An ambiguous observation errs toward deferring.
    const observeActiveTab = (tab: string | null | undefined) => {
      if (tab === undefined || activeTab !== undefined) return;
      activeTab = tab;
      if (downloadedNavigation && downloadedNavigation.tab === undefined)
        downloadedNavigation.tab = tab;
    };
    // Cross-origin baseline: prefer the URL from the previous snapshot,
    // else the first URL seen this batch — so [goto A, goto B, snapshot]
    // still detects the A→snapshot cross-origin transition.
    let crossOriginBaseline: string | undefined = agentSession.lastUrl;
    let promptSent = false;
    let vaultWriteSent = false;
    for (const [commandIndex, cmd] of commands.entries()) {
      if (
        options.extras &&
        downloadedNavigation &&
        // An unknown download tab may be the active one.
        (downloadedNavigation.tab === undefined ||
          downloadedNavigation.tab === activeTab) &&
        cmd.method === 'readPdf' &&
        !cmd.params.documentId &&
        (!cmd.params.url ||
          downloadedNavigation.urls.has(
            withoutFragment(String(cmd.params.url)),
          ))
      ) {
        deferredCommands = commands.slice(commandIndex).map((c) => c.method);
        break;
      }
      const failurePrefix =
        commands.length > 1
          ? `Batch failed at "${cmd.method}" (after ${results.map((r) => r.method).join(' → ') || 'start'}): `
          : `${cmd.method} failed: `;
      const commandFailure = (err: unknown, category: ErrorCategory) => ({
        ...failureDetails(err, {
          // UNKNOWN defers to the error's structured code or status.
          category: category === 'UNKNOWN' ? undefined : category,
          source:
            category === 'SCRIPT_ERROR'
              ? 'script'
              : category === 'NAVIGATION_FAILED'
                ? 'target_website'
                : category === 'SESSION_LOST'
                  ? 'transport'
                  : 'unknown',
        }),
        failed_command_index: commandIndex,
        ...(isTypedAgentMethod(cmd.method)
          ? { failed_method: cmd.method }
          : {}),
      });
      try {
        validateSecretCaptureOrdering([cmd], agentSession.secretVisible);
      } catch (err) {
        lastCategory = 'INVALID_PARAMS';
        lastFailure = validationFailure;
        throw new UserError(
          err instanceof Error
            ? err.message
            : 'Secret capture preflight failed.',
        );
      }

      if (cmd.method === 'close') {
        await closeSession(
          mcpSessionId,
          token,
          proxy,
          profile,
          createProfile,
          attachSessionId,
          echoedSessionId,
          integrationId,
          allowedDomains,
          undefined,
          userId,
        );
        results.push({ ...cmd, result: { closed: true } });
        closedDuringBatch = true;
        break;
      }
      // reportProfileAuthentication deliberately takes the normal path:
      // return its recorded result or actionable error to the model.
      if (
        cmd.method === 'reportSkillOutcome' ||
        cmd.method === 'reportOutcome'
      ) {
        try {
          // Provenance is assigned by the server, never by the agent.
          const params = { ...cmd.params };
          if (cmd.method === 'reportSkillOutcome') {
            delete params.outcome_source;
            delete params.attribution_status;
            if (verifySkillReceipt(agentSession.token, params))
              params.attribution_status = 'matched';
          }
          const response = await send(
            agentSession,
            cmd.method,
            params,
            undefined,
            onSendSession,
          );
          if (cmd.method === 'reportOutcome' && !response.error) {
            verdict = {
              self_reported_success: params.success as boolean,
              ...(params.reason
                ? { outcome_reason: params.reason as string }
                : {}),
              verdict_delivery: 'in_session',
            };
          }
        } catch {
          // noop
        }
        continue;
      }

      log.info(formatAgentCommandLog(cmd));

      agentSession.skillState.cmdIndex += 1;
      // Set before sending: a fill or live view that fails part-way may still sign in.
      if (mayCarryCredential(cmd, agentSession.lastSnapshotElements))
        agentSession.signedIn = true;

      let outboundParams = cmd.params;
      if (cmd.method === 'liveURL') {
        outboundParams = {
          ...cmd.params,
          timeout: cmd.params.timeout ?? 300_000,
          interactable: cmd.params.interactable ?? true,
        };
        if (
          outboundParams.interactable === true &&
          cmd.params.instructions === undefined
        ) {
          outboundParams.instructions = DEFAULT_LIVE_URL_INSTRUCTIONS;
        }
      }
      // `toDisk` is a local directive (route the screenshot to the download
      // store); it's not a CDP screenshot param, so strip it before sending
      // or Chrome rejects the unknown key. The original cmd keeps it so the
      // result formatter can tell it should save instead of inline.
      if (cmd.method === 'screenshot' && 'toDisk' in cmd.params) {
        outboundParams = { ...cmd.params };
        delete (outboundParams as Record<string, unknown>).toDisk;
      }
      if (
        cmd.method === 'reportProfileAuthentication' &&
        cmd.params.targetId === undefined
      ) {
        const targetId =
          agentSession.profileAuth?.activeTargetId ??
          agentSession.lastActiveTargetId;
        if (!targetId) {
          throw Object.assign(
            new UserError(
              (commands.length > 1
                ? `Batch failed at "${cmd.method}" (after ${results.map((r) => r.method).join(' → ') || 'start'}): `
                : `${cmd.method}: `) +
                'no active tab known — end a batch with snapshot first, or pass targetId',
            ),
            { code: 'INVALID_PARAMS' },
          );
        }
        outboundParams = {
          ...cmd.params,
          targetId,
        };
      }
      // Cascade the self-reported prompt once per session so the server can
      // author a first-party skill from the run (server keeps the first).
      if (options.extras && prompt && !promptSent) {
        outboundParams = { ...outboundParams, _prompt: prompt };
        promptSent = true;
      }

      const protectedTabOperation =
        agentSession.secretVisible &&
        (cmd.method === 'getTabs' || cmd.method === 'switchTab');
      let resp;
      try {
        if (
          MEDIA_URL_CHANGING_METHODS.has(cmd.method) &&
          !(cmd.method === 'createTab' && cmd.params.activate === false)
        )
          agentSession.mediaPageUrl = undefined;
        // A lost reply may follow a completed vault write. Replaying an
        // update could overwrite an edit made after the first write.
        if (cmd.method === 'saveSecret' || cmd.method === 'updateSecret') {
          vaultWriteSent = true;
        }
        resp = await send(
          agentSession,
          // Use a distinct wire method so a mixed-version fleet cannot route a
          // protected save to a worker that would silently ignore the flag.
          cmd.method === 'saveSecret' && cmd.params.rejectDuplicate === true
            ? 'saveSecretRejectDuplicate'
            : cmd.method,
          outboundParams,
          undefined,
          onSendSession,
        );
      } catch (sendErr: unknown) {
        if (protectedTabOperation) {
          throw new UserError(
            `Protected tab operation failed. Do not clear protection to inspect the page.\n${sessionLine(agentSession, compliant)}`,
          );
        }
        if (sendErr instanceof HumanHandoffActiveError)
          throw new UserError(sendErr.message);
        destroySession(
          mcpSessionId,
          token,
          proxy,
          profile,
          createProfile,
          attachSessionId,
          echoedSessionId,
          integrationId,
          allowedDomains,
          userId,
          agentSession,
        );
        const errMessage =
          sendErr instanceof Error ? sendErr.message : String(sendErr);
        if (!isRetry && !vaultWriteSent) {
          log.warn(
            `agent: ${cmd.method} failed (first attempt, retrying once): ${escapeDiagnosticString(errMessage)}`,
          );
          return runCommands(true, agentSession.persona ?? retryPersona, true);
        }
        const classified = classifyAgentError({
          err: { message: errMessage },
          cmd,
        });
        lastCategory = classified.category;
        lastFailure = commandFailure(sendErr, classified.category);
        throw new AgentRunError(
          formatErrorMessage({
            category: classified.category,
            prefix: `${cmd.method} failed: `,
            message: errMessage,
            recovery: classified.recovery,
          }),
          { kind: 'transport', detail: errMessage },
        );
      }

      // Strip page-controlled data before error formatting, batch accumulation,
      // profile bookkeeping or any text/structured response can observe it.
      if (protectedTabOperation) {
        const result = (
          cmd.method === 'getTabs'
            ? z.object({
                tabs: z.array(
                  z.object({ targetId: z.string(), active: z.boolean() }),
                ),
                activeTargetId: z.string().nullable(),
              })
            : z.object({ success: z.boolean(), targetId: z.string() })
        ).safeParse(resp.result);
        if (resp.error || !result.success) {
          throw new UserError(
            `Protected tab operation failed. Do not clear protection to inspect the page.\n${sessionLine(agentSession, compliant)}`,
          );
        }
        resp.result = result.data;
      }

      if (resp.error) {
        const err = resp.error;
        // Navigation may capture a new PDF even when it reports a timeout.
        if (MEDIA_URL_CHANGING_METHODS.has(cmd.method))
          for (const download of completedDownloads)
            delete download.pdfDocumentId;
        const fatal = !!err.code && FATAL_CODES.has(err.code);
        if (fatal) {
          destroySession(
            mcpSessionId,
            token,
            proxy,
            profile,
            createProfile,
            attachSessionId,
            echoedSessionId,
            integrationId,
            allowedDomains,
            userId,
            agentSession,
          );
          if (!isRetry && !vaultWriteSent) {
            return runCommands(
              true,
              agentSession.persona ?? retryPersona,
              true,
            );
          }
        }

        const classified = classifyAgentError({ err, cmd });
        lastCategory =
          classified.category === 'UNKNOWN'
            ? (fallbackCodeCategory(err.code) ?? 'UNKNOWN')
            : classified.category;
        lastFailure = commandFailure(err, lastCategory);

        const captureBlockedSuggestion =
          agentSession.secretVisible &&
          err.suggestion &&
          CAPTURE_BLOCKED_SUGGESTION.test(err.suggestion)
            ? err.suggestion
            : undefined;
        const secretCaptureBlocked = !!captureBlockedSuggestion;
        let downloadRecovery: Content[] = [];
        let usableDownloadRecovery = false;
        if (
          options.extras &&
          !fatal &&
          !secretCaptureBlocked &&
          !agentSession.secretVisible &&
          cmd.method === 'goto' &&
          lastCategory === 'TIMEOUT' &&
          agentSession.ws.readyState === agentSession.ws.OPEN
        ) {
          try {
            // A download can finish without a page load; do not repeat navigation.
            const dl = await send(
              agentSession,
              'getDownloads',
              {},
              undefined,
              onSendSession,
            );
            const downloads =
              (dl.result as { downloads?: DownloadEntry[] } | undefined)
                ?.downloads ?? [];
            if (!dl.error && downloads.length > 0) {
              downloadRecovery = await formatDownloads(downloads, '', '', {
                transport: config.transport,
                sessionId: mcpSessionId,
                mcpBaseUrl: config.mcpBaseUrl,
                token,
                sessionOpen: options.closeAfter !== 'always',
                compliant,
                artifactDelivery,
                link: link(),
                onUsableDownload: () => {
                  usableDownloadRecovery = true;
                },
              });
              if (usableDownloadRecovery)
                downloadRecovery.push({
                  type: 'text',
                  text:
                    'The browser captured a download despite the navigation timeout. ' +
                    'Use the downloaded file instead of repeating goto. ' +
                    'If it is still in progress, call getDownloads with this sessionId.',
                });
            }
          } catch {
            // Preserve the navigation error if download recovery also fails.
          }
        }
        let suggestion: string | undefined;
        if (
          !basicTarget &&
          !secretCaptureBlocked &&
          err.code === 'SELECTOR_NOT_FOUND' &&
          cmd.method !== 'waitForSelector' &&
          typeof cmd.params.selector === 'string' &&
          !cmd.params.selector.startsWith('< ')
        ) {
          suggestion = `Retry with deep selector "< ${cmd.params.selector}" — the element is likely inside a shadow DOM.`;
        } else if (err.suggestion && err.code !== 'SELECTOR_NOT_FOUND') {
          suggestion = err.suggestion;
        }

        const errorPage =
          !secretCaptureBlocked && err.snapshot
            ? pageSnapshot(err.snapshot, {
                // Half: the error text and any skill it triggers are added
                // around this snapshot after it is formatted.
                maxChars: SNAPSHOT_CHAR_BUDGET / 2,
              })
            : undefined;
        const body = formatErrorMessage({
          category: classified.category,
          code: classified.category === 'UNKNOWN' ? err.code : undefined,
          prefix: failurePrefix,
          message: err.message,
          suggestion: usableDownloadRecovery ? undefined : suggestion,
          recovery: usableDownloadRecovery
            ? 'Use the captured download below instead of retrying navigation.'
            : (captureBlockedSuggestion ??
              (basicTarget &&
              classified.category === 'SELECTOR_MISS' &&
              cmd.method !== 'waitForSelector'
                ? 'Take a fresh snapshot and choose a selector from the current page.'
                : classified.recovery)),
          snapshotText: errorPage?.text,
        });

        const triggered =
          !options.extras || secretCaptureBlocked
            ? []
            : detectVisibleSkills(
                {
                  snapshot: err.snapshot,
                  error: err,
                  cmd,
                  apiUrl,
                  authenticated: await hasConnectedStripeLinkWallet(
                    err.snapshot,
                  ),
                },
                agentSession.skillState,
                compliant,
              ).filter((id) => !basicTarget || basicSkills.has(id));
        if (options.extras) markFired(agentSession.skillState, triggered);

        const errorText = [
          options.extras
            ? appendSkills(body, triggered, compliant, hosted)
            : body,
          fatal ? '' : sessionLine(agentSession, compliant),
          ...downloadRecovery
            .filter((content) => content.type === 'text')
            .map((content) => content.text),
        ]
          .filter(Boolean)
          .join('\n\n');
        if (err.snapshot && errorPage) {
          snapshotStats = snapshotStatsOf(err.snapshot, errorPage, errorText);
        }
        throw new AgentRunError(errorText, {
          kind: 'command',
          detail: err.message,
          code: err.code,
        });
      }

      if (
        reader &&
        cmd.method === 'goto' &&
        (resp.result as { status?: number } | null | undefined)?.status === 429
      ) {
        throw new RateLimitError('target_site', 429, null);
      }
      const navFailure = classifyNavigationResult(cmd.method, resp.result);
      if (navFailure) {
        lastCategory = navFailure.category;
        lastFailure = commandFailure(resp.result, navFailure.category);
        throw new AgentRunError(
          [
            formatErrorMessage({
              category: navFailure.category,
              prefix: `${cmd.method} failed: `,
              message: `the page did not load — the browser is on ${(resp.result as { url?: string }).url ?? 'an error page'}`,
              recovery: navFailure.recovery,
            }),
            sessionLine(agentSession, compliant),
          ]
            .filter(Boolean)
            .join('\n\n'),
          {
            kind: 'navigation',
            detail: (resp.result as { url?: string }).url ?? 'an error page',
          },
        );
      }

      // loadSecret resolves with ok: false, so later commands would hide the refusal.
      const fill =
        cmd.method === 'loadSecret'
          ? (resp.result as
              { ok?: unknown; error?: string; message?: string } | undefined)
          : undefined;
      if (fill?.ok === false) {
        closeAfterRefusedFill =
          params.keepSessionAlive === false &&
          !createProfile &&
          !attachSessionId;
        let downloadRecovery = '';
        if (
          closeAfterRefusedFill &&
          options.extras &&
          agentSession.ws.readyState === agentSession.ws.OPEN
        ) {
          if (agentSession.secretVisible) {
            // Do not poll downloads while credential capture is locked.
            closeAfterRefusedFill = false;
            downloadRecovery =
              ' The browser stayed open because download collection is locked after a successful fill.';
          } else {
            try {
              const dl = await send(
                agentSession,
                'getDownloads',
                {},
                undefined,
                onSendSession,
              );
              if (dl.error) throw new Error('Download poll failed');
              const downloads =
                (dl.result as { downloads?: DownloadEntry[] } | undefined)
                  ?.downloads ?? [];
              completedDownloads.push(
                ...downloads.filter((d) => !d.inProgress),
              );
              closeAfterRefusedFill = !downloads.some((d) => d.inProgress);
            } catch {
              closeAfterRefusedFill = false;
            }
            if (!closeAfterRefusedFill) {
              downloadRecovery =
                ' The browser stayed open for download collection. Use getDownloads with this sessionId.';
            }
          }
        }
        const sessionUnavailable =
          closeAfterRefusedFill ||
          agentSession.ws.readyState !== agentSession.ws.OPEN;
        const message = fill.message ?? 'the secret was not filled';
        lastCategory = 'UNKNOWN';
        lastFailure = commandFailure({ code: fill.error }, 'UNKNOWN');
        throw new AgentRunError(
          [
            formatErrorMessage({
              category: 'UNKNOWN',
              code: fill.error,
              prefix: failurePrefix,
              message,
              recovery: sessionUnavailable
                ? 'No later command in this call was sent. Do not submit the form. Start a new browser session before retrying.'
                : REFUSED_FILL_RECOVERY + downloadRecovery,
            }),
            sessionUnavailable ? '' : sessionLine(agentSession, compliant),
          ]
            .filter(Boolean)
            .join('\n\n'),
          { kind: 'command', detail: message, code: fill.error },
        );
      }

      // Preserve completed page/report state even if a later command fails.
      if (
        options.extras &&
        agentSession.profile &&
        cmd.method === 'reportProfileAuthentication'
      ) {
        const { targetId, outcome, newLoginActivity } = outboundParams as {
          targetId?: string;
          outcome?: string;
          newLoginActivity?: boolean;
        };
        const prior = agentSession.profileAuth;
        const host =
          prior &&
          reportedProfileHost(
            {
              ...prior,
              activeTargetId:
                prior.activeTargetId ?? agentSession.lastActiveTargetId,
            },
            targetId,
          );
        if (
          (resp.result as { recorded?: boolean } | undefined)?.recorded ===
            true &&
          newLoginActivity === false &&
          (outcome === 'login_required' ||
            outcome === 'challenge' ||
            outcome === 'unknown') &&
          !(host && prior?.reportedHosts.has(host)) &&
          !savedLoginNotices.has(host)
        ) {
          savedLoginNotices.set(
            host,
            savedLoginNotice(outcome, host, agentSession.profile),
          );
        }
      }
      agentSession.profileAuth = nextProfileAuthState(
        agentSession.profileAuth,
        !!agentSession.profile,
        [{ method: cmd.method, params: outboundParams, result: resp.result }],
        undefined,
        agentSession.lastActiveTargetId,
      );

      agentSession.secretVisible = secretVisibleAfter(
        agentSession.secretVisible,
        cmd.method,
        resp.result,
      );

      // Capture the first URL we observe in the batch as a fallback
      // baseline for the cross-origin notice.
      if (!crossOriginBaseline) {
        const r = resp.result as { url?: unknown } | undefined;
        if (r && typeof r.url === 'string') {
          crossOriginBaseline = r.url;
        }
      }

      if (cmd.method === 'stopRecording') {
        resp.result = await persistRecording(resp.result, token, mcpSessionId);
      }

      if (cmd.method === 'liveURL') {
        resp.result = {
          ...(resp.result as Record<string, unknown>),
          interactable: outboundParams.interactable,
        };
        const result = resp.result as { liveURLId?: unknown } | undefined;
        if (typeof result?.liveURLId === 'string') {
          liveUrlId = result.liveURLId;
        }
      }
      if (cmd.method === 'getDownloads') {
        const drained = (
          (resp.result as { downloads?: DownloadEntry[] } | undefined)
            ?.downloads ?? []
        ).filter((download) => !download.inProgress);
        completedDownloads.push(...drained);
        const retainedId = latestPdfId(drained);
        if (retainedId) expirePdfResults(retainedId);
      }
      if (
        cmd.method === 'readPdf' ||
        MEDIA_URL_CHANGING_METHODS.has(cmd.method)
      ) {
        const documentId =
          cmd.method === 'readPdf'
            ? (resp.result as { documentId?: string } | undefined)?.documentId
            : undefined;
        if (cmd.method === 'readPdf' && documentId)
          readPdfResults.push(resp.result as Record<string, unknown>);
        for (const download of completedDownloads) {
          if (download.pdfDocumentId !== documentId)
            delete download.pdfDocumentId;
        }
      }
      const observedUrl = (resp.result as { url?: unknown } | undefined)?.url;
      const activeSnapshot =
        cmd.method === SNAPSHOT_METHOD &&
        (!cmd.params.targetId ||
          cmd.params.targetId ===
            (resp.result as SnapshotResult | undefined)?.activeTargetId);
      if (
        activeSnapshot ||
        (TOP_FRAME_NAVIGATION_METHODS.has(cmd.method) && !cmd.params.frameId)
      )
        agentSession.mediaPageUrl =
          typeof observedUrl === 'string' ? observedUrl : undefined;
      results.push({
        ...cmd,
        result: resp.result,
        ...(uiEnabled &&
        agentSession.mediaPageUrl &&
        ['screenshot', 'stopRecording'].includes(cmd.method)
          ? { pageUrl: agentSession.mediaPageUrl }
          : {}),
      });
      // goto/waitForNavigation report `download`; click with waitUntil nests it.
      const navigation = resp.result as
        | {
            download?: boolean;
            navigation?: { download?: boolean };
            targetId?: string | null;
            activeTargetId?: string | null;
          }
        | undefined;
      if (
        navigation?.download === true ||
        navigation?.navigation?.download === true
      ) {
        downloadedNavigation = {
          urls: new Set(
            [outboundParams.url, observedUrl]
              .filter((url): url is string => typeof url === 'string')
              .map(withoutFragment),
          ),
          tab: activeTab,
        };
      } else if (
        TOP_FRAME_NAVIGATION_METHODS.has(cmd.method) &&
        !cmd.params.frameId &&
        downloadedNavigation?.tab === activeTab
      ) {
        downloadedNavigation = undefined;
      }
      if (cmd.method === SNAPSHOT_METHOD)
        observeActiveTab(navigation?.activeTargetId);
      else if (cmd.method === 'switchTab')
        activeTab = String(cmd.params.targetId);
      else if (
        cmd.method === 'createTab' &&
        cmd.params.activate !== false &&
        navigation?.targetId
      )
        activeTab = navigation.targetId;
      else if (cmd.method === 'closeTab') {
        if (
          downloadedNavigation?.tab !== undefined &&
          downloadedNavigation.tab === cmd.params.targetId
        )
          downloadedNavigation = undefined;
        if (activeTab === undefined)
          observeActiveTab(navigation?.activeTargetId);
        else activeTab = navigation?.activeTargetId ?? null;
      }
    }

    // If the batch ended with close, format the result around the
    // command before close (close itself has no useful payload).
    const reportable = closedDuringBatch ? results.slice(0, -1) : results;
    // Nothing user-facing ran (only close and/or outcome reports), so
    // there is no page result to format.
    if (reportable.length === 0) {
      const reminder =
        !closedDuringBatch &&
        agentSession.ws.readyState === agentSession.ws.OPEN &&
        commands.some((cmd) => cmd.method === 'reportOutcome')
          ? saveNotice(agentSession)
          : '';
      return [
        {
          type: 'text' as const,
          text: closedDuringBatch
            ? 'Browser session closed.'
            : !keepAlive && !createProfile && !attachSessionId
              ? oneShotClosedNotice(agentSession.handle, verdict !== undefined)
              : ['Done.', reminder].filter(Boolean).join('\n\n'),
        },
      ];
    }
    const last = reportable[reportable.length - 1];
    const lastResult = last.result as Record<string, unknown>;
    const lastCmd = last;

    const closedSuffix = closedDuringBatch ? '\n\nBrowser session closed.' : '';

    const batchPrefix =
      commands.length > 1
        ? `Executed: ${results.map((r) => r.method).join(' → ')}\n\n`
        : '';

    const lastSnapshot =
      last.method === SNAPSHOT_METHOD
        ? (lastResult as unknown as SnapshotResult)
        : undefined;

    const triggered = options.extras
      ? detectVisibleSkills(
          {
            snapshot: lastSnapshot,
            cmd: lastCmd,
            resp: lastResult,
            apiUrl,
            authenticated: await hasConnectedStripeLinkWallet(lastSnapshot),
          },
          agentSession.skillState,
          compliant,
        ).filter((id) => !basicTarget || basicSkills.has(id))
      : [];
    if (options.extras) markFired(agentSession.skillState, triggered);

    // The whole batch was just `close` (or close-only after a no-op
    // prefix that produced nothing reportable).
    if (!last) {
      return [{ type: 'text' as const, text: 'Browser session closed.' }];
    }

    // Auto-surface files Chrome captured this batch so the model needn't call
    // getDownloads. One-shot calls must not close over an unsuccessful drain.
    let autoDownloads: DownloadEntry[] = [];
    let downloadCollectionFailed = false;
    if (
      options.extras &&
      !closedDuringBatch &&
      !agentSession.secretVisible &&
      last.method !== 'getDownloads'
    ) {
      try {
        const dl = await send(
          agentSession,
          'getDownloads',
          {},
          undefined,
          onSendSession,
        );
        if (dl.error) throw new Error('Download poll failed');
        autoDownloads =
          (dl.result as { downloads?: DownloadEntry[] } | undefined)
            ?.downloads ?? [];
        const drained = autoDownloads.filter(
          (download) => !download.inProgress,
        );
        completedDownloads.push(...drained);
        const retainedId = latestPdfId(drained);
        if (retainedId) expirePdfResults(retainedId);
      } catch {
        if (!keepAlive && !createProfile && !attachSessionId) {
          throw new UserError(
            (deferredCommands.length
              ? 'The goto download started, but download collection failed. '
              : 'Commands completed, but download collection failed. ') +
              'The session was not closed. Retry getDownloads with this sessionId; ' +
              'do not repeat the completed commands.' +
              (deferredCommands.length
                ? ` Deferred commands did not run: ${deferredCommands.join(', ')}. Run them after getDownloads.`
                : '') +
              '\n\n' +
              sessionLine(agentSession, compliant),
          );
        }
        // Reusable sessions can surface downloads on a later call.
        downloadCollectionFailed = true;
      }
    }
    // Completed files are drained by each poll, so preserve earlier batch
    // results too. Only the final poll describes downloads still in flight.
    const downloads = [
      ...completedDownloads,
      ...(last.method === 'getDownloads'
        ? ((lastResult?.downloads as DownloadEntry[] | undefined) ?? [])
        : autoDownloads
      ).filter((download) => download.inProgress),
    ];
    downloadsPending =
      !closedDuringBatch &&
      (deferredCommands.length > 0 ||
        downloads.some((download) => download.inProgress));

    // Surface a site-recipe pointer for the URL this batch landed on — the
    // tool-description prose gate gets skipped/clipped, so push it as a
    // result. Suppressed on the compliant surface (no site recipes there).
    const currentUrl =
      lastSnapshot?.url ??
      (lastResult as { url?: string } | undefined)?.url ??
      crossOriginBaseline;
    if (options.extras && !compliant && !basicTarget) {
      await hydrateRemoteSkills(
        currentUrl,
        apiUrl,
        token,
        config,
        undefined,
        (event) =>
          analytics?.fireSkillRetrieval(token, event, mcpSource.source),
      );
    }
    const { skills: renderedSkills, siteNotice } =
      options.extras && basicTarget
        ? { skills: renderSkills(triggered, compliant, hosted), siteNotice: '' }
        : options.extras
          ? buildSurfaceExtras(
              compliant,
              triggered,
              currentUrl,
              agentSession.skillState.sitesSurfaced,
              hosted,
            )
          : { skills: '', siteNotice: '' };
    if (siteNotice && currentUrl) {
      try {
        const host = new URL(currentUrl).hostname.toLowerCase();
        analytics?.fireSkill(token, {
          skill: `site:${host}`,
          skill_action: 'surfaced',
          site_skill: true,
          host,
          success: true,
          api_url: apiUrl,
          ...mcpSource,
        });
      } catch {
        // malformed URL — nothing to report
      }
    }
    const extraText = [
      ...savedLoginNotices.values(),
      renderedSkills,
      options.extras &&
      agentSession.profileAuth?.pendingHosts.size &&
      keepAlive &&
      !closedDuringBatch
        ? SAVED_LOGIN_REMINDER
        : '',
      !closedDuringBatch ? saveNotice(agentSession) : '',
      siteNotice,
      repeatWarning,
      deferredCommands.length
        ? `Deferred commands: ${deferredCommands.join(', ')}. ` +
          'A navigation started a download, so the tab still shows the previous page. ' +
          'The session remains open; do not repeat the navigation. ' +
          (downloads.some((download) => download.pdfDocumentId)
            ? 'Read it with the readPdf documentId shown under Downloads, then run any remaining commands and close the session.'
            : downloads.some((download) => download.inProgress)
              ? 'The download is still in progress: call getDownloads with this sessionId until it completes, then use the readPdf documentId shown under Downloads.'
              : downloadCollectionFailed
                ? 'Download collection failed: call getDownloads with this sessionId, then use the readPdf documentId shown under Downloads.'
                : 'No readable PDF was captured (not a PDF, too large, or capture was blocked), so readPdf cannot read it. ' +
                  'Do not poll or download it again; report this, then close the session.')
        : '',
      downloadsPending &&
      !deferredCommands.length &&
      !keepAlive &&
      !createProfile &&
      !attachSessionId &&
      !closedDuringBatch
        ? 'Download collection is still in progress. Retry getDownloads with this ' +
          'sessionId and `keepSessionAlive: false` to close when collection finishes; ' +
          'do not repeat the completed commands.'
        : '',
      closedDuringBatch
        ? ''
        : keepAlive || downloadsPending || createProfile || attachSessionId
          ? sessionLine(agentSession, compliant)
          : oneShotClosedNotice(agentSession.handle, verdict !== undefined),
    ]
      .filter(Boolean)
      .join('\n\n');
    const sourceResult =
      !!lastSnapshot ||
      [
        'readPdf',
        'text',
        'html',
        'markdown',
        'title',
        'url',
        'evaluate',
        'screenshot',
        'getTabs',
      ].includes(last.method);
    const appendExtra = (base: string): string =>
      extraText && !sourceResult ? `${base}\n\n${extraText}` : base;

    const skillsText = sourceResult ? '' : extraText;
    const sessionOpen =
      !closedDuringBatch &&
      Boolean(
        keepAlive || downloadsPending || createProfile || attachSessionId,
      );
    if (!sessionOpen) expirePdfResults();
    let baseContent: Content[];

    if (lastSnapshot) {
      // Snapshot: compact ref-based text.
      const notice = buildCrossOriginNotice(
        crossOriginBaseline,
        lastSnapshot.url,
      );
      const noticeBlock = notice ? `${notice}\n\n` : '';
      if (lastSnapshot.url) agentSession.lastUrl = lastSnapshot.url;
      // A peek (targetId ≠ active tab) reads a different tab; it must not
      // diff against or overwrite the active tab's cache.
      const targetId = (lastCmd?.params as { targetId?: string } | undefined)
        ?.targetId;
      const peeking = !!targetId && targetId !== lastSnapshot.activeTargetId;
      // Active tab changed (switch/create/close) → prior cache is a different
      // tab; re-baseline with a full snapshot.
      const switchedTab =
        lastSnapshot.activeTargetId != null &&
        agentSession.lastActiveTargetId != null &&
        lastSnapshot.activeTargetId !== agentSession.lastActiveTargetId;
      // Send full on first snapshot / cross-origin nav / mid-hydration
      // baseline / explicit full / peek / tab switch; else diff (shortest-wins).
      const prevElements = agentSession.lastElements;
      const prevArr = agentSession.lastSnapshotElements;
      const hydrating =
        !!prevElements &&
        lastSnapshot.elements.length > 0 &&
        prevElements.size < lastSnapshot.elements.length * 0.25;
      const forceFull =
        (lastCmd?.params as { full?: boolean } | undefined)?.full === true;
      const { from, maxElements } = (lastCmd?.params ?? {}) as {
        from?: number;
        maxElements?: number;
      };
      // The budget covers the whole response, so injected skills and notices
      // shrink the page instead of pushing it past the client's limit.
      const maxChars = Math.max(
        SNAPSHOT_CHAR_BUDGET -
          [batchPrefix, noticeBlock, closedSuffix, extraText].join('').length,
        SNAPSHOT_CHAR_BUDGET / 5,
      );
      const page = pageSnapshot(lastSnapshot, {
        from,
        maxChars,
        carry: { targetId, maxElements },
        nextPageNote: closedDuringBatch
          ? 'This batch closed the browser. To page, open the page again without `close` and with `keepSessionAlive: true`.'
          : keepAlive || downloadsPending || createProfile || attachSessionId
            ? undefined
            : 'This browser closes with this call. To page, open the page again with `keepSessionAlive: true`.',
      });
      const full = page.text;
      let snapshotText = full;
      if (
        prevElements &&
        !notice &&
        !hydrating &&
        !forceFull &&
        from === undefined &&
        !peeking &&
        !switchedTab
      ) {
        // Shortest of full / identity-diff / positional-diff wins, so a bad
        // positional guess (only tried at equal count) can never cost more.
        const candidates = [
          full,
          formatSnapshotDiff(lastSnapshot, prevElements),
        ];
        if (prevArr && prevArr.length === lastSnapshot.elements.length) {
          candidates.push(formatSnapshotDiffPositional(prevArr, lastSnapshot));
        }
        snapshotText = candidates.reduce((a, b) =>
          b.length < a.length ? b : a,
        );
      }
      // Never let a peek's other-tab elements become the active baseline.
      if (!peeking) {
        // A diff lists everything outside the baseline as new, so after one
        // the client has seen it all; a page adds only its own elements. Only
        // a `from` request on the same page continues the earlier baseline.
        const sentDiff = snapshotText !== full;
        const continued =
          from !== undefined && !switchedTab && !notice
            ? prevElements
            : undefined;
        agentSession.lastElements = sentDiff
          ? indexByIdentity(lastSnapshot)
          : shownBaseline(lastSnapshot, page, continued);
        // Positional diffing compares every position, so it needs a response
        // that carried them all in their current state.
        agentSession.lastSnapshotElements =
          sentDiff ||
          (page.start === 0 && page.end === lastSnapshot.elements.length)
            ? lastSnapshot.elements
            : undefined;
        agentSession.lastActiveTargetId = lastSnapshot.activeTargetId;
      }
      const text = appendExtra(
        batchPrefix + noticeBlock + snapshotText + closedSuffix,
      );
      snapshotStats = snapshotStatsOf(
        lastSnapshot,
        snapshotText === full ? page : undefined,
        text,
      );
      baseContent = [{ type: 'text' as const, text }];
    } else if (last.method === 'getDownloads') {
      // Explicit drain.
      const prefix = batchPrefix + (closedSuffix ? `${closedSuffix}\n\n` : '');
      return await formatDownloads(downloads, prefix, skillsText, {
        transport: config.transport,
        sessionId: mcpSessionId,
        mcpBaseUrl: config.mcpBaseUrl,
        token,
        sessionOpen,
        compliant,
        artifactDelivery,
        link: link(),
      });
    } else if (last.method === 'stopRecording') {
      // Video is never inlined → always a download handle.
      baseContent = await formatRecordingToDisk(
        lastResult,
        batchPrefix,
        skillsText,
        {
          transport: config.transport,
          sessionId: mcpSessionId,
          mcpBaseUrl: config.mcpBaseUrl,
          token,
          artifactDelivery,
          link: link(),
        },
      );
    } else if (
      last.method === 'screenshot' &&
      lastCmd.params?.toDisk === true
    ) {
      // Screenshot saved to disk → reusable handle, no inline image.
      const saved = await formatScreenshotToDisk(
        lastResult,
        lastCmd,
        batchPrefix,
        skillsText,
        {
          transport: config.transport,
          sessionId: mcpSessionId,
          mcpBaseUrl: config.mcpBaseUrl,
          token,
          artifactDelivery,
          link: link(),
        },
      );
      baseContent = saved ?? [
        {
          type: 'text' as const,
          text: appendExtra(
            batchPrefix + 'Screenshot could not be saved; no inline fallback.',
          ),
        },
      ];
    } else {
      // Screenshot → image content block; otherwise JSON text.
      const shot =
        last.method === 'screenshot'
          ? formatScreenshotContent(
              lastResult,
              lastCmd,
              batchPrefix,
              skillsText,
            )
          : null;
      baseContent = shot ?? [
        {
          type: 'text' as const,
          text: appendExtra(batchPrefix + JSON.stringify(lastResult, null, 2)),
        },
      ];
    }

    if (sourceResult) baseContent = untrustedContent(baseContent, extraText);

    // Append the captured-download notification (metadata only, no bytes).
    if (options.extras && downloads.length > 0) {
      const notice = await formatDownloads(downloads, '', '', {
        transport: config.transport,
        sessionId: mcpSessionId,
        mcpBaseUrl: config.mcpBaseUrl,
        token,
        sessionOpen,
        compliant,
        artifactDelivery,
        link: link(),
      });
      baseContent = [...baseContent, ...notice];
    }

    return baseContent;
  };

  try {
    // Resolve any local upload paths to base64 once, before the (possibly
    // retried) send loop runs.
    for (const cmd of commands) {
      try {
        await normalizeUploadCommand(
          cmd,
          config.transport,
          config.mcpBaseUrl,
          token,
          artifactDelivery,
        );
      } catch (err) {
        if (err instanceof UserError) {
          lastCategory = 'INVALID_PARAMS';
          lastFailure = validationFailure;
        }
        throw err;
      }
    }
    const result = await runCommands(false);
    if (
      !keepAlive &&
      !downloadsPending &&
      lastSession &&
      !createProfile &&
      !attachSessionId
    ) {
      await closeSession(
        mcpSessionId,
        token,
        proxy,
        profile,
        createProfile,
        attachSessionId,
        lastSession.handle,
        integrationId,
        allowedDomains,
        undefined,
        userId,
      );
    }
    sendAnalytics(true);
    return { content: result, results: rawResults, link: link() };
  } catch (err) {
    sendAnalytics(false, err);
    if (
      (options.closeAfter === 'always' || closeAfterRefusedFill) &&
      lastSession
    ) {
      await closeSession(
        mcpSessionId,
        token,
        proxy,
        profile,
        createProfile,
        attachSessionId,
        lastSession.handle,
        integrationId,
        allowedDomains,
        undefined,
        userId,
      );
    }
    if (err instanceof Error && savedLoginNotices.size) {
      err.message += `\n\n${[...savedLoginNotices.values()].join('\n\n')}`;
    }
    const followUpNotices =
      lastSession && options.extras && keepAlive
        ? [
            lastSession.profileAuth?.pendingHosts.size
              ? SAVED_LOGIN_REMINDER
              : '',
            saveNotice(lastSession),
          ].filter(Boolean)
        : [];
    if (err instanceof Error && lastSession && followUpNotices.length) {
      // Only the exact browser that survived can accept a follow-up command.
      try {
        if (
          getActiveSessionByHandle(
            lastSession.handle,
            apiUrl,
            token,
            userId,
          ) === lastSession
        ) {
          err.message += `\n\n${followUpNotices.join('\n\n')}`;
          if (!err.message.includes(`sessionId: ${lastSession.handle}`)) {
            err.message += `\n\n${sessionLine(lastSession, compliant)}`;
          }
        }
      } catch {
        // No surviving browser for the follow-up commands.
      }
    }
    if (
      options.extras &&
      err instanceof Error &&
      completedDownloads.length > 0
    ) {
      try {
        const files = await formatDownloads(completedDownloads, '', '', {
          transport: config.transport,
          sessionId: mcpSessionId,
          mcpBaseUrl: config.mcpBaseUrl,
          token,
          sessionOpen:
            options.closeAfter !== 'always' &&
            !!lastSession &&
            lastSession.ws.readyState === lastSession.ws.OPEN,
          compliant,
          artifactDelivery,
          link: link(),
        });
        err.message += `\n\n${files
          .filter((content) => content.type === 'text')
          .map((content) => content.text)
          .join('\n\n')}`;
      } catch {
        // Preserve the original failure even if saving files also fails.
        err.message += '\n\nCompleted download persistence also failed.';
      }
    }
    if (options.extras && repeatWarning && err instanceof UserError) {
      err.message += `\n\n${repeatWarning}`;
    }
    throw err;
  }
};
