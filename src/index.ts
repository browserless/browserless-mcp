import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isIPv4 } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FastMCP, OAuthProvider } from 'fastmcp';
import type { OAuthProxy } from 'fastmcp/auth';
import { getConfig, classifyComplianceInput } from './config.js';
import type { BrowserlessSession } from './@types/types.js';
import { registerSurface } from './tools/register.js';
import { announceToolListOnConnect, isCompliant } from './tools/compliance.js';
import { serverInstructions } from './skills/system-prompt.js';
import { registerUploadRoute } from './resources/upload-route.js';
import { registerDownloadRoute } from './resources/download-route.js';
import {
  registerFileLinkRoute,
  registerMediaPreviewRoute,
} from './resources/media-preview.js';
import { registerCloseRoute } from './resources/close-route.js';
import { clearSession, closeDownloads } from './lib/download-store.js';
import { ownerTag, patchApplied, tagId } from './lib/owner.js';
import { startMemberRegistry } from './lib/member-registry.js';
import { dropMcpSession, startSweepTimer } from './lib/agent-client.js';
import {
  touchSession,
  forgetSession,
  startSessionReaper,
} from './lib/session-reaper.js';
import { createAnalyticsHelper } from './lib/connector-analytics.js';
import { isHostedTelemetryEnabled } from './lib/otlp-log.js';
import { resolveBrowserlessRequestAuth } from './lib/http-auth.js';
import { fullHash } from './lib/account-resolver.js';
import {
  admitSessionRequest,
  authOutcome,
  findLiveSession,
  requestSessionId,
  type SessionRefusal,
  type SessionLike,
} from './lib/session-binding.js';
import { recordSessionOpen, whenSessionReady } from './lib/session-open.js';
import { BoundedEventStore } from './lib/bounded-event-store.js';
import {
  observeSessionRequest,
  noteMissingStoreContext,
} from './lib/session-request-log.js';
import { RedisTokenStorage } from './lib/redis-token-storage.js';
import { BrowserlessOAuthProxy } from './lib/oauth-redirect-uri.js';
import { createRegisterRateLimiter } from './lib/oauth-register-rate-limit.js';
import { Redis } from 'ioredis';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  instrumentFastMcpTools,
  initializeAmplitudeAnalytics,
  shutdownAmplitudeAnalytics,
} from './lib/amplitude-analytics.js';
import {
  recordRedisError,
  recordMcpRequest,
  mcpInFlightAdd,
} from './lib/metrics-recorders.js';

const pkg = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'),
    'utf-8',
  ),
) as { version: `${number}.${number}.${number}` };

const config = getConfig();

const analytics = createAnalyticsHelper(config);
const amplitudeAnalytics = initializeAmplitudeAnalytics(
  config.amplitudeApiKey,
  pkg.version,
);

// Passthrough OAuth provider: disables FastMCP's token-swap mode so the MCP client
// receives the raw Supabase JWT directly.
const redisClient = config.redisUrl ? new Redis(config.redisUrl) : undefined;
if (redisClient) {
  redisClient.on('error', (err: Error) => {
    recordRedisError();
    console.error('[browserless-mcp] Redis error:', err);
  });
  // Redis is only configured for the hosted httpStream deployment (REDIS_URL is
  // not set in stdio mode), so writing the "connected" line to stdout doesn't
  // interfere with MCP-over-stdio protocol framing.
  redisClient.on('ready', () =>
    console.log('[browserless-mcp] Redis connected for OAuth state storage'),
  );
}

class PassthroughOAuthProvider extends OAuthProvider {
  protected createProxy(): OAuthProxy {
    const proxyConfig = {
      allowedRedirectUriPatterns: config.oauthAllowedRedirectUriPatterns,
      baseUrl: this.config.baseUrl,
      consentRequired: false,
      enableTokenSwap: false,
      scopes: this.config.scopes ?? [],
      upstreamAuthorizationEndpoint: this.genericConfig.authorizationEndpoint,
      upstreamClientId: this.config.clientId,
      upstreamClientSecret: this.config.clientSecret,
      upstreamTokenEndpoint: this.genericConfig.tokenEndpoint,
      upstreamTokenEndpointAuthMethod:
        this.genericConfig.tokenEndpointAuthMethod ?? 'client_secret_basic',
    };
    if (redisClient) {
      return new BrowserlessOAuthProxy({
        ...proxyConfig,
        encryptionKey: false,
        tokenStorage: new RedisTokenStorage(redisClient),
      });
    }
    return new BrowserlessOAuthProxy(proxyConfig);
  }
}

