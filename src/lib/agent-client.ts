import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { UserError } from 'fastmcp';
import WebSocket from 'ws';
import { z } from 'zod';
import { createSkillState } from '../skills/index.js';
import { hashToken, isMeaningfulBody } from './utils.js';
import {
  diagnosticPreview,
  diagnosticString,
  UNSAFE_DIAGNOSTIC_CHARACTERS,
} from './diagnostic-string.js';
import {
  recordUpstreamCall,
  recordSessionLifetime,
} from './metrics-recorders.js';
import type { CreateProfileParams } from '../tools/schemas.js';
import type {
  ActiveSession,
  AgentMessage,
  AgentResponse,
  PersonaOptions,
  ProxyOptions,
} from '../@types/types.js';

// Re-export the protocol types consumers of `@browserless.io/mcp/agent-client`
// need (e.g. a hosted Agent constructor that takes `proxy?: ProxyOptions`).
export type {
  ProxyOptions,
  PersonaOptions,
  ActiveSession,
  AgentMessage,
  AgentResponse,
  AgentError,
} from '../@types/types.js';

// Matches the `tool` value on MCP Tool Request for this tool.
const AGENT_TOOL_NAME = 'browserless_agent';

const stripeLinkOperations = new WeakMap<ActiveSession, Promise<void>>();

type PendingResponse = {
  method: string;
  resolve: (response: AgentResponse) => void;
  reject: (error: Error) => void;
};
const pendingResponses = new WeakMap<WebSocket, Map<number, PendingResponse>>();

// Count of agent commands awaiting a response per session. A command may run
// past the idle TTL (an explicit long timeoutMs), so the sweep must not evict a
// session with work still in flight — doing so would send `close` on the same
// socket and abort the pending command. Mirrors the stripeLinkOperations guard.
const inFlightCommands = new WeakMap<ActiveSession, number>();
const beginCommand = (session: ActiveSession): void => {
  inFlightCommands.set(session, (inFlightCommands.get(session) ?? 0) + 1);
};
const endCommand = (session: ActiveSession): void => {
  const remaining = (inFlightCommands.get(session) ?? 1) - 1;
  if (remaining > 0) inFlightCommands.set(session, remaining);
  else inFlightCommands.delete(session);
};
const hasInFlightCommand = (session: ActiveSession): boolean =>
  (inFlightCommands.get(session) ?? 0) > 0;

const humanHandoffs = new WeakMap<ActiveSession, string>();
type HumanHandoff = {
  key: string;
  session: ActiveSession;
  expires: number;
  reserved?: boolean;
  close?: () => Promise<void>;
  closing?: Promise<void>;
};
const handoffHandles = new Map<string, HumanHandoff>();
export const MAX_HANDOFFS_PER_CALLER = 4;
const handoffKey = (
  handle: string,
  apiUrl: string,
  token: string,
  userId?: string,
) => JSON.stringify([handle, apiUrl, hashToken(token), userId]);
// At capacity, the oldest expired guard can be forgotten. Open handoffs
// are never replaced.
export class HumanHandoffActiveError extends Error {
  constructor() {
    super(
      'A human handoff owns this browser. Wait for Done and check browserless_live_url action handoff_status with its viewRef before continuing. If it expired or disconnected, explicitly close the session before starting again. Do not create a replacement browser automatically.',
    );
  }
}
export const releaseHumanHandoff = (
  session: ActiveSession,
  generation?: string,
) => {
  if (generation && humanHandoffs.get(session) !== generation) return;
  humanHandoffs.delete(session);
  handoffHandles.delete(
    handoffKey(session.handle, session.apiUrl, session.token, session.userId),
  );
};

export function shortenHumanHandoffDeadline(
  session: ActiveSession,
  generation: string,
  expires: number,
) {
  if (humanHandoffs.get(session) !== generation) return;
  const handoff = handoffHandles.get(
    handoffKey(session.handle, session.apiUrl, session.token, session.userId),
  );
  if (handoff?.session === session)
    handoff.expires = Math.min(handoff.expires, expires);
}

/** Mint on the existing socket after excluding concurrent browser commands. */
export async function startHumanHandoff(
  session: ActiveSession,
  params: Record<string, unknown>,
  generation: string,
  onClose?: (result: unknown) => Promise<void>,
  prepareResponse?: (
    response: AgentResponse,
    request: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<AgentResponse>,
  ) => Promise<AgentResponse>,
  registerViewer?: (result: unknown) => number,
) {
  if (humanHandoffs.has(session)) throw new HumanHandoffActiveError();
  if (hasInFlightCommand(session) || session.ws.readyState !== WebSocket.OPEN)
    throw new Error(
      'The existing browser is busy or disconnected. Retry the handoff after the current operation finishes.',
    );
  const key = [...sessions].find(([, active]) => active === session)?.[0];
  if (!key) throw new Error('The existing browser session is unavailable.');
  const handoffs = [...handoffHandles.values()];
  const owned = handoffs.filter(
    ({ session: active }) =>
      active.token === session.token &&
      active.userId === session.userId &&
      active.apiUrl === session.apiUrl,
  );
  const now = Date.now();
  const atLimit =
    owned.length >= MAX_HANDOFFS_PER_CALLER
      ? owned
      : handoffs.length >= MAX_SESSIONS
        ? handoffs
        : undefined;
  const expired = atLimit?.find(
    (entry) => entry.expires <= now && !entry.reserved && !entry.closing,
  );
  const replacedGeneration = expired && humanHandoffs.get(expired.session);
  if (atLimit) {
    if (!expired || !replacedGeneration)
      throw new UserError(
        'Too many unresolved human handoffs. Complete or explicitly close an existing session first.',
      );
    expired.reserved = true;
  }
  humanHandoffs.set(session, generation);
  session.signedIn = true;
  const handoff: HumanHandoff = {
    key,
    session,
    expires: Infinity,
  };
  handoffHandles.set(
    handoffKey(session.handle, session.apiUrl, session.token, session.userId),
    handoff,
  );
  beginCommand(session);
  try {
    const request = (method: string, args: Record<string, unknown>) =>
      sendMessage(session.ws, { id: ++session.msgId, method, params: args });
    let response = await request('liveURL', params);
    if (!response.error && prepareResponse)
      response = await prepareResponse(response, request);
    if (response.error) releaseHumanHandoff(session, generation);
    else {
      handoff.expires = registerViewer
        ? registerViewer(response.result)
        : Date.now() +
          Math.min(
            typeof params.timeout === 'number' ? params.timeout : 300_000,
            900_000,
          );
      if (onClose) handoff.close = () => onClose(response.result);
      if (expired && replacedGeneration)
        releaseHumanHandoff(expired.session, replacedGeneration);
    }
    return response;
  } catch (error) {
    releaseHumanHandoff(session, generation);
    throw error;
  } finally {
    if (expired) expired.reserved = false;
    endCommand(session);
  }
}

export const clearExpiredStripeLinkContinuation = (
  session: ActiveSession,
): boolean => {
  const continuation = session.stripeLinkContinuation;
  if (!continuation || continuation.validUntil > Date.now()) {
    return false;
  }
  session.stripeLinkContinuation = undefined;
  session.skillState.fired.delete('agentic-checkout');
  return true;
};

export const acquireStripeLinkSessionOperation = async (
  session: ActiveSession,
): Promise<() => void> => {
  const previous = stripeLinkOperations.get(session) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const queued = previous.then(() => gate);
  stripeLinkOperations.set(session, queued);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    if (stripeLinkOperations.get(session) === queued) {
      stripeLinkOperations.delete(session);
    }
  };
};

/* ------------------------------------------------------------------ */
/*  Proxy schemas — used by agent.ts's AgentParamsSchema and by the    */
/*  session key fingerprinting below. Co-located here to avoid a       */
/*  circular dep with agent.ts.                                         */
/* ------------------------------------------------------------------ */

const ProxyOptionsObjectSchema = z.object({
  proxy: z
    .enum(['residential', 'datacenter'])
    .optional()
    .describe(
      'Routing tier. Datacenter is cheaper per MB; residential is less likely to be blocked.',
    ),
  proxyCountry: z
    .string()
    .regex(/^[A-Za-z]{2}$/, 'Must be a 2-letter ISO-2 country code')
    .transform((v) => v.toLowerCase())
    .optional()
    .describe('ISO-2 country code (e.g. "us", "de"). Normalized to lowercase.'),
  proxyState: z
    .string()
    .optional()
    .describe(
      'US state name (whitespace replaced with underscores, e.g. "new_york"). ' +
        'Plan-gated — non-eligible tokens get a 401.',
    ),
  proxyCity: z
    .string()
    .optional()
    .describe(
      'City-level targeting. Requires paid/enterprise plan — non-eligible tokens get a 401.',
    ),
  proxySticky: z
    .boolean()
    .optional()
    .describe(
      'Stable IP while the underlying WebSocket stays open. Reconnects ' +
        '(idle drop, network blip, browser crash) allocate a new sticky id.',
    ),
  proxyLocaleMatch: z
    .boolean()
    .optional()
    .describe('Match navigator locale to the proxy IP country.'),
  proxyPreset: z
    .string()
    .optional()
    .describe(
      'Named proxy preset (e.g. "px_amazon01"). Supported presets are ' +
        'plan-dependent; ask Browserless support for the list available to your token.',
    ),
  externalProxyServer: z
    .string()
    .regex(
      /^https?:\/\//i,
      'externalProxyServer must start with http:// or https://',
    )
    .optional()
    .describe('Bring-your-own upstream, e.g. http://user:pass@host:port'),
});

