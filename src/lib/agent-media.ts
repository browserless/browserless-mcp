import { readFile } from 'node:fs/promises';
import type { McpConfig } from '../@types/types.js';
import type { AgentRunResult } from '../tools/agent.js';
import {
  downloadOwner,
  FILE_TRANSFER_MAX_BYTES,
  getDownload,
  storeDownload,
} from './download-store.js';
import { fileLinks, replayViews } from './view-store.js';

export interface MediaInput {
  type: 'image' | 'video';
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'video/webm';
  body: Buffer;
  label: string;
  rationale: string;
  commandIndex: number;
  website?: string;
  width?: number;
  height?: number;
}

export const mediaOrigin = (
  config: Pick<McpConfig, 'transport' | 'mcpBaseUrl'>,
): string | undefined => {
  const url = URL.parse(config.mcpBaseUrl ?? '');
  if (
    config.transport !== 'httpStream' ||
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return;
  if (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    return url.origin;
  return undefined;
};

/** Public link to a stored file, on the path each surface is served under. */
export const fileLinkUrl = (
  config: Pick<McpConfig, 'transport' | 'mcpBaseUrl' | 'complianceMode'>,
  capability: string,
): string | undefined => {
  const origin = mediaOrigin(config);
  return origin
    ? `${origin}${config.complianceMode ? '/mcp/connector' : '/mcp'}/files/${capability}`
    : undefined;
};

type PdfLinkConfig = Pick<
  McpConfig,
  'transport' | 'mcpBaseUrl' | 'complianceMode'
>;
interface FileOwner {
  token?: string;
  sessionId?: string;
  viewOwner: string;
}

type StoredPdf =
  | { kind: 'path' | 'link' | 'store-full'; line: string }
  | { kind: 'no-address' };

const pdfStoreFull =
  "The server couldn't store the PDF for a link right now, so it is only attached to this reply.";

export async function storePdf(
  config: PdfLinkConfig,
  owner: FileOwner,
  filename: string,
  body: Buffer,
): Promise<StoredPdf> {
  if (config.transport === 'stdio') {
    const record = await storeDownload(
      filename,
      'application/pdf',
      body,
      downloadOwner(owner.token ?? ''),
      owner.sessionId,
    );
    return {
      kind: 'path',
      line: `Saved to ${record.path}; it is deleted after 15 minutes.`,
    };
  }
  if (!mediaOrigin(config)) return { kind: 'no-address' };
  const line = await fileLinkLine(config, owner.viewOwner, {
    mimeType: 'application/pdf',
    filename,
    body,
  });
  return line
    ? { kind: 'link', line }
    : { kind: 'store-full', line: pdfStoreFull };
}

// Types a browser shows inline without running page script. Anything else
// (HTML, SVG, XML) would run on this server's origin, so it is downloaded.
const INLINE_SAFE_TYPES = new Set([
  'application/pdf',
  'application/json',
  'application/zip',
  'text/plain',
  'text/csv',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'audio/mpeg',
  'audio/wav',
  'video/webm',
]);

/**
 * Store a file for a one-hour link that does not depend on the MCP session,
 * so clients that end the session after each call can still fetch it.
 * Undefined when the server has no public address or the store is full.
 */
export const FILE_LINK_PREFIX = 'Open or save it here';

export async function fileLinkLine(
  config: Pick<McpConfig, 'transport' | 'mcpBaseUrl' | 'complianceMode'>,
  owner: string,
  file: { mimeType: string; filename: string; body: Buffer },
): Promise<string | undefined> {
  if (!mediaOrigin(config)) return undefined;
  // The link store only accepts names that are safe as a path segment.
  const filename = file.filename.replace(/[^A-Za-z0-9._-]+/g, '_');
  const mimeType = file.mimeType.split(';')[0].trim().toLowerCase();
  const stored = await fileLinks.put(owner, {
    body: file.body,
    mimeType: INLINE_SAFE_TYPES.has(mimeType)
      ? mimeType
      : 'application/octet-stream',
    filename: /^\.*$/.test(filename) ? 'download' : filename,
  });
  return stored
    ? `${FILE_LINK_PREFIX} (the link works for 1 hour, until ${new Date(stored.expires).toISOString()}): ${fileLinkUrl(config, stored.capability)}`
    : undefined;
}

export async function inlinePdfLine(
  config: PdfLinkConfig,
  owner: FileOwner,
  pdf: { filename: string; data: string; signedIn?: boolean },
): Promise<string> {
  if (pdf.signedIn)
    return 'This PDF is only attached to this reply. It may show signed-in content, so no link was created.';
  try {
    const body = Buffer.from(pdf.data, 'base64');
    if (body.length > FILE_TRANSFER_MAX_BYTES)
      return 'This PDF is only attached to this reply, because it is over the 50 MB limit.';
    const stored = await storePdf(config, owner, pdf.filename, body);
    return stored.kind === 'no-address'
      ? 'This PDF is only attached to this reply, because this server has no public address for file links.'
      : stored.line;
  } catch {
    return pdfStoreFull;
  }
}

export function matchesMediaType(
  body: Buffer,
  mime: MediaInput['mimeType'],
): boolean {
  if (mime === 'image/png')
    return (
      body.length >= 24 &&
      body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    );
  if (mime === 'image/jpeg')
    return (
      body.length >= 4 && body[0] === 255 && body[1] === 216 && body[2] === 255
    );
  if (mime === 'image/webp')
    return (
      body.length >= 12 &&
      body.toString('ascii', 0, 4) === 'RIFF' &&
      body.toString('ascii', 8, 12) === 'WEBP'
    );
  return (
    body.length >= 8 &&
    body.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163])) &&
    body.subarray(0, 4096).includes(Buffer.from('webm'))
  );
}