const oauthProvider =
  config.oauthEnabled && config.transport === 'httpStream'
    ? new PassthroughOAuthProvider({
        baseUrl: config.mcpBaseUrl,
        clientId: config.supabaseOAuthClientId,
        clientSecret: config.supabaseOAuthClientSecret,
        authorizationEndpoint: `${config.supabaseUrl}/auth/v1/oauth/authorize`,
        tokenEndpoint: `${config.supabaseUrl}/auth/v1/oauth/token`,
        scopes: ['email'],
        consentRequired: false,
      })
    : undefined;

if (oauthProvider) {
  const { effectivePatterns, invalidEntries } =
    config.oauthRedirectPatternDiagnostics;
  if (invalidEntries.length) {
    console.warn(
      `[browserless-mcp] OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS: ignoring invalid entries: ${invalidEntries.join(', ')} (positions among non-empty entries)`,
    );
  }
  console.error(
    `[browserless-mcp] OAuth redirect allowlist: ${JSON.stringify(effectivePatterns)}`,
  );
}

const surface = config.complianceMode ? 'connector' : 'full';
const ownerPatchVerified = ownerTag ? patchApplied() : false;
if (ownerTag && !ownerPatchVerified)
  console.error(
    '[owner] mcp-proxy session id patch missing; member registry disabled',
  );
const privateIp = process.env.MCP_PRIVATE_IP;
const registerMember =
  ownerTag &&
  ownerPatchVerified &&
  redisClient &&
  privateIp &&
  isIPv4(privateIp) &&
  /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(privateIp)
    ? ({ redis: redisClient, tag: ownerTag, surface, ip: privateIp } as const)
    : undefined;
let registry: ReturnType<typeof startMemberRegistry> | undefined;
const pinIdentities = new WeakMap<IncomingMessage, string>();
// Re-check the actual dependency files rather than trust a stale installation
// marker after a dependency change. Verification never writes them.
const retainedReplayVerified =
  config.transport !== 'httpStream' ||
  spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL('../../scripts/patch-fastmcp.mjs', import.meta.url),
      ),
      '--check-replay',
    ],
    { stdio: 'ignore', timeout: 5000 },
  ).status === 0;
if (!retainedReplayVerified)
  console.warn(
    '[browserless-mcp] Retained replay disabled: transport patch is not verified. Last-Event-ID requests return 400; re-send the request instead.',
  );
// Keep an explicit store: mcp-proxy substitutes a retaining store if omitted.
const eventStore = new BoundedEventStore(
  retainedReplayVerified ? 10_000 : 0,
  undefined,
  undefined,
  () => noteMissingStoreContext(surface),
);