const DEPENDENT_PROXY_FIELDS = [
  'proxyCountry',
  'proxyState',
  'proxyCity',
  'proxySticky',
  'proxyLocaleMatch',
  'proxyPreset',
] as const;

export const ProxyOptionsSchema = ProxyOptionsObjectSchema.refine(
  (v) => {
    const hasDependent = DEPENDENT_PROXY_FIELDS.some((k) => v[k] !== undefined);
    return (
      !hasDependent ||
      v.proxy === 'residential' ||
      v.proxy === 'datacenter' ||
      !!v.externalProxyServer
    );
  },
  {
    message:
      'proxyCountry/proxyState/proxyCity/proxySticky/proxyLocaleMatch/proxyPreset ' +
      "require proxy: 'residential'/'datacenter' or externalProxyServer to be set; otherwise the API silently ignores them.",
  },
).refine((v) => v.proxyPreset === undefined || v.proxy === 'residential', {
  message: 'proxyPreset is supported only with proxy: "residential".',
});

export const PROXY_FIELDS = Object.keys(
  ProxyOptionsObjectSchema.shape,
) as Array<keyof ProxyOptions>;

export const PersonaOptionsSchema = z.object({
  emulationOs: z
    .enum(['windows', 'macos', 'linux', 'android', 'ios'])
    .optional()
    .describe(
      'OS persona for platform spoofing. "android" and "ios" select a mobile persona (iPhone or iPad for "ios"). Set on the first call before navigation.',
    ),
  emulatedDevice: z
    .string()
    .optional()
    .describe(
      'Mobile device slug, used only with emulationOs="android" or "ios" (for example "pixel-8", "iphone-16", "ipad-pro-11"). An omitted or unknown slug lets the server pick a device.',
    ),
  deviceType: z
    .enum(['phone', 'tablet'])
    .optional()
    .describe(
      'Mobile device kind: "phone" (default; an iPhone on ios) or "tablet" (an iPad). Use "tablet" only when the task needs an iPad or tablet layout. "tablet" requires emulationOs="ios"; Android accepts only "phone". A named emulatedDevice fixes its own kind and must agree with this value.',
    ),
  screen: z
    .string()
    .trim()
    .refine((value) => {
      const match = /^(\d{2,5})x(\d{2,5})$/.exec(value);
      if (!match) return false;
      const width = Number(match[1]);
      const height = Number(match[2]);
      return width >= 640 && width <= 7680 && height >= 640 && height <= 7680;
    }, 'screen must be WIDTHxHEIGHT with each dimension between 640 and 7680')
    .optional()
    .describe(
      'Desktop screen as WIDTHxHEIGHT, with each dimension from 640 through 7680. Desktop personas only.',
    ),
  deviceScaleFactor: z
    .union([z.literal(1), z.literal(1.25)])
    .optional()
    .describe('Desktop device pixel ratio. Desktop personas only.'),
  deviceSlot: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      'Stable desktop device slot. The server validates the account-specific upper bound.',
    ),
});

export const PERSONA_FIELDS = Object.keys(PersonaOptionsSchema.shape) as Array<
  keyof PersonaOptions
>;

const hasPersona = (persona?: PersonaOptions): boolean =>
  !!persona && PERSONA_FIELDS.some((field) => persona[field] !== undefined);

// The server opens a mobile persona as a phone when deviceType is omitted, so
// an explicit "phone" later must not count as a change to that session.
const retainedValue = (
  existing: PersonaOptions | undefined,
  field: keyof PersonaOptions,
) =>
  field === 'deviceType' &&
  existing?.deviceType === undefined &&
  (existing?.emulationOs === 'android' || existing?.emulationOs === 'ios')
    ? 'phone'
    : existing?.[field];

const hasPersonaConflict = (
  existing: PersonaOptions | undefined,
  requested: PersonaOptions,
): boolean =>
  PERSONA_FIELDS.some(
    (field) =>
      requested[field] !== undefined &&
      retainedValue(existing, field) !== requested[field],
  );

/**
 * Thrown when the agent WebSocket upgrade is rejected with a non-101 HTTP
 * response. Carries the status code and body so the tool layer can render a
 * status-specific UserError.
 */
export class UpgradeError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly statusMessage: string,
    public readonly body: string,
  ) {
    const detail = body.trim() || statusMessage || 'no body';
    super(`Agent WebSocket upgrade rejected: HTTP ${statusCode} — ${detail}`);
    this.name = 'UpgradeError';
  }
}

/**
 * UpgradeError specialization for the profile-not-found case (404 on the WS
 * upgrade when `?profile=` was supplied). Mirrors api-client.ts so all tools
 * surface profile errors through the same UserError pattern.
 */
export class ProfileNotFoundError extends UpgradeError {
  constructor(
    public readonly profile: string,
    statusMessage: string,
    body: string,
  ) {
    super(404, statusMessage, body);
    this.name = 'ProfileNotFoundError';
    const trimmed = body.trim();
    this.message = isMeaningfulBody(trimmed)
      ? trimmed
      : `Profile "${profile}" was not found for the configured token.`;
  }
}

/**
 * The browser behind a handle is gone. Raised instead of launching a blank
 * replacement, so the caller learns its page state was lost before acting.
 */
export class SessionLostError extends Error {
  constructor(
    readonly lastUrl?: string,
    // An attached browser belongs to its caller; this server cannot open another.
    readonly attached = false,
  ) {
    super(
      (attached
        ? 'Browser session lost: could not re-attach to the attached browser, so its page state ' +
          'is unavailable. A new browser needs a new attach target.'
        : 'Browser session lost: the browser behind this sessionId closed and its page state ' +
          '(cookies, logins, form input, open tabs) is gone. No command was run on a replacement browser.') +
        (lastUrl ? ` Last page: ${lastUrl}` : ''),
    );
    this.name = 'SessionLostError';
  }
}

/** A caller attempted to redefine immutable persona state on a live browser. */
export class PersonaConflictError extends Error {
  constructor(
    message = 'Persona options are fixed when a browser session opens. Close the session before changing them.',
  ) {
    super(message);
    this.name = 'PersonaConflictError';
  }
}

// Upgrade statuses where a one-shot retry cannot help: bad request (400),
// bad auth (401), forbidden by plan/policy (403), missing resource (404), or
// concurrency limit (429). Retrying a 429 just opens another session and
// stacks more lingering sessions against the same limit, so stop instead.
const NON_RETRYABLE_UPGRADE_STATUSES = new Set([400, 401, 403, 404, 429]);

export const isRetryableUpgradeError = (err: unknown): boolean => {
  if (err instanceof PersonaConflictError) return false;
  if (err instanceof UpgradeError) {
    // A 2xx UpgradeError is a structurally-bad success response — retrying
    // can't fix the shape (and may duplicate side effects), so don't.
    if (err.statusCode >= 200 && err.statusCode < 300) return false;
    return !NON_RETRYABLE_UPGRADE_STATUSES.has(err.statusCode);
  }
  return true;
};

const sessions = new Map<string, ActiveSession>();
const MAX_REPEAT_BATCHES = 1024;

export const createRepeatState = (): Map<string, number> => new Map();

/** Count normalized batches in bounded LRU history, retaining no parameter values. */
export const detectRepetition = (
  state: Map<string, number>,
  commands: Array<{ method: string; params: Record<string, unknown> }>,
): { count: number; warning: string } => {
  const key = createHash('sha256')
    .update(
      JSON.stringify(commands, (_key, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
            )
          : value,
      ),
    )
    .digest('hex');
  const count = (state.get(key) ?? 0) + 1;
  state.delete(key);
  state.set(key, count);
  if (state.size > MAX_REPEAT_BATCHES) {
    state.delete(state.keys().next().value!);
  }
  return {
    count,
    warning:
      count >= 3
        ? `REPETITION WARNING: This command batch has been attempted ${count} times in this session. Re-read your plan and check progress before continuing.`
        : '',
  };
};

const createdAt = new WeakMap<ActiveSession, number>();
// In-flight session creations keyed by session key. Concurrent
// getOrCreateSession callers await the same promise instead of each
// opening their own WebSocket.
const pending = new Map<string, Promise<ActiveSession>>();
// Retain creation-state persona and proxy routing across socket eviction so an
// echoed handle can recreate coherently without repeating first-call options.
const retainedPersonas = new Map<string, PersonaOptions>();
// null is an explicit no-proxy configuration; absence means no retained state.
const retainedProxies = new Map<string, ProxyOptions | null>();
// Keep the profile and policy together so a recreated browser cannot inherit
// a profile from a different policy when the original socket is gone.
const retainedBindings = new Map<
  string,
  { profile?: string; compliant: boolean }
>();

/** Flag every agent browser of this caller; a live URL names a browser, not a session. */
export const markCallerSessionsSignedIn = (
  apiUrl: string,
  token: string,
  userId?: string,
): void => {
  for (const session of sessions.values())
    if (
      session.apiUrl === apiUrl &&
      session.token === token &&
      session.userId === userId
    )
      session.signedIn = true;
};