export async function prepareAgentMedia(
  owner: string,
  token: string,
  run: AgentRunResult,
  rationale = '',
) {
  const inputs: MediaInput[] = [];
  for (const [index, command] of run.results.entries()) {
    const result = command.result as
      { base64?: unknown; download?: { id?: string } } | undefined;
    let body: Buffer, mimeType: MediaInput['mimeType'];
    if (command.method === 'screenshot' && typeof result?.base64 === 'string') {
      const types = {
        png: 'image/png',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
      } as const;
      const type = command.params.type ?? 'png';
      if (
        !(typeof type === 'string' && type in types) ||
        result.base64.length > 4 * Math.ceil((50 * 1024 * 1024) / 3) ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(result.base64)
      )
        continue;
      mimeType = types[type as keyof typeof types];
      body = Buffer.from(result.base64, 'base64');
    } else if (command.method === 'stopRecording' && result?.download?.id) {
      const stored = getDownload(result.download.id, downloadOwner(token));
      if (!stored || stored.mimeType !== 'video/webm') continue;
      mimeType = 'video/webm';
      body = await readFile(stored.path);
    } else continue;
    if (!matchesMediaType(body, mimeType)) continue;
    const type = mimeType === 'video/webm' ? 'video' : 'image';
    let website: string | undefined;
    try {
      website = new URL(command.pageUrl ?? '').hostname.slice(0, 256);
    } catch {
      /* Unknown capture location. */
    }
    inputs.push({
      type,
      mimeType,
      body,
      label: `${type === 'image' ? 'Screenshot' : 'Recording'} ${inputs.filter((item) => item.type === type).length + 1}`,
      rationale: rationale.slice(0, 500),
      commandIndex: index + 1,
      ...(website ? { website } : {}),
      ...(mimeType === 'image/png'
        ? { width: body.readUInt32BE(16), height: body.readUInt32BE(20) }
        : {}),
    });
  }
  return inputs.length ? replayViews.prepareMedia(owner, inputs) : undefined;
}