// Hybrid authenticate, in order: (1) Authorization header with a plain API
// key or (2) ?token= query param → direct token session; (3) Authorization
// header with a Supabase JWT → resolve the Browserless API key via PostgREST.
const hybridAuthenticate =
  config.transport === 'httpStream'
    ? async (request: Parameters<typeof resolveBrowserlessRequestAuth>[0]) => {
        // Any authenticated inbound request proves the client is alive, so
        // refresh the idle clock here — not only on tool calls. This keeps the
        // reaper from closing a session that is merely between calls or only
        // listing tools. `initialize` carries no session id yet; the reaper's
        // first discovery stamps sessions that never send another request.
        const sid = requestSessionId(request);
        const method =
          request.method === 'POST' ||
          request.method === 'GET' ||
          request.method === 'DELETE'
            ? request.method
            : 'other';

        // Per-request MCP metrics on authenticate() — the one hook that sees
        // /mcp (memoized once per POST, GET, DELETE). Spans auth only; record once it settles.
        mcpInFlightAdd(1);
        const authStartedAt = performance.now();
        let refusal: SessionRefusal | undefined;
        let owner: BrowserlessSession | undefined;
        let session: BrowserlessSession | undefined;
        try {
          // Refuse before SDK dispatch: an unpatched replay implementation can
          // turn an empty store result into an indefinitely open 200 stream.
          if (
            !retainedReplayVerified &&
            method === 'GET' &&
            request.headers['last-event-id'] !== undefined
          )
            throw new Response(
              '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Retained replay unavailable; re-send the request"},"id":null}',
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          let pinIdentity: string | undefined;
          session = (await resolveBrowserlessRequestAuth(
            request,
            config,
            ownerPatchVerified &&
              !sid &&
              method === 'POST' &&
              request.headers['x-mcp-pin-requested'] === '1'
              ? (identity) => {
                  pinIdentity = fullHash(identity);
                }
              : undefined,
          )) as BrowserlessSession;
          admitSessionRequest(sid, session, server.sessions, (r, o) => {
            refusal = r;
            owner = o;
          });
          if (pinIdentity) pinIdentities.set(request, pinIdentity);
          recordMcpRequest(
            'authenticated',
            performance.now() - authStartedAt,
            method,
            observeSessionRequest({
              request,
              sessionId: sid,
              method,
              surface,
              failed: false,
              auth: session,
              store: eventStore,
              sessions: () => server.sessions,
            }),
          );
          return session;
        } catch (err) {
          recordMcpRequest(
            authOutcome(err),
            performance.now() - authStartedAt,
            method,
            observeSessionRequest({
              request,
              sessionId: sid,
              method,
              surface,
              failed: true,
              auth: session,
              refusal,
              owner,
              store: eventStore,
              sessions: () => server.sessions,
            }),
          );
          throw err;
        } finally {
          mcpInFlightAdd(-1);
        }
      }
    : undefined;

// The patched FastMCP reads this flag when constructing session capabilities.
(
  globalThis as { __browserlessMcpStaticTools?: boolean }
).__browserlessMcpStaticTools = isCompliant(config);

if (ownerPatchVerified) {
  const hooks = globalThis as {
    __browserlessMcpSessionId?: () => string;
    __browserlessMcpPinIdentity?: (
      request: IncomingMessage,
    ) => string | undefined;
  };
  hooks.__browserlessMcpSessionId = () => tagId(randomUUID());
  hooks.__browserlessMcpPinIdentity = (request) => pinIdentities.get(request);
}

const server = new FastMCP<BrowserlessSession>({
  name: 'browserless-mcp',
  version: pkg.version,
  ...(serverInstructions(config.complianceMode)
    ? { instructions: serverInstructions(config.complianceMode) }
    : {}),
  ...(oauthProvider ? { auth: oauthProvider } : {}),
  authenticate: hybridAuthenticate,
});

instrumentFastMcpTools(server, amplitudeAnalytics);
registerSurface(server, config, analytics);

// Export traces, metrics and logs to an OTLP collector. Gated like the rest of the fleet:
// the OTEL_ENABLED master toggle must be "true" (the flag enterprise/workers use)
// AND OTEL_EXPORTER_OTLP_ENDPOINT must point at a collector — and only on the
// httpStream transport, since stdio keeps stdout a clean JSON-RPC channel
// (nothing is started there). Best-effort: a telemetry failure must never block
// or crash the server.
let telemetryShutdown: (() => Promise<void>) | undefined;
const otelEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
if (isHostedTelemetryEnabled(config.transport) && otelEndpoint) {
  try {
    const { initTelemetry } = await import('./lib/metrics.js');
    telemetryShutdown = initTelemetry({
      endpoint: otelEndpoint,
      serviceName: process.env.OTEL_SERVICE_NAME ?? 'browserless-mcp',
      serviceVersion: pkg.version,
      surface,
      ownerOf: (id) =>
        findLiveSession(id, server.sessions)?.auth as
          BrowserlessSession | undefined,
      getLiveSessionCount: () => server.sessions.length,
    });
  } catch (err) {
    console.error(
      '[browserless-mcp] telemetry init failed:',
      err instanceof Error ? (err.stack ?? err.message) : err,
    );
  }
}
// Log the active surface (both transports) so it's visible in the boot logs.
// Fail-closed value lands on compliant; distinguish "unset" (dropped/wrong-scoped
// on a directory deploy) from opt-out, and warn on an unrecognized value (typo).
const complianceInput = classifyComplianceInput(
  process.env.MCP_COMPLIANCE_MODE,
);
if (complianceInput === 'unrecognized') {
  console.warn(
    `[browserless-mcp] WARNING: MCP_COMPLIANCE_MODE="${process.env.MCP_COMPLIANCE_MODE}" ` +
      'is not a recognized value; defaulting to the compliant (reduced) surface. ' +
      'Set "true" for compliant or "false" for the full surface.',
  );
}
const complianceSurface = config.complianceMode
  ? 'compliant (reduced)'
  : complianceInput === 'unset'
    ? 'full (MCP_COMPLIANCE_MODE unset — set it to "true" for the compliant surface)'
    : 'full (explicit opt-out)';
console.error(`[browserless-mcp] Tool surface: ${complianceSurface}`);

let warnedAboutServerIdentity = false;
server.on('connect', (event) => {
  const id = event.session.sessionId ?? 'stdio';
  // Stamp activity so the idle reaper gives a fresh session a full TTL.
  touchSession(event.session.sessionId);
  console.error(`[browserless-mcp] Client connected: ${id}`);
  if (
    amplitudeAnalytics &&
    !warnedAboutServerIdentity &&
    !(event.session.server instanceof Server)
  ) {
    warnedAboutServerIdentity = true;
    console.warn(
      '[browserless-mcp] WARNING: FastMCP session server is not an MCP SDK Server; Amplitude instrumentation may be disabled.',
    );
  }
  // Only the full surface asks clients to refresh the tool list on connect.
  announceToolListOnConnect(event.session, config);
  if (config.transport === 'httpStream' && !config.complianceMode) {
    const session = event.session;
    whenSessionReady(session, () => {
      const auth = (session as unknown as SessionLike).auth as
        BrowserlessSession | undefined;
      if (auth)
        recordSessionOpen(auth, session.server.getClientVersion(), analytics);
    });
  }
});

const stdio = config.transport === 'stdio';
let shuttingDown = false;
const shutdown = (exitCode: number): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  void (async () => {
    try {
      if (stdio) await closeDownloads();
      if (registry) {
        registry.stop();
        await Promise.race([
          registry.setDraining(),
          delay(1000, undefined, { ref: false }),
        ]);
      }
      if (amplitudeAnalytics)
        await shutdownAmplitudeAnalytics(amplitudeAnalytics);
      // Flush the final metric + log batch before exit.
      if (telemetryShutdown) await telemetryShutdown();
    } finally {
      process.exit(exitCode);
    }
  })();
};
if (stdio || amplitudeAnalytics || telemetryShutdown || registerMember) {
  const listen = stdio ? process.on.bind(process) : process.once.bind(process);
  listen('SIGTERM', () => shutdown(143));
  listen('SIGINT', () => shutdown(130));
}
if (stdio) {
  process.stdin.once('end', () => shutdown(0));
  process.stdin.once('close', () => shutdown(0));
}