/** Resolve only the already-open handled browser; never reconnect or adopt. */
export const getActiveSessionByHandle = (
  handle: string,
  apiUrl: string,
  token: string,
  userId?: string,
  touch = true,
): ActiveSession => {
  handle = normalizeSessionHandle(handle) ?? '';
  const matches = [...sessions.values()].filter(
    (session) =>
      session.handle === handle &&
      session.apiUrl === apiUrl &&
      session.token === token &&
      session.userId === userId &&
      session.ws.readyState === WebSocket.OPEN,
  );
  if (matches.length !== 1) {
    throw new Error(
      'The requested browser session is unavailable. Open or resume it with browserless_agent first.',
    );
  }
  if (touch) matches[0].lastUsedAt = Date.now();
  return matches[0];
};

const DEFAULT_TIMEOUT = 60_000;
// Parse a positive millisecond env value, falling back when unset or invalid
// (clamped to a valid setInterval/comparison range).
const parsePositiveMs = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 && n <= 2_147_483_647 ? n : fallback;
};
// Idle window before a pooled agent session is reaped and properly closed on the
// cloud. Configurable so ops can free concurrency slots sooner than the
// 15-minute default.
const IDLE_TTL_MS = parsePositiveMs(
  process.env.MCP_IDLE_TTL_MS,
  15 * 60 * 1000,
);
const MAX_SESSIONS = 500;
const MAX_RETAINED_CONFIGS = 500;
// Browsers lost without an explicit close, reported once to the next call on
// their handle instead of silently replaced by a blank browser.
// Only creation browsers outlive their socket, so only they keep the session to
// re-attach; the rest keep just the last URL rather than their snapshot caches.
const lostSessions = new Map<
  string,
  {
    lastUrl?: string;
    reattachable?: ActiveSession;
    // The lost browser, so a late failure of an older one leaves this record.
    owner?: WeakRef<ActiveSession>;
  }
>();
// Every key this process has opened. A server-minted handle (`s:`) missing here
// belonged to an earlier process or another server, so its browser is gone too.
const knownKeys = new Map<string, true>();
export type LostBrowser = { lastUrl?: string };
// Bumped by each explicit close, so a recovery that fails after one does not
// bring back the record that close cleared.
const closeGenerations = new Map<string, number>();
// Loss carried by an in-flight creation, so callers that join it report it too.
// `browser` is filled once known: a pending re-attach may still succeed.
const pendingLoss = new Map<string, { browser?: LostBrowser }>();
const remember = <T>(map: Map<string, T>, key: string, value: T) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_RETAINED_CONFIGS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};
const markLost = (key: string, session: ActiveSession) =>
  remember(lostSessions, key, {
    lastUrl: session.pageUrl ?? session.lastUrl,
    reattachable: session.creationSessionId ? session : undefined,
    owner: new WeakRef(session),
  });
// Delete by identity, not by a captured key: adoption re-keys a live session.
// Still cached means nobody closed it on purpose.
const forgetClosedSocket = (ws: WebSocket) => {
  for (const [key, session] of sessions) {
    if (session.ws === ws) {
      sessions.delete(key);
      markLost(key, session);
    }
  }
};
// mcp session id -> last time a request arrived on it. `disconnect` is the
// primary signal, but a client that abandons a transport never sends one.
const mcpSeenAt = new Map<string, number>();

export const noteMcpSession = (id: string | undefined): void => {
  if (id) mcpSeenAt.set(id, Date.now());
};

export const dropMcpSession = (id: string | undefined): void => {
  if (id) mcpSeenAt.delete(id);
};

const properClose = (
  key: string,
  session: ActiveSession,
  reason: string,
): void => {
  const ws = session.ws;
  // Unlike send(), cleanup must never reconnect and launch a new browser.
  // Attached (attachSessionId) and profile-creation browsers are owned
  // elsewhere — their id is held in creationSessionId and keepSessionAlive does
  // not manage them. Evicting the idle agent connection must close only our
  // socket, never send the agent `close` command, or it would destroy a browser
  // the MCP process did not create (e.g. an autologin runner's session).
  const closing =
    ws.readyState === WebSocket.OPEN && !session.creationSessionId
      ? sendMessage(
          ws,
          { id: ++session.msgId, method: 'close', params: {} },
          5000,
        )
      : Promise.resolve();
  // Stop reuse and repeated eviction while the close response is in flight.
  sessions.delete(key);
  markLost(key, session);
  const bornAt = createdAt.get(session);
  if (bornAt !== undefined) recordSessionLifetime('agent', Date.now() - bornAt);
  void closing
    .catch(() => {
      /* browser may already be gone */
    })
    .finally(() => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      // Bound caller-controlled values, keeping all scope suffixes intact.
      const displayKey = getSessionKey(
        undefined,
        session.token,
        session.proxy,
        session.profile,
        session.createProfile,
        session.createProfile ? undefined : session.creationSessionId,
        session.handle,
        session.integrationId,
        session.allowedDomains,
        session.userId,
      );
      const handleStart = displayKey.indexOf('conv#') + 'conv#'.length;
      const preview = diagnosticPreview(session.handle);
      let suffix = displayKey.slice(handleStart + session.handle.length);
      const attachId = session.creationSessionId;
      if (attachId) {
        const attachPreview = diagnosticPreview(attachId);
        suffix = suffix.replace(
          KEY_SEP + 'attach#' + attachId,
          () =>
            KEY_SEP +
            'attach#' +
            attachPreview +
            (attachPreview.length < attachId.length ? '…' : ''),
        );
      }
      const diagnosticKey =
        displayKey.slice(0, handleStart) +
        preview +
        (preview.length < session.handle.length ? '…' : '') +
        suffix;
      console.error(
        `[agent-client] evicted session key=${diagnosticString(diagnosticKey, Infinity)} reason=${reason}`,
      );
    });
};

// Cumulative count of pooled agent sessions the sweep has proper-closed.
let sweptTotal = 0;

/** Agent browser sessions currently held in the pool. Telemetry read-only. */
export const activeAgentSessionCount = (): number => sessions.size;

/** Agent sessions mid-creation (in-flight getOrCreateSession). Telemetry read-only. */
export const pendingSessionCount = (): number => pending.size;

/** Pooled agent sessions with a command in flight. Telemetry read-only. */
export const inFlightCommandCount = (): number =>
  [...sessions.values()].filter(hasInFlightCommand).length;

/** Cumulative agent sessions swept since start. Source for an observable counter. */
export const sweptSessionTotal = (): number => sweptTotal;

// Sweep periodically and on getOrCreateSession; the map is bounded.
export const sweepSessions = (
  now = Date.now(),
  maxSessions = MAX_SESSIONS,
): void => {
  const handoffActive = new Set<ActiveSession>();
  for (const entry of handoffHandles.values())
    if (entry.expires > now) handoffActive.add(entry.session);
  for (const [key, session] of sessions) {
    clearExpiredStripeLinkContinuation(session);
    if (
      stripeLinkOperations.has(session) ||
      session.stripeLinkContinuation ||
      hasInFlightCommand(session) ||
      handoffActive.has(session)
    ) {
      continue;
    }
    if (now - session.lastUsedAt > IDLE_TTL_MS) {
      properClose(key, session, 'idle');
      sweptTotal++;
    }
  }
  if (sessions.size <= maxSessions) return;
  const overage = sessions.size - maxSessions;
  const oldest = [...sessions.entries()]
    .filter(
      ([, session]) =>
        !stripeLinkOperations.has(session) &&
        !session.stripeLinkContinuation &&
        !hasInFlightCommand(session) &&
        !handoffActive.has(session),
    )
    .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)
    .slice(0, overage);
  for (const [key, session] of oldest) {
    properClose(key, session, 'cap');
    sweptTotal++;
  }
};

let sweepTimer: ReturnType<typeof setInterval> | undefined;
export const startSweepTimer = (): void => {
  if (sweepTimer) return;
  const ms = parsePositiveMs(process.env.MCP_SWEEP_MS, 60_000);
  sweepTimer = setInterval(() => sweepSessions(), ms);
  sweepTimer.unref();
};

export const stopSweepTimer = (): void => {
  clearInterval(sweepTimer);
  sweepTimer = undefined;
};

// Readable labels in diagnostics; tuple serialization, not this separator,
// keeps caller-controlled values from forging other session-key segments.
const KEY_SEP = '\u0000';

// Hash externalProxyServer rather than serialize it raw: the session key is
// logged on eviction and the URL may carry user:pass credentials. Hashing
// keeps per-upstream distinctness without putting secrets in stderr.
const fingerprintValue = (
  field: (typeof PROXY_FIELDS)[number],
  value: unknown,
): string =>
  field === 'externalProxyServer'
    ? `external#${hashToken(String(value))}`
    : String(value);

/**
 * Build a stable, credential-free key segment for a proxy config — identical
 * configs fingerprint the same regardless of key order. `externalProxyServer`
 * is SHA-256 hashed so credentials never land in the eviction log.
 */
export const proxyFingerprint = (proxy?: ProxyOptions): string => {
  if (!proxy) return '';
  const parts = PROXY_FIELDS.map((k) =>
    proxy[k] === undefined ? null : `${k}=${fingerprintValue(k, proxy[k])}`,
  ).filter(Boolean);
  return parts.length ? KEY_SEP + parts.join('&') : '';
};

// Remote clients mint a fresh MCP session per turn and after every 401, so the
// MCP session id alone can't pin a browser — an echoed handle survives churn.
// Attached browsers are keyed by the header id, never by an echoed handle.
export const sessionHandle = (
  mcpSessionId: string | undefined,
  token: string,
  echoed?: string,
): string => echoed ?? mcpSessionId ?? `stdio:${hashToken(token)}`;

// Match MCP trimming while preserving blank library echoes as "no handle".
const normalizeSessionHandle = (handle?: string): string | undefined => {
  const normalized = handle?.trim();
  if (normalized && normalized.search(UNSAFE_DIAGNOSTIC_CHARACTERS) !== -1) {
    throw new PersonaConflictError(
      'sessionId must not contain control, format, or line separator characters',
    );
  }
  return normalized || undefined;
};

// A handle owns one browser per token/user. Scope is checked on the session,
// not included in its lookup key: changing scope must not fork that browser.
const sessionCacheKey = (handle: string, token: string, userId?: string) =>
  JSON.stringify([hashToken(token), handle, userId ? hashToken(userId) : null]);

const integrationScope = (integrationId?: string, allowedDomains?: string[]) =>
  JSON.stringify([
    integrationId || null,
    integrationId ? [...(allowedDomains ?? [])].sort() : [],
  ]);

const assertSessionPolicy = (
  stored: boolean | undefined,
  requested: boolean,
) => {
  if (stored !== undefined && stored !== requested) {
    throw new PersonaConflictError(
      'Session policy must match the browser session owning this handle.',
    );
  }
};

const assertSessionBinding = (
  session: ActiveSession,
  integrationId?: string,
  allowedDomains?: string[],
  attachSessionId?: string,
  createProfile?: CreateProfileParams,
): void => {
  if (
    integrationScope(session.integrationId, session.allowedDomains) !==
    integrationScope(integrationId, allowedDomains)
  ) {
    throw new PersonaConflictError(
      'Integration binding and allowed domains must match the browser session.',
    );
  }
  if (attachSessionId && session.creationSessionId !== attachSessionId) {
    throw new PersonaConflictError(
      'Attach target must match the browser session owning this handle.',
    );
  }
  if (createProfile && session.createProfile?.name !== createProfile.name) {
    throw new PersonaConflictError(
      'Profile creation target must match the browser session owning this handle.',
    );
  }
};

// Legacy exported/diagnostic format; never use this delimiter-joined value as
// a security lookup key. The pool uses the private structured tuple above.
export const getSessionKey = (
  mcpSessionId: string | undefined,
  token: string,
  proxy?: ProxyOptions,
  profile?: string,
  createProfile?: CreateProfileParams,
  attachSessionId?: string,
  echoedSessionId?: string,
  integrationId?: string,
  allowedDomains?: string[],
  userId?: string,
): string =>
  [
    `t:${hashToken(token)}`,
    KEY_SEP +
      'conv#' +
      (attachSessionId
        ? `attach:${attachSessionId}`
        : sessionHandle(mcpSessionId, token, echoedSessionId)),
    // A returned handle identifies proxy and profile state, so neither is folded
    // into the key for an echoed handle; integration bindings remain contractual
    // scope and must be repeated on every call.
    echoedSessionId ? '' : proxyFingerprint(proxy),
    echoedSessionId || !profile
      ? ''
      : KEY_SEP + 'profile#' + hashToken(profile),
    createProfile ? KEY_SEP + 'create#' + hashToken(createProfile.name) : '',
    attachSessionId ? KEY_SEP + 'attach#' + attachSessionId : '',
    // Preserve the exported integration fingerprint, independent of domain order.
    integrationId
      ? KEY_SEP +
        'int#' +
        hashToken(integrationScope(integrationId, allowedDomains))
      : '',
    userId ? KEY_SEP + 'user#' + hashToken(userId) : '',
  ].join('');

// Concatenating a path onto the base breaks when the base carries a query:
// `host?token=x` + `/chromium/agent` parses as path `/`, the raw CDP socket.
const apiEndpoint = (apiUrl: string, path: string, ws = false): URL => {
  const url = new URL(ws ? apiUrl.replace(/^http/i, 'ws') : apiUrl);
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') + path;
  return url;
};

/**
 * Build the WebSocket URL for `/chromium/agent`, appending `token`, proxy, and
 * persona params. Boolean proxy flags follow the API's presence-only contract.
 */
export const buildAgentWsUrl = (
  apiUrl: string,
  token: string,
  proxy?: ProxyOptions,
  profile?: string,
  sessionId?: string,
  compliant = false,
  integrationId?: string,
  allowedDomains?: string[],
  os?: string,
  humanlike?: boolean,
  record?: boolean,
  persona?: PersonaOptions,
): string => {
  if (os && persona?.emulationOs && os !== persona.emulationOs) {
    throw new PersonaConflictError(
      '`os` and `emulationOs` must match when both are provided.',
    );
  }
  const url = apiEndpoint(apiUrl, '/chromium/agent', true);
  url.searchParams.set('token', token);
  // On attach (sessionId set) the creation session already owns proxy/profile from
  // POST /profile; skip them. integrationId isn't carried there (combo rejected upstream).
  // emulationOs is likewise carried by the running browser on reconnect (enterprise
  // restores requestedEmulationOs from the instance), so it's only set on a fresh connect.
  if (sessionId) {
    if (record) {
      throw new PersonaConflictError(
        'Recording cannot be armed on an attached browser. Start a new browser session with `record: true` instead.',
      );
    }
    if (hasPersona(persona) || os !== undefined) {
      throw new PersonaConflictError(
        'Persona options cannot redefine an attached browser. Set the persona when the browser session is created.',
      );
    }
    url.searchParams.set('sessionId', sessionId);
    if (humanlike !== undefined)
      url.searchParams.set('humanlike', String(humanlike));
    return url.toString();
  }
  // Compliant surface exposes no proxy/profile — the schema and run()-layer
  // guards already reject them, but hard-drop here too so no caller path can
  // put them on the wire (last line of defense before the upstream connect).
  if (!compliant) {
    if (proxy) ProxyOptionsSchema.parse(proxy);
    if (proxy?.proxy) url.searchParams.set('proxy', proxy.proxy);
    if (proxy?.proxyCountry)
      url.searchParams.set('proxyCountry', proxy.proxyCountry);
    if (proxy?.proxyState) url.searchParams.set('proxyState', proxy.proxyState);
    if (proxy?.proxyCity) url.searchParams.set('proxyCity', proxy.proxyCity);
    if (
      proxy?.proxySticky ||
      ((persona?.emulationOs ?? os) !== undefined &&
        proxy?.proxySticky === false)
    ) {
      url.searchParams.set('proxySticky', String(proxy.proxySticky));
    }
    if (proxy?.proxyLocaleMatch)
      url.searchParams.set('proxyLocaleMatch', 'true');
    if (proxy?.proxyPreset)
      url.searchParams.set('proxyPreset', proxy.proxyPreset);
    if (proxy?.externalProxyServer)
      url.searchParams.set('externalProxyServer', proxy.externalProxyServer);
    if (profile) url.searchParams.set('profile', profile);
    // Opt the agent socket into the stealth stack with a spoofed desktop OS.
    // Without it the agent (BraveStealthBrowser) reports native Linux under a
    // Chrome-masked UA — an incoherent fingerprint anti-bot checks flag.
    const emulationOs = persona?.emulationOs ?? os;
    if (emulationOs) url.searchParams.set('emulationOs', emulationOs);
    // Human-like cursor/pacing — lifts the passive score of invisible anti-bot
    // challenges (the agent otherwise moves no mouse). Read at session creation.
    if (humanlike) url.searchParams.set('humanlike', 'true');
    // enterprise reads ?integrationId=/?allowedDomains= on a fresh connection to
    // bind the resolver so loadSecret can resolve op:// refs; allowedDomains scopes fills.
    if (integrationId) {
      url.searchParams.set('integrationId', integrationId);
      if (allowedDomains?.length)
        url.searchParams.set('allowedDomains', JSON.stringify(allowedDomains));
    }
    for (const field of PERSONA_FIELDS) {
      if (field === 'emulationOs') continue;
      const value = persona?.[field];
      if (value !== undefined) url.searchParams.set(field, String(value));
    }
  }
  // Recording is armed only when launching a new browser.
  if (record) url.searchParams.set('record', 'true');
  return url.toString();
};

interface AgentCapability {
  available?: boolean;
  availableAt?: string[];
}

export interface AgentCapabilityManifest {
  version: number;
  route: string;
  capabilities: Record<string, AgentCapability>;
}

export const fetchAgentCapabilities = async (
  agentUrl: string,
  mcpTool = AGENT_TOOL_NAME,
  timeoutMs = 10_000,
): Promise<AgentCapabilityManifest> => {
  const url = new URL(agentUrl);
  url.protocol =
    url.protocol === 'wss:' || url.protocol === 'https:' ? 'https:' : 'http:';
  url.pathname += '/capabilities';

  const res = await fetch(url, {
    headers: { 'x-browserless-mcp-tool': mcpTool },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      `Capability discovery failed on /chromium/agent (${res.status}). Verify the token, plan, and route parameters.`,
    );
  }

  let manifest: AgentCapabilityManifest;
  try {
    manifest = (await res.json()) as AgentCapabilityManifest;
  } catch {
    throw new Error('Capability discovery returned invalid JSON.');
  }
  if (
    manifest?.version !== 1 ||
    typeof manifest.route !== 'string' ||
    !manifest.capabilities ||
    typeof manifest.capabilities !== 'object' ||
    Array.isArray(manifest.capabilities)
  ) {
    throw new Error('Capability discovery returned an unsupported manifest.');
  }
  return manifest;
};