server.on('disconnect', (event) => {
  const id = event.session.sessionId ?? 'stdio';
  // Remote clients replace MCP transports between turns and after a 401.
  // Do not close agent browsers here: their handles survive transport churn.
  // Drop any files staged/captured for this session (TTL is the backstop).
  clearSession(event.session.sessionId);
  dropMcpSession(event.session.sessionId);
  forgetSession(event.session.sessionId);
  // Release this torn-down MCP session's keepalive ping. fastmcp removes the
  // session from its registry on disconnect but never calls close(), so the 5s
  // ping setInterval — and the session graph it pins — would otherwise live
  // until the process exits. The transport is already gone, so this
  // only frees the timer and the MCP server; the agent browser handle is keyed
  // separately in agent-client and is untouched.
  void Promise.resolve(event.session.close()).catch(() => {});
  console.error(`[browserless-mcp] Client disconnected: ${id}`);
  if (stdio) shutdown(0);
});

startSweepTimer();
// Backstop for abandoned httpStream transports that never fire `disconnect`:
// close MCP sessions idle past the TTL so their ping intervals cannot pile up.
startSessionReaper(() => server.sessions);

if (config.transport === 'httpStream') {
  const started = server.start({
    transportType: 'httpStream',
    httpStream: {
      port: config.port,
      host: '0.0.0.0',
      eventStore,
      stateless: false,
    },
  });
  // Out-of-band file staging for uploads (the LLM curls a file here and gets a
  // handle, instead of base64-ing it through the conversation). httpStream only.
  registerUploadRoute(server, config);
  const imageDigest = process.env.MCP_IMAGE_DIGEST;
  if (imageDigest && /^sha256:[0-9a-f]{64}$/.test(imageDigest)) {
    server.getApp().get('/mcp/deployment-health', (c) =>
      c.json({ digest: imageDigest, surface }, 200, {
        'Cache-Control': 'no-store',
      }),
    );
  }
  if (oauthProvider) {
    const limiter = createRegisterRateLimiter({
      redis: redisClient,
      limitPerHour: config.oauthRegisterRateLimitPerHour,
    });
    server.getApp().use('/oauth/register', async (c, next) => {
      if (c.req.method !== 'POST') return await next();
      // Deploy behind a trusted proxy that overwrites X-Real-IP.
      const incoming = (c.env as { incoming?: IncomingMessage } | undefined)
        ?.incoming;
      const ip =
        c.req.header('x-real-ip')?.trim() ||
        incoming?.socket?.remoteAddress ||
        'unknown';
      const { allowed, retryAfterSeconds } = await limiter.hit(ip);
      if (!allowed) {
        console.warn('[browserless-mcp] DCR rate limit hit', { ip });
        return c.json(
          {
            error: 'too_many_requests',
            error_description:
              'Too many client registrations from this address',
          },
          429,
          {
            'Retry-After': String(retryAfterSeconds),
            'Cache-Control': 'no-store',
          },
        );
      }
      // Leave the body unread for FastMCP's OAuth route.
      await next();
    });
  }
  // Single-use, out-of-band fetch for captured downloads (the LLM GETs the file
  // instead of pulling bytes through the conversation). httpStream only.
  registerDownloadRoute(server, config);
  registerFileLinkRoute(server);
  if (!isCompliant(config)) registerMediaPreviewRoute(server);

  registerCloseRoute(server, config);
  await started;
  if (registerMember) registry = startMemberRegistry(registerMember);
  console.error(
    `[browserless-mcp] HTTP Streamable server listening on port ${config.port}`,
  );
} else {
  server.start({
    transportType: 'stdio',
  });
}

export { server };