/** Validate declared plan requirements before opening a browser session. */
export const preflightAgentCapabilities = async (
  agentUrl: string,
  required: string[],
  mcpTool = AGENT_TOOL_NAME,
): Promise<void> => {
  if (required.length === 0) return;
  const manifest = await fetchAgentCapabilities(agentUrl, mcpTool);

  const missing = required.filter(
    (name) => manifest.capabilities[name]?.available !== true,
  );
  if (missing.length === 0) return;

  const details = missing.map((name) => {
    const availableAt = manifest.capabilities[name]?.availableAt;
    return Array.isArray(availableAt) &&
      availableAt.length > 0 &&
      availableAt.every((route) => typeof route === 'string')
      ? `${name} (available on ${availableAt.join(', ')})`
      : `${name} (not advertised by this endpoint)`;
  });
  throw new Error(
    `Invalid parameters: required capabilities are unavailable on ${manifest.route}: ${details.join('; ')}.`,
  );
};

// HTTP-status failures arrive on `unexpected-response` (typed as
// UpgradeError), so a 1006 close here only means a transport failure or a
// server crash before any HTTP response.
const describeConnectCloseCode = (code: number, reason: string): string => {
  if (reason)
    return `code=${code}, reason=${diagnosticString(reason, Infinity)}`;
  if (code === 1006)
    return 'code=1006 (abnormal close before HTTP response — likely a network failure or server crash)';
  if (code === 1008) return 'code=1008 (policy violation)';
  if (code === 1011) return 'code=1011 (server error during upgrade)';
  return `code=${code}`;
};

// Decode the Node `Error.code` field that `ws` propagates from the underlying
// socket on transport failure (DNS, refused connection, TLS validation).
const describeConnectErrorCode = (err: unknown): string | undefined => {
  if (!err || typeof err !== 'object') return;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string') return;
  switch (code) {
    case 'ENOTFOUND':
      return 'DNS resolution failed (ENOTFOUND) — verify the apiUrl host';
    case 'ECONNREFUSED':
      return 'Connection refused (ECONNREFUSED) — server may be down or the port is blocked';
    case 'ETIMEDOUT':
      return 'Connection timed out (ETIMEDOUT) — network or firewall issue';
    case 'ECONNRESET':
      return 'Connection reset by peer (ECONNRESET)';
    case 'CERT_HAS_EXPIRED':
      return 'TLS certificate expired (CERT_HAS_EXPIRED)';
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
      return `TLS verification failed (${code})`;
    default:
      return `network error (${code})`;
  }
};

// Bound the body buffer so a misbehaving or malicious server can't OOM the
// MCP process by streaming gigabytes into an error response. 64 KiB is far
// more than any legitimate plain-text error or sanitized HTML page needs.
const MAX_UPGRADE_BODY_BYTES = 64 * 1024;

const TRUNCATION_MARKER = `\n…[response truncated at ${MAX_UPGRADE_BODY_BYTES} bytes]`;
const READ_TIMEOUT_MARKER = '\n…[response body read timed out]';

// Bound the body-read phase so a server that sends non-101 headers and then
// stalls the body stream can't hang connect() indefinitely. The connect-level
// 30s timeout has already been cleared by the time we get here.
const UPGRADE_BODY_READ_TIMEOUT_MS = 10_000;

const readUpgradeError = (
  res: IncomingMessage,
  profile: string | undefined,
): Promise<UpgradeError> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const readTimeout = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      // res.destroy() fires 'close' → finish() → resolve with whatever
      // bytes arrived before the deadline.
      res.destroy();
    }, UPGRADE_BODY_READ_TIMEOUT_MS);

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_UPGRADE_BODY_BYTES) {
        const overflow = total - MAX_UPGRADE_BODY_BYTES;
        chunks.push(chunk.subarray(0, chunk.length - overflow));
        truncated = true;
        // Resolve eagerly with the truncated payload — `res.destroy()` may
        // suppress the 'end' event, so don't wait for it.
        res.destroy();
        finish();
        return;
      }
      chunks.push(chunk);
    };

    const onError = (err: Error): void => {
      // Stream errors mid-body (TLS abort, decompression failure) would
      // otherwise vanish into an UpgradeError with a partial body. Log so
      // operators see the root cause; still settle with whatever was buffered.
      console.error(
        `[agent-client] upgrade-response stream error: ${err.message}`,
      );
      finish();
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(readTimeout);
      res.off('data', onData);
      res.off('end', finish);
      res.off('error', onError);
      res.off('close', finish);
      // Some upstream stacks prepend an extra CRLF between the header block
      // and the body — trim so renderers don't open with a blank line.
      let body = Buffer.concat(chunks).toString('utf8').trim();
      if (truncated) body += TRUNCATION_MARKER;
      else if (timedOut) body += READ_TIMEOUT_MARKER;
      const status = res.statusCode ?? 0;
      const statusMessage = res.statusMessage ?? '';
      if (status === 404 && profile) {
        resolve(new ProfileNotFoundError(profile, statusMessage, body));
        return;
      }
      resolve(new UpgradeError(status, statusMessage, body));
    };

    res.on('data', onData);
    res.on('end', finish);
    res.on('error', onError);
    // `res.destroy()` can fire 'close' without 'end' or 'error'; settle here too.
    res.on('close', finish);
  });

/** Result of POST /profile: a tracked, non-headless creation session. */
interface CreationSessionInfo {
  id: string;
  name: string;
  connect: string;
  stop: string;
}

// POST /profile launches a non-headless browser, which can take several seconds.
const CREATE_PROFILE_TIMEOUT_MS = 60_000;

/**
 * Open a profile-creation session via POST /profile. Returns the tracked
 * session id the agent WS then attaches to with `?sessionId`. Non-2xx responses
 * throw UpgradeError so the tool layer's retry/4xx classification applies
 * uniformly with the WS-upgrade path.
 */
const postCreateProfile = async (
  apiUrl: string,
  token: string,
  createProfile: CreateProfileParams,
  os?: string,
  mcpTool = AGENT_TOOL_NAME,
): Promise<CreationSessionInfo> => {
  const url = apiEndpoint(apiUrl, '/profile');
  url.searchParams.set('token', token);
  if (os) url.searchParams.set('emulationOs', os);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CREATE_PROFILE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-browserless-mcp-tool': mcpTool,
      },
      body: JSON.stringify(createProfile),
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(
      `POST /profile failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new UpgradeError(res.status, res.statusText, body);
  }
  const json: unknown = await res.json();
  if (
    typeof json !== 'object' ||
    json === null ||
    typeof (json as { id?: unknown }).id !== 'string' ||
    !(json as { id: string }).id
  ) {
    throw new UpgradeError(
      res.status,
      res.statusText,
      `POST /profile returned a malformed response (missing or invalid "id")`,
    );
  }
  return json as CreationSessionInfo;
};

/**
 * A worker route and session path inside a `connect` URL path, after the API's
 * own base path: `/e/<pin>/session/connect/<id>`. Enterprise names routes with
 * `e`, `o` or `w` (its `workerRoutedBase`).
 */
const WORKER_ROUTED_SESSION = /^(\/[eow]\/[^/]+)\/session\/connect\/[^/]+$/i;

const DEFAULT_PORTS: Record<string, string> = {
  'http:': '80',
  'ws:': '80',
  'https:': '443',
  'wss:': '443',
};

/** The explicit port, or the scheme's default, which `URL.port` leaves empty. */
const effectivePort = (url: URL): string | undefined =>
  url.port || DEFAULT_PORTS[url.protocol];

/**
 * The worker route a creation session's `connect` URL names, such as
 * `https://host/e/<pin>` behind the cloud load balancer. Only that worker
 * holds the session, so the agent attach must use the same route: without it
 * the balancer may pick another worker, which answers 404. Undefined, so the
 * attach keeps the API URL, unless `connect` is on the API's own hostname and
 * effective port, and its path is the API's base path plus one worker route
 * and the session path:
 * the attach URL carries the account token and must stay on that host, and
 * any other shape is not a route this client knows how to follow.
 */
export const creationAttachBase = (
  connect: unknown,
  apiUrl: string,
): string | undefined => {
  if (typeof connect !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(connect);
  } catch {
    return undefined;
  }
  const api = new URL(apiUrl);
  const port = effectivePort(api);
  if (
    url.hostname !== api.hostname ||
    port === undefined ||
    effectivePort(url) !== port
  )
    return undefined;
  const base = api.pathname.replace(/\/+$/, '');
  if (!url.pathname.startsWith(`${base}/`)) return undefined;
  const route = WORKER_ROUTED_SESSION.exec(url.pathname.slice(base.length));
  if (!route) return undefined;
  api.pathname = `${base}${route[1]}`;
  api.search = '';
  api.hash = '';
  return api.toString();
};

const connect = (
  apiUrl: string,
  token: string,
  proxy?: ProxyOptions,
  profile?: string,
  sessionId?: string,
  compliant = false,
  source?: string,
  integrationId?: string,
  allowedDomains?: string[],
  os?: string,
  humanlike?: boolean,
  record?: boolean,
  persona?: PersonaOptions,
  handle?: string,
  mcpTool = AGENT_TOOL_NAME,
): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const wsUrl = buildAgentWsUrl(
      apiUrl,
      token,
      proxy,
      profile,
      sessionId,
      compliant,
      integrationId,
      allowedDomains,
      os,
      humanlike,
      record,
      persona,
    );
    // Forward the origin and tool on the upgrade so the server can attribute
    // captured skills and profile analytics; the source reuses the header the
    // MCP already receives on its inbound.
    const headers: Record<string, string> = {
      'x-browserless-mcp-tool': mcpTool,
    };
    if (source) headers['x-browserless-mcp-source'] = source;
    if (handle) headers['x-browserless-agent-session'] = handle;
    const ws = new WebSocket(wsUrl, { headers });
    const requests = new Map<number, PendingResponse>();
    pendingResponses.set(ws, requests);
    let terminated = false;
    // Validate once per socket, including frames received between commands.
    ws.on('message', (data: WebSocket.RawData) => {
      if (terminated) return;
      const raw = data.toString('utf8');
      let response: AgentResponse;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          throw new Error('Invalid response envelope');
        }
        if (!('id' in parsed) && !('error' in parsed)) {
          console.error('[agent-client] ignored id-less WS frame');
          return;
        }
        // An uncorrelated protocol error can only identify a command when
        // exactly one is pending. Resolve it through the normal error path
        // so callers do not discard the browser and replay the command.
        if (
          (!('id' in parsed) || parsed.id === null) &&
          'error' in parsed &&
          typeof parsed.error === 'object' &&
          parsed.error !== null &&
          !Array.isArray(parsed.error) &&
          'message' in parsed.error &&
          typeof parsed.error.message === 'string'
        ) {
          if (requests.size === 1) {
            const [id, request] = requests.entries().next().value!;
            const error: NonNullable<AgentResponse['error']> = {
              message: parsed.error.message,
            };
            if ('code' in parsed.error && typeof parsed.error.code === 'string')
              error.code = parsed.error.code;
            if (
              'retryable' in parsed.error &&
              typeof parsed.error.retryable === 'boolean'
            )
              error.retryable = parsed.error.retryable;
            if (
              'suggestion' in parsed.error &&
              typeof parsed.error.suggestion === 'string'
            )
              error.suggestion = parsed.error.suggestion;
            request.resolve({ id, error });
          } else {
            console.error('[agent-client] uncorrelated WS error');
          }
          return;
        }
        if (
          !('id' in parsed) ||
          typeof parsed.id !== 'number' ||
          !Number.isFinite(parsed.id)
        ) {
          throw new Error('Invalid response envelope');
        }
        response = parsed as AgentResponse;
      } catch {
        console.error('[agent-client] malformed WS frame');
        for (const request of requests.values()) {
          request.reject(
            new Error(
              `Agent WebSocket closed while waiting for "${request.method}" response after a malformed response`,
            ),
          );
        }
        terminated = true;
        ws.terminate();
        return;
      }
      // Well-formed replies for unknown or expired IDs are harmless.
      requests.get(response.id)?.resolve(response);
    });
    ws.on('close', () => {
      for (const request of requests.values()) {
        request.reject(
          new Error(
            `Agent WebSocket closed while waiting for "${request.method}" response`,
          ),
        );
      }
    });
    let settled = false;

    const settle = (err: Error | null, value?: WebSocket): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (err) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(err);
      } else {
        resolve(value!);
      }
    };

    const timeout = setTimeout(() => {
      settle(new Error('Agent WebSocket connection timed out after 30s'));
    }, 30_000);

    ws.on('open', () => settle(null, ws));

    // Claim `settled` synchronously so the close/error events that race the
    // async body read can't overwrite the typed UpgradeError we're building.
    ws.on('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      readUpgradeError(res, profile).then((err) => {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        reject(err);
      });
    });

    ws.on('error', (err: Error) => {
      const decoded = describeConnectErrorCode(err);
      const detail = decoded ?? err.message ?? '';
      settle(
        new Error(
          `Agent WebSocket connection failed${detail ? `: ${detail}` : ''}`,
        ),
      );
    });

    // Close before settle means the transport dropped without ever producing
    // an HTTP response; auth/proxy/profile failures are handled by the
    // `unexpected-response` branch above.
    ws.on('close', (code: number, reason: Buffer) => {
      settle(
        new Error(
          `Agent WebSocket closed during connect: ${describeConnectCloseCode(code, reason?.toString('utf8') || '')}`,
        ),
      );
    });
  });

const sendMessage = (
  ws: WebSocket,
  msg: AgentMessage,
  timeoutMs: number = DEFAULT_TIMEOUT,
): Promise<AgentResponse> =>
  new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) {
      reject(
        new Error(
          `Agent WebSocket closed before sending "${msg.method}" command`,
        ),
      );
      return;
    }
    const requests = pendingResponses.get(ws);
    if (!requests) {
      reject(new Error('Agent WebSocket has no response dispatcher'));
      return;
    }
    const cleanup = () => {
      clearTimeout(timeout);
      requests.delete(msg.id);
    };

    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Agent command "${msg.method}" timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);

    requests.set(msg.id, {
      method: msg.method,
      resolve: (response) => {
        cleanup();
        resolve(response);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    });
    try {
      ws.send(JSON.stringify(msg));
    } catch (error) {
      cleanup();
      reject(error);
    }
  });

export const getOrCreateSession = async (
  mcpSessionId: string | undefined,
  apiUrl: string,
  token: string,
  proxy?: ProxyOptions,
  profile?: string,
  createProfile?: CreateProfileParams,
  attachSessionId?: string,
  compliant = false,
  source?: string,
  echoedSessionId?: string,
  integrationId?: string,
  allowedDomains?: string[],
  os?: string,
  humanlike?: boolean,
  record?: boolean,
  persona?: PersonaOptions,
  // `lost` names the browser this call's session replaced; each caller that
  // receives it must report the loss before running a command.
  onSession?: (reused: boolean, ageMs: number, lost?: LostBrowser) => void,
  userId?: string,
  mcpTool = AGENT_TOOL_NAME,
): Promise<ActiveSession> => {
  if (
    compliant &&
    (proxy !== undefined ||
      profile !== undefined ||
      createProfile !== undefined ||
      attachSessionId !== undefined ||
      integrationId !== undefined ||
      allowedDomains !== undefined ||
      os !== undefined ||
      humanlike !== undefined ||
      record !== undefined ||
      hasPersona(persona))
  ) {
    throw new PersonaConflictError(
      'These session options are not available in compliant mode.',
    );
  }
  // Attached browsers ignore the echo, including its validation.
  echoedSessionId = attachSessionId
    ? undefined
    : normalizeSessionHandle(echoedSessionId);
  allowedDomains = allowedDomains ? [...allowedDomains] : undefined;
  const requestedHandle = attachSessionId
    ? `attach:${attachSessionId}`
    : echoedSessionId;
  const paused =
    requestedHandle &&
    handoffHandles.get(handoffKey(requestedHandle, apiUrl, token, userId));
  if (paused) throw new HumanHandoffActiveError();
  sweepSessions();
  if (os && persona?.emulationOs && os !== persona.emulationOs) {
    throw new PersonaConflictError(
      '`os` and `emulationOs` must match when both are provided.',
    );
  }
  if (record && createProfile) {
    throw new PersonaConflictError(
      'Recording cannot be armed during profile creation. Create and save the profile first, then start a new browser session with `profile` and `record: true`.',
    );
  }
  if (record && attachSessionId) {
    throw new PersonaConflictError(
      'Recording cannot be armed on an attached browser. Start a new browser session with `record: true` instead.',
    );
  }
  const effectiveOs = persona?.emulationOs ?? os;
  const requestedPersona =
    !attachSessionId && effectiveOs
      ? {
          ...persona,
          emulationOs:
            persona?.emulationOs ??
            (effectiveOs as PersonaOptions['emulationOs']),
        }
      : persona;
  if (
    createProfile &&
    PERSONA_FIELDS.some(
      (field) => field !== 'emulationOs' && persona?.[field] !== undefined,
    )
  ) {
    throw new PersonaConflictError(
      'Additional persona options cannot be combined with profile creation. Use only os/emulationOs while creating a profile, then pass the other persona options on a later session.',
    );
  }
  // Reusing on a bare call guessed "same task" — but every concurrent task in a
  // conversation shares the MCP session id, so the guess collided them onto one page.
  const handle = attachSessionId
    ? `attach:${attachSessionId}`
    : (echoedSessionId ?? `s:${randomUUID()}`);
  const key = sessionCacheKey(handle, token, userId);
  noteMcpSession(mcpSessionId);
  const existing = sessions.get(key);
  const binding = retainedBindings.get(key);
  assertSessionPolicy(existing?.compliant ?? binding?.compliant, compliant);
  if (existing)
    assertSessionBinding(
      existing,
      integrationId,
      allowedDomains,
      attachSessionId,
      createProfile,
    );
  const retainedPersona = retainedPersonas.get(key);
  const hasRetainedProxy = retainedProxies.has(key);
  const retainedProxy = retainedProxies.get(key);

  if (
    hasRetainedProxy &&
    proxy !== undefined &&
    proxyFingerprint(retainedProxy ?? undefined) !== proxyFingerprint(proxy)
  ) {
    throw new PersonaConflictError(
      'Proxy options are fixed when a browser session opens. Close the session before changing them.',
    );
  }
  const effectiveProxy = hasRetainedProxy
    ? (retainedProxy ?? undefined)
    : proxy;
  if (hasRetainedProxy) {
    retainedProxies.delete(key);
    retainedProxies.set(key, retainedProxy ?? null);
  }

  if (binding && profile !== undefined && binding.profile !== profile) {
    throw new PersonaConflictError(
      'Profile is fixed when a browser session opens. Close the session before changing it.',
    );
  }
  const effectiveProfile = binding ? binding.profile : profile;
  if (binding) {
    retainedBindings.delete(key);
    retainedBindings.set(key, binding);
  }

  if (
    retainedPersona &&
    requestedPersona &&
    hasPersona(requestedPersona) &&
    hasPersonaConflict(retainedPersona, requestedPersona)
  ) {
    throw new PersonaConflictError();
  }
  const effectivePersona = retainedPersona ?? requestedPersona;
  if (retainedPersona) {
    // Refresh insertion order so the bounded map behaves as a small LRU.
    retainedPersonas.delete(key);
    retainedPersonas.set(key, retainedPersona);
  }

  if (attachSessionId && (hasPersona(persona) || effectiveOs !== undefined)) {
    throw new PersonaConflictError(
      'Persona options cannot redefine an attached browser. Set the persona when the browser session is created.',
    );
  }

  if (
    existing &&
    proxy !== undefined &&
    proxyFingerprint(existing.proxy) !== proxyFingerprint(proxy)
  ) {
    throw new PersonaConflictError(
      'Proxy options are fixed when a browser session opens. Close the session before changing them.',
    );
  }

  if (
    existing &&
    profile !== undefined &&
    (existing.profile ?? undefined) !== profile
  ) {
    throw new PersonaConflictError(
      'Profile is fixed when a browser session opens. Close the session before changing it.',
    );
  }

  if (existing && record !== undefined && Boolean(existing.record) !== record) {
    throw new PersonaConflictError(
      'Recording mode is fixed when a browser session opens. Close the session before changing it.',
    );
  }

  if (
    existing &&
    requestedPersona &&
    hasPersona(requestedPersona) &&
    hasPersonaConflict(existing.persona, requestedPersona)
  ) {
    throw new PersonaConflictError();
  }

  if (
    existing &&
    existing.ws.readyState === WebSocket.OPEN &&
    existing.source === source
  ) {
    existing.lastUsedAt = Date.now();
    onSession?.(true, Math.max(0, Date.now() - createdAt.get(existing)!));
    return existing;
  }

  // Another caller is already creating a session for this key — share it.
  const inFlight = pending.get(key);
  if (inFlight) {
    const loss = pendingLoss.get(key);
    const session = await inFlight.catch((err: unknown) => {
      // Report rather than retry: a retry could replace another caller's launch.
      if (loss?.browser) throw new SessionLostError(loss.browser.lastUrl);
      throw err;
    });
    assertSessionPolicy(session.compliant, compliant);
    assertSessionBinding(
      session,
      integrationId,
      allowedDomains,
      attachSessionId,
      createProfile,
    );
    if (
      proxy !== undefined &&
      proxyFingerprint(session.proxy) !== proxyFingerprint(proxy)
    ) {
      throw new PersonaConflictError(
        'Proxy options are fixed when a browser session opens. Close the session before changing them.',
      );
    }
    if (
      requestedPersona &&
      hasPersona(requestedPersona) &&
      hasPersonaConflict(session.persona, requestedPersona)
    ) {
      throw new PersonaConflictError();
    }
    if (record !== undefined && Boolean(session.record) !== record) {
      throw new PersonaConflictError(
        'Recording mode is fixed when a browser session opens. Close the session before changing it.',
      );
    }
    if (profile !== undefined && (session.profile ?? undefined) !== profile) {
      throw new PersonaConflictError(
        'Profile is fixed when a browser session opens. Close the session before changing it.',
      );
    }
    onSession?.(
      true,
      Math.max(0, Date.now() - createdAt.get(session)!),
      loss?.browser,
    );
    return session;
  }

  // Clean up stale session if any
  if (existing) {
    if (existing.ws.readyState !== WebSocket.OPEN) markLost(key, existing);
    try {
      existing.ws.close();
    } catch {
      /* ignore */
    }
    sessions.delete(key);
  }

  // A server-minted handle this process never opened belonged to an earlier
  // process or another server, so its browser is gone as well.
  const loss: { browser?: LostBrowser } = {
    browser:
      echoedSessionId?.startsWith('s:') && !knownKeys.has(key) ? {} : undefined,
  };
  remember(knownKeys, key, true);
  const lost = lostSessions.get(key);
  const reattachable = lost?.reattachable;
  // Checked before forgetting the record, so a refused call cannot turn the
  // next matching call into a silent replacement.
  if (reattachable)
    assertSessionBinding(
      reattachable,
      integrationId,
      allowedDomains,
      attachSessionId,
      createProfile,
    );
  lostSessions.delete(key);
  const closeGeneration = closeGenerations.get(key);

  // Registered in `pending` with any re-attach, so concurrent callers share one attempt.
  const creation = (async (): Promise<ActiveSession> => {
    if (reattachable) {
      try {
        sessions.set(key, reattachable);
        // Keep the idle sweep off it while the re-attach is pending.
        reattachable.lastUsedAt = Date.now();
        await reattach(reattachable);
        // The browser survived, whatever an evicted known-handle entry implied.
        loss.browser = undefined;
        return reattachable;
      } catch {
        if (sessions.get(key) === reattachable) sessions.delete(key);
        // The caller's own browser id is the one that just failed.
        if (attachSessionId) throw new SessionLostError(lost?.lastUrl, true);
      }
    }
    if (lost) loss.browser = { lastUrl: lost.lastUrl };
    // Three modes for the session to attach to:
    //  - attachSessionId: a session the caller already created (autologin
    //    runner did POST /profile itself) — attach by id, no POST here.
    //  - createProfile: open a tracked session via POST /profile, then attach.
    //  - neither: launch a fresh agent browser.
    let creationSessionId: string | undefined;
    let attachApiUrl = apiUrl;
    if (attachSessionId) {
      creationSessionId = attachSessionId;
    } else if (createProfile) {
      const created = await postCreateProfile(
        apiUrl,
        token,
        createProfile,
        effectivePersona?.emulationOs,
        mcpTool,
      );
      creationSessionId = created.id;
      attachApiUrl = creationAttachBase(created.connect, apiUrl) ?? apiUrl;
    }
    const ws = await connect(
      attachApiUrl,
      token,
      effectiveProxy,
      effectiveProfile,
      creationSessionId,
      compliant,
      source,
      integrationId,
      allowedDomains,
      createProfile ? undefined : effectiveOs,
      humanlike,
      record,
      createProfile ? undefined : effectivePersona,
      handle,
      mcpTool,
    );
    const session: ActiveSession = {
      ws,
      msgId: 0,
      apiUrl,
      token,
      proxy: effectiveProxy,
      profile: effectiveProfile,
      createProfile,
      creationSessionId,
      attachApiUrl,
      source,
      mcpTool,
      compliant,
      handle,
      integrationId,
      allowedDomains,
      os: effectiveOs,
      userId,
      humanlike,
      persona: effectivePersona,
      record,
      skillState: createSkillState(),
      repeatState: createRepeatState(),
      secretVisible: false,
      signedIn: !!(
        effectiveProfile ||
        createProfile ||
        handle.startsWith('attach:') ||
        integrationId ||
        source === 'autologin'
      ),
      lastUsedAt: Date.now(),
    };
    createdAt.set(session, Date.now());

    if (hasPersona(effectivePersona)) {
      retainedPersonas.delete(key);
      retainedPersonas.set(key, effectivePersona!);
      while (retainedPersonas.size > MAX_RETAINED_CONFIGS) {
        const oldest = retainedPersonas.keys().next().value;
        if (oldest === undefined) break;
        retainedPersonas.delete(oldest);
      }
    }
    retainedProxies.delete(key);
    retainedProxies.set(key, effectiveProxy ?? null);
    while (retainedProxies.size > MAX_RETAINED_CONFIGS) {
      const oldest = retainedProxies.keys().next().value;
      if (oldest === undefined) break;
      retainedProxies.delete(oldest);
    }
    retainedBindings.delete(key);
    retainedBindings.set(key, { profile: effectiveProfile, compliant });
    while (retainedBindings.size > MAX_RETAINED_CONFIGS) {
      const oldest = retainedBindings.keys().next().value;
      if (oldest === undefined) break;
      retainedBindings.delete(oldest);
    }

    // Auto-cleanup on close
    ws.on('close', (code: number, reason: Buffer) => {
      if (code !== 1000) {
        console.error(
          `[agent-client] WebSocket closed unexpectedly: code=${code} reason=${reason?.length ? diagnosticString(reason.toString('utf8')) : 'none'}`,
        );
      }
      forgetClosedSocket(ws);
    });

    sessions.set(key, session);
    return session;
  })();

  pending.set(key, creation);
  pendingLoss.set(key, loss);
  try {
    const session = await creation;
    // A re-attached browser was opened by an earlier call.
    onSession?.(session === reattachable, 0, loss.browser);
    return session;
  } catch (err) {
    // Keep the whole record, so a later call can still re-attach under the
    // same binding, or is still told of the loss.
    const record =
      lost ?? (loss.browser ? { lastUrl: loss.browser.lastUrl } : undefined);
    if (record && closeGenerations.get(key) === closeGeneration)
      remember(lostSessions, key, record);
    throw err;
  } finally {
    // Clear the placeholder whether connect succeeded or threw, so a failed
    // attempt doesn't block future retries.
    if (pending.get(key) === creation) {
      pending.delete(key);
      pendingLoss.delete(key);
    }
  }
};

// Re-attach to the same creation browser by id, sharing one attempt per session.
const reattach = async (session: ActiveSession): Promise<void> => {
  const ws = await (session.reconnecting ??= connect(
    session.attachApiUrl ?? session.apiUrl,
    session.token,
    session.proxy,
    session.profile,
    session.creationSessionId,
    session.compliant,
    session.source,
    session.integrationId,
    session.allowedDomains,
    undefined,
    session.humanlike,
    session.record,
    undefined,
    session.handle,
    session.mcpTool,
  ).finally(() => {
    session.reconnecting = undefined;
  }));
  if (session.ws === ws) return;
  const previous = session.ws;
  session.ws = ws;
  try {
    previous.close();
  } catch {
    /* already closed */
  }
  session.msgId = 0;
  session.mediaPageUrl = undefined;
  createdAt.set(session, Date.now());
  ws.on('close', () => forgetClosedSocket(ws));
  // A re-attach from send() must put the browser back where later calls find it.
  for (const [key, lost] of lostSessions)
    if (lost.reattachable === session) {
      lostSessions.delete(key);
      sessions.set(key, session);
    }
};

export const send = async (
  session: ActiveSession,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs?: number,
  onSession?: (reused: boolean, ageMs: number) => void,
): Promise<AgentResponse> => {
  if (humanHandoffs.has(session)) throw new HumanHandoffActiveError();
  // Mark the command in flight for the whole operation — including any reconnect
  // wait — so a sweep tick cannot evict the session mid-send (which would drop
  // the new socket's cleanup listener). Refresh the idle clock on completion.
  beginCommand(session);
  try {
    if (session.ws.readyState !== WebSocket.OPEN) {
      // Only a creation session's browser outlives its socket; reconnecting
      // anything else would launch a blank browser and run the command there.
      if (!session.creationSessionId)
        throw new SessionLostError(session.pageUrl ?? session.lastUrl);
      await reattach(session);
      onSession?.(false, 0);
    }

    session.msgId++;
    session.lastUsedAt = Date.now();
    const upstreamStart = Date.now();
    try {
      const response = await sendMessage(
        session.ws,
        { id: session.msgId, method, params },
        timeoutMs,
      );
      // JSON-RPC errors resolve as an {error} payload (no throw), so tag success
      // from the payload, not just thrown network/timeout failures.
      recordUpstreamCall(method, !response.error, Date.now() - upstreamStart);
      session.lastUsedAt = Date.now();
      return response;
    } catch (err) {
      recordUpstreamCall(method, false, Date.now() - upstreamStart);
      throw err;
    }
  } finally {
    endCommand(session);
  }
};

export class SessionCloseConflictError extends Error {}

export const closeSession = (
  mcpSessionId: string | undefined,
  token: string,
  _proxy?: ProxyOptions,
  _profile?: string,
  createProfile?: CreateProfileParams,
  attachSessionId?: string,
  echoedSessionId?: string,
  integrationId?: string,
  allowedDomains?: string[],
  onSession?: (reused: boolean, ageMs: number) => void,
  userId?: string,
): void | Promise<void> => {
  const handle = attachSessionId
    ? `attach:${attachSessionId}`
    : sessionHandle(
        mcpSessionId,
        token,
        normalizeSessionHandle(echoedSessionId),
      );
  const key = sessionCacheKey(handle, token, userId);
  const session =
    sessions.get(key) ??
    [...handoffHandles.values()].find((entry) => entry.key === key)?.session;
  if (session)
    assertSessionBinding(
      session,
      integrationId,
      allowedDomains,
      attachSessionId,
      createProfile,
    );
  return closeSessionByKey(key, onSession);
};

/** Close the exact cached browser, including its retained configuration. */
const closeSessionByKey = (
  key: string,
  onSession?: (reused: boolean, ageMs: number) => void,
): void | Promise<void> => {
  const handoff = [...handoffHandles.values()].find(
    (entry) => entry.key === key,
  );
  const session = sessions.get(key) ?? handoff?.session;
  if (session) {
    onSession?.(true, Math.max(0, Date.now() - createdAt.get(session)!));
    if (stripeLinkOperations.has(session)) {
      throw new SessionCloseConflictError(
        'A Stripe Link checkout operation is in progress in this browser. Wait for it to finish before closing the browser.',
      );
    }
    clearExpiredStripeLinkContinuation(session);
    if (session.stripeLinkContinuation) {
      const action = session.stripeLinkContinuation.allowedNextAction;
      throw new SessionCloseConflictError(
        action === 'resume'
          ? 'A Stripe Link checkout is pending in this browser. Resume or cancel it before closing the browser.'
          : 'A Stripe Link checkout is awaiting its outcome report. Submit the order and report it before closing the browser.',
      );
    }
    if (
      handoff?.reserved ||
      (humanHandoffs.has(session) && hasInFlightCommand(session))
    ) {
      throw new SessionCloseConflictError(
        'A human handoff is being prepared. Retry closing when it finishes.',
      );
    }
  }
  const finish = () => {
    if (session) {
      releaseHumanHandoff(session);
      try {
        session.ws.close();
      } catch {
        /* ignore */
      }
      // Record only cached sessions; a disconnected handoff has already left it.
      const bornAt = createdAt.get(session);
      if (sessions.get(key) === session && bornAt !== undefined)
        recordSessionLifetime('agent', Date.now() - bornAt);
      sessions.delete(key);
    }
    retainedPersonas.delete(key);
    retainedProxies.delete(key);
    retainedBindings.delete(key);
    lostSessions.delete(key);
    remember(closeGenerations, key, (closeGenerations.get(key) ?? 0) + 1);
  };
  if (handoff?.close) {
    return (handoff.closing ??= handoff
      .close()
      .then(finish)
      .catch((error) => {
        handoff.closing = undefined;
        throw error;
      }));
  }
  finish();
};

/** Close the browser owning this token/user-scoped handle. */
export const closeSessionByHandle = (
  handle: string,
  token: string,
  userId?: string,
): boolean | Promise<boolean> => {
  handle = normalizeSessionHandle(handle) ?? '';
  const candidates = new Map(sessions);
  for (const entry of handoffHandles.values())
    if (!candidates.has(entry.key)) candidates.set(entry.key, entry.session);
  const matches = [...candidates].filter(
    ([, session]) =>
      session.handle === handle &&
      session.token === token &&
      session.userId === userId,
  );
  if (matches.length > 1) {
    throw new SessionCloseConflictError(
      'Multiple browser sessions match this handle. Close the session with its original scope using browserless_agent.',
    );
  }
  if (!matches.length) return false;
  const closed = closeSessionByKey(matches[0][0]);
  return closed instanceof Promise ? closed.then(() => true) : true;
};

/**
 * Force-destroy a session after a browser crash or unrecoverable state, so
 * the next call reconnects fresh. Unlike `closeSession`, it also drops any
 * in-flight connect for the key so a concurrent caller can't reuse a dead WS.
 */
export const destroySession = (
  mcpSessionId: string | undefined,
  token: string,
  _proxy?: ProxyOptions,
  _profile?: string,
  createProfile?: CreateProfileParams,
  attachSessionId?: string,
  echoedSessionId?: string,
  integrationId?: string,
  allowedDomains?: string[],
  userId?: string,
  expectedSession?: ActiveSession,
  // This call is reporting the loss itself, so the next one must not again.
  lossReported = false,
): void => {
  // A first call without a sessionId keyed its browser under a generated handle.
  const handle =
    expectedSession?.handle ??
    (attachSessionId
      ? `attach:${attachSessionId}`
      : sessionHandle(
          mcpSessionId,
          token,
          normalizeSessionHandle(echoedSessionId),
        ));
  const key = sessionCacheKey(handle, token, userId);
  const session = sessions.get(key);
  if (
    lossReported &&
    expectedSession &&
    lostSessions.get(key)?.owner?.deref() === expectedSession
  )
    lostSessions.delete(key);
  // A failed command may belong to a browser evicted before its reply arrived.
  if (expectedSession && session !== expectedSession) return;
  if (session)
    assertSessionBinding(
      session,
      integrationId,
      allowedDomains,
      attachSessionId,
      createProfile,
    );
  if (session) {
    try {
      session.ws.close();
    } catch {
      /* ignore */
    }
    sessions.delete(key);
    if (!lossReported) markLost(key, session);
  }
  pending.delete(key);
};
