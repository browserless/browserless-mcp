import {
  compact,
  hashToken,
  isTextContentType,
  stableStringify,
} from './utils.js';
import type {
  ApiClient,
  BrowserPages,
  CrawlCancelResponse,
  CrawlRequest,
  CrawlStartResponse,
  CrawlStatusResponse,
  DownloadRequest,
  ExportRequest,
  FunctionRequest,
  GenericApiResult,
  LighthouseDevice,
  ListProfilesRequest,
  LiveURLCreated,
  LiveURLState,
  MapRequest,
  MapResponse,
  McpConfig,
  PdfRequest,
  PerformanceRequest,
  PerformanceResponse,
  ProfileSummary,
  ScreenshotRequest,
  SearchRequest,
  SearchResponse,
  SmartScrapeRequest,
  SmartScrapeResult,
  SmartScraperResponse,
  StripeLinkAction,
  StripeLinkConnectionResponse,
} from '../@types/types.js';
import { retryWithBackoff } from './retry.js';
import {
  apiRateLimit,
  parseRetryAfterMs,
  RateLimitError,
  retryWorkerAdmission,
} from './rate-limit.js';
import { ResponseCache } from './cache.js';
import { DEFAULT_API_SERVER_URL, smartScrapeTimeout } from '../config.js';

export { parseRetryAfterMs } from './rate-limit.js';

/**
 * Thrown when an API call references a profile that does not exist for the
 * current API token. Tools catch this and re-throw as a UserError so the LLM
 * sees a clean explanation instead of a downstream property-access crash on
 * the 404 body shape `{ error: '...' }`.
 */
export class ProfileNotFoundError extends Error {
  constructor(
    public readonly profile: string,
    serverMessage?: string,
  ) {
    super(
      serverMessage ??
        `Profile "${profile}" was not found for the configured token.`,
    );
    this.name = 'ProfileNotFoundError';
  }
}

/**
 * If the response is a 404 from a profile-aware endpoint with a profile set,
 * throw a typed ProfileNotFoundError so the caller can surface it as a
 * UserError. We treat any 404 + profile as profile-not-found regardless of
 * body shape — the error body varies (`error` / `message` / `detail` /
 * malformed JSON) and the downstream `await res.json()` would crash anyway.
 */
async function throwIfProfileMissing(
  res: Response,
  profile: string | undefined,
): Promise<void> {
  if (!profile || res.status !== 404) return;
  const body = await res
    .clone()
    .json()
    .catch(() => null);
  let serverMessage: string | undefined;
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const candidates = [
      b.error,
      b.message,
      b.detail,
      Array.isArray(b.errors) ? b.errors[0] : undefined,
    ];
    serverMessage = candidates.find((v): v is string => typeof v === 'string');
  }
  throw new ProfileNotFoundError(profile, serverMessage);
}

interface ApiFetchOptions<T> {
  path: string;
  method?: 'GET' | 'POST' | 'DELETE';
  /** Query params. `token` is always added; undefined values are dropped. */
  query?: Record<string, string | number | boolean | undefined>;
  body?: Record<string, unknown>;
  /** Defaults to 'application/json' (only relevant when `body` is set). */
  contentType?: string;
  /** Sent as the Accept header when set. */
  accept?: string;
  timeout: number;
  /** Classify rate limits and share the timeout. True permits replay of a worker refusal. */
  rateLimitRecovery?: boolean;
  /** If set, a 404 response throws ProfileNotFoundError. */
  profile?: string;
  /**
   * Custom response handler invoked AFTER throwIfProfileMissing.
   * If omitted, the default behavior is:
   *   - res.status >= 500 → throw `Server error ${status}: ${statusText}`
   *   - !res.ok → throw `Server error ${status}: ${body || statusText}`
   *   - else → return res.json() as T
   */
  handleResponse?: (res: Response) => Promise<T>;
  maxRetries?: number;
  /**
   * Retry predicate. Defaults to: never retry ProfileNotFoundError, and never
   * retry errors whose message starts with "Server error 4" (i.e. 4xx).
   */
  shouldRetry?: (error: Error) => boolean;
  signal?: AbortSignal;
}

/**
 * Mirrors Lighthouse's built-in mobile (default) and desktop presets
 * (lighthouse/core/config/constants.js, desktop-config.js).
 */
const LIGHTHOUSE_DEVICE_SETTINGS: Record<
  LighthouseDevice,
  Record<string, unknown>
> = {
  mobile: {
    formFactor: 'mobile',
    throttling: {
      rttMs: 150,
      throughputKbps: 1.6 * 1024,
      requestLatencyMs: 150 * 3.75,
      downloadThroughputKbps: 1.6 * 1024 * 0.9,
      uploadThroughputKbps: 750 * 0.9,
      cpuSlowdownMultiplier: 4,
    },
    screenEmulation: {
      mobile: true,
      width: 412,
      height: 823,
      deviceScaleFactor: 1.75,
      disabled: false,
    },
    emulatedUserAgent:
      'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36',
  },
  desktop: {
    formFactor: 'desktop',
    throttling: {
      rttMs: 40,
      throughputKbps: 10 * 1024,
      cpuSlowdownMultiplier: 1,
      requestLatencyMs: 0,
      downloadThroughputKbps: 0,
      uploadThroughputKbps: 0,
    },
    screenEmulation: {
      mobile: false,
      width: 1350,
      height: 940,
      deviceScaleFactor: 1,
      disabled: false,
    },
    emulatedUserAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  },
};

const MAX_RETRY_AFTER_MS = 10_000;

/** Deadline aborts surface as AbortError (or TimeoutError on some runtimes). */
const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  ((error as { name?: unknown }).name === 'AbortError' ||
    (error as { name?: unknown }).name === 'TimeoutError');

const deadlineTimeoutError = (timeout: number): Error =>
  Object.assign(
    new Error(
      `Request timed out after ${timeout}ms. Try increasing the timeout parameter or simplifying the request.`,
    ),
    { code: 'TIMEOUT', apiTimedOut: true },
  );

class TransientSearchError extends Error {
  constructor(public readonly response: SearchResponse) {
    super(`Transient search failure: ${response.errorCode ?? 'unknown'}`);
    this.name = 'TransientSearchError';
  }
}

const defaultShouldRetry = (error: Error): boolean => {
  if (error instanceof ProfileNotFoundError) return false;
  if ((error as { apiTimedOut?: boolean }).apiTimedOut) return false;
  return !error.message.startsWith('Server error 4');
};

async function defaultHandleResponse<T>(res: Response): Promise<T> {
  const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
  if (!res.ok && res.status >= 500) {
    throw Object.assign(
      new Error(`Server error ${res.status}: ${res.statusText}`),
      retryAfterMs !== undefined ? { retryAfterMs } : {},
    );
  }
  if (!res.ok) {
    const errorBody = await res.text().catch(() => res.statusText);
    const baseMessage = errorBody.trim() || res.statusText;
    const retryHint =
      res.status === 429 &&
      retryAfterMs !== undefined &&
      !/retry[- ]after/i.test(baseMessage)
        ? ` (retry after ${Math.ceil(retryAfterMs / 1000)}s)`
        : '';
    let code: unknown;
    try {
      const body = JSON.parse(errorBody);
      code = body?.code ?? body?.error?.code;
    } catch {
      /* Non-JSON errors retain their existing message. */
    }
    throw Object.assign(
      new Error(`Server error ${res.status}: ${baseMessage}${retryHint}`),
      {
        apiCode: code,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      },
    );
  }
  return (await res.json()) as T;
}

// `mcpTool` is forwarded as `x-browserless-mcp-tool` so server-side analytics
// can attribute the request to the MCP tool that made it.
type ResolvedConfig = McpConfig & {
  browserlessToken: string;
  mcpTool?: string;
};

function apiFetch<T>(
  config: ResolvedConfig,
  opts: ApiFetchOptions<T>,
): Promise<T> {
  const query = new URLSearchParams({ token: config.browserlessToken });
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) query.set(k, String(v));
  }
  const sharedTimeout = opts.rateLimitRecovery !== undefined;
  const method = opts.method ?? 'POST';
  const headers: Record<string, string> = {
    ...(opts.body !== undefined
      ? { 'Content-Type': opts.contentType ?? 'application/json' }
      : {}),
    ...(opts.accept ? { Accept: opts.accept } : {}),
    ...(config.mcpTool ? { 'x-browserless-mcp-tool': config.mcpTool } : {}),
  };
  const init: RequestInit = {
    method,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  };
  const handle = opts.handleResponse ?? defaultHandleResponse<T>;

  let attempts = 0;
  let deadline = 0;
  const attempt = async () => {
    opts.signal?.throwIfAborted();
    const now = Date.now();
    if (attempts++ === 0) deadline = now + opts.timeout;
    const timeout = sharedTimeout ? deadline - now : opts.timeout;
    if (timeout <= 0) throw deadlineTimeoutError(opts.timeout);
    if (sharedTimeout) query.set('timeout', String(timeout));
    const url = `${config.browserlessApiUrl}${opts.path}?${query.toString()}`;
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      // The execution budget limits retry admission; allow the reply in transit.
      timeout + 5000,
    );
    try {
      let res: Response;
      try {
        res = await fetch(url, {
          ...init,
          signal: opts.signal
            ? AbortSignal.any([controller.signal, opts.signal])
            : controller.signal,
        });
      } catch (error) {
        if (timedOut && !opts.signal?.aborted && isAbortError(error)) {
          throw deadlineTimeoutError(opts.timeout);
        }
        throw error;
      }
      try {
        if (sharedTimeout && (res.status === 429 || res.status === 439)) {
          const body = await res.text().catch((error: unknown) => {
            if (
              controller.signal.aborted ||
              opts.signal?.aborted ||
              isAbortError(error)
            ) {
              throw error;
            }
            // A failed body read does not make a known 4xx safe to retry.
            return '';
          });
          throw apiRateLimit(res.status, body, res.headers.get('retry-after'));
        }
        await throwIfProfileMissing(res, opts.profile);
        return await handle(res);
      } catch (error) {
        // The deadline also aborts body reads inside response handlers.
        if (timedOut && !opts.signal?.aborted && isAbortError(error)) {
          throw deadlineTimeoutError(opts.timeout);
        }
        if (
          error instanceof Error &&
          !(error instanceof RateLimitError) &&
          !res.ok
        ) {
          const attached = (error as { retryAfterMs?: unknown }).retryAfterMs;
          const retryAfterMs =
            typeof attached === 'number'
              ? undefined
              : parseRetryAfterMs(res.headers.get('retry-after'));
          Object.assign(error, {
            apiStatus: res.status,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          });
        }
        throw error;
      }
    } finally {
      clearTimeout(timeoutId);
    }
  };
  const maxRetries = opts.maxRetries ?? config.maxRetries;
  const run = () =>
    retryWithBackoff(attempt, {
      maxRetries,
      baseDelayMs: 1000,
      signal: opts.signal,
      getDelayMs: (error) => {
        const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs;
        if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
          return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
        }
        return undefined;
      },
      shouldWait: (delayMs) =>
        !sharedTimeout || deadline - Date.now() - delayMs >= opts.timeout / 2,
      shouldRetry: (error) =>
        !opts.signal?.aborted &&
        !(error instanceof RateLimitError) &&
        // Deadline timeouts are never retried, even by custom predicates.
        !(error as { apiTimedOut?: boolean }).apiTimedOut &&
        (opts.shouldRetry ?? defaultShouldRetry)(error),
    });
  return opts.rateLimitRecovery
    ? run().catch((error: unknown) => {
        if (attempts > maxRetries) throw error;
        return retryWorkerAdmission(error, attempt, deadline, opts.signal);
      })
    : run();
}

/** Read a Response as text or base64-encoded binary based on its content type. */
async function readGeneric(res: Response): Promise<GenericApiResult> {
  if (!res.ok && res.status >= 500) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
    throw Object.assign(
      new Error(`Server error ${res.status}: ${res.statusText}`),
      retryAfterMs !== undefined ? { retryAfterMs } : {},
    );
  }
  const respContentType =
    res.headers.get('content-type') ?? 'application/octet-stream';
  const contentDisposition = res.headers.get('content-disposition') ?? null;
  const isBinary = !isTextContentType(respContentType);
  let data: string;
  let size: number;
  if (isBinary) {
    const buf = Buffer.from(await res.arrayBuffer());
    size = buf.byteLength;
    data = buf.toString('base64');
  } else {
    data = await res.text();
    size = Buffer.byteLength(data, 'utf-8');
  }
  return {
    data,
    contentType: respContentType,
    contentDisposition,
    statusCode: res.status,
    ok: res.ok,
    size,
    isBinary,
  };
}

const optionalString = (
  value: unknown,
  field: string,
  maximumLength: number,
): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maximumLength
  ) {
    throw new Error(`Browserless returned an invalid ${field}`);
  }
  return value;
};

const stripeOwnedHttpsUrl = (
  value: unknown,
  field: string,
): string | undefined => {
  const raw = optionalString(value, field, 2_048);
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Browserless returned an invalid ${field}`);
  }
  const host = url.hostname.toLowerCase();
  const owned =
    host === 'stripe.com' ||
    host.endsWith('.stripe.com') ||
    host === 'link.com' ||
    host.endsWith('.link.com');
  if (
    url.protocol !== 'https:' ||
    (url.port && url.port !== '443') ||
    url.username ||
    url.password ||
    !owned
  ) {
    throw new Error(`Browserless returned an untrusted ${field}`);
  }
  return url.toString();
};

const responseObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Browserless returned an invalid Stripe Link response');
  }
  return value as Record<string, unknown>;
};

const normalizeStripeLinkConnection = (
  value: unknown,
): StripeLinkConnectionResponse => {
  const body = responseObject(value);
  if (body.status !== 'connected' && body.status !== 'not_connected') {
    throw new Error('Browserless returned an invalid Stripe Link status');
  }
  const instruction = optionalString(
    body.instruction,
    'Stripe Link instruction',
    1_000,
  );
  if (!instruction) {
    throw new Error('Browserless returned an invalid Stripe Link instruction');
  }
  return compact({
    status: body.status,
    authorization_url: stripeOwnedHttpsUrl(
      body.authorization_url,
      'Stripe Link authorization URL',
    ),
    instruction,
  }) as StripeLinkConnectionResponse;
};

const callStripeLinkAccountMutation = async (
  config: ResolvedConfig,
  action: 'connect' | 'disconnect',
  identityToken: string | undefined,
): Promise<StripeLinkConnectionResponse> => {
  if (!identityToken) {
    throw new Error(
      'Stripe Link wallet mutations require authenticated owner or admin access',
    );
  }
  const field =
    action === 'connect' ? 'connectStripeLink' : 'disconnectStripeLink';
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    config.requestTimeout + 5_000,
  );
  try {
    const apiServer = config.apiServerUrl ?? DEFAULT_API_SERVER_URL;
    const rawEndpoint = `${apiServer.replace(/\/+$/, '')}/graphql`;
    let endpoint: URL;
    try {
      endpoint = new URL(rawEndpoint);
    } catch {
      throw new Error(
        'Stripe Link wallet management is not configured correctly',
      );
    }
    const trustedHost =
      endpoint.hostname === 'api.browserless.io' ||
      endpoint.hostname === 'dev-api.browserless.io';
    if (
      endpoint.protocol !== 'https:' ||
      !trustedHost ||
      (endpoint.port && endpoint.port !== '443') ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname !== '/graphql' ||
      endpoint.search ||
      endpoint.hash
    ) {
      throw new Error(
        'Stripe Link wallet management is not configured correctly',
      );
    }
    const response = await fetch(endpoint.toString(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${identityToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: `mutation StripeLinkWalletMutation { ${field} { status authorizationUrl instruction } }`,
      }),
      signal: controller.signal,
    });
    const body = (await response.json().catch(() => null)) as {
      data?: Record<string, unknown>;
      errors?: unknown;
    } | null;
    if (!response.ok || !body?.data || body.errors) {
      throw new Error(
        'Stripe Link wallet management is temporarily unavailable',
      );
    }
    const result = responseObject(body.data[field]);
    return normalizeStripeLinkConnection({
      ...result,
      authorization_url: result.authorizationUrl,
    });
  } finally {
    clearTimeout(timeoutId);
  }
};

export function createApiClient(
  config: ResolvedConfig,
  cache?: ResponseCache,
): ApiClient {
  config = {
    ...config,
    browserlessApiUrl: config.browserlessApiUrl.replace(/\/+$/, ''),
  };
  const _cache = cache ?? new ResponseCache(config.cacheTtlMs);

  const readAgentRun = (
    path: string,
    query?: ApiFetchOptions<unknown>['query'],
  ) =>
    apiFetch<unknown>(config, {
      path,
      query,
      method: 'GET',
      timeout: config.requestTimeout,
      maxRetries: 0,
      handleResponse: async (res) => {
        if (!res.ok) {
          const messages: Record<number, string> = {
            404: 'Run not found',
            403: 'Agent runs need an account-scoped API key.',
            429: 'Agent run reads are busy. Try again shortly.',
            503: 'Agent runs are temporarily unavailable.',
          };
          throw new Error(messages[res.status] ?? `API error ${res.status}`);
        }
        return res.json().catch(() => {
          throw new Error('Unexpected agent run response.');
        });
      },
    });

  return {
    getAgentRun: (runId) =>
      readAgentRun(`/agent/run/${encodeURIComponent(runId)}`),
    listAgentRuns: (query) => readAgentRun('/agent/run', query),
    async smartScrape(
      params: SmartScrapeRequest,
      signal?: AbortSignal,
    ): Promise<SmartScrapeResult> {
      const formats = params.formats ?? ['markdown'];
      const hasActions = !!params.actions?.length;
      const bypassCache = hasActions || params.maxAge !== undefined;
      const tokenHash = hashToken(config.browserlessToken);
      const canonicalHeaders = params.headers
        ? Object.entries(params.headers)
            .map(([name, value]) => [name.toLowerCase(), value])
            .sort(([a], [b]) => a.localeCompare(b))
        : null;
      const cacheKey = JSON.stringify({
        t: tokenHash,
        // The api URL can be overridden per-session, so two backends sharing
        // the same token must not share cache entries.
        api: config.browserlessApiUrl,
        url: params.url,
        formats: [...formats].sort(),
        // Profiles inject auth state — a cache hit across profiles would
        // leak one user's session into another's response.
        profile: params.profile ?? null,
        onlyMainContent: params.onlyMainContent ?? false,
        includeTags: params.includeTags ?? [],
        excludeTags: params.excludeTags ?? [],
        waitFor: params.waitFor ?? null,
        location: params.location?.country?.toLowerCase() ?? null,
        headers: canonicalHeaders
          ? hashToken(JSON.stringify(canonicalHeaders))
          : null,
        jsonOptions: params.jsonOptions
          ? hashToken(stableStringify(params.jsonOptions))
          : null,
      });

      const cached = bypassCache
        ? undefined
        : _cache.get<SmartScraperResponse>(cacheKey);
      if (cached) {
        return { ...cached, cacheHit: true };
      }

      const timeout = smartScrapeTimeout(config, params.timeout);
      const result = await apiFetch<SmartScraperResponse>(config, {
        path: '/smart-scrape',
        query: { timeout, profile: params.profile },
        body: compact({
          url: params.url,
          formats,
          onlyMainContent: params.onlyMainContent ?? false,
          includeTags: params.includeTags,
          excludeTags: params.excludeTags,
          headers: params.headers,
          waitFor: params.waitFor,
          jsonOptions: params.jsonOptions,
          actions: params.actions,
          location: params.location,
          maxAge: params.maxAge,
        }),
        timeout,
        profile: params.profile,
        signal,
        rateLimitRecovery: !hasActions,
        ...(hasActions ? { maxRetries: 0 } : {}),
      });
      if (
        !bypassCache &&
        result.statusCode !== 429 &&
        !(formats.includes('json') && result.json == null) &&
        !(formats.includes('summary') && !result.summary)
      ) {
        _cache.set(cacheKey, result);
      }
      return { ...result, cacheHit: false };
    },

    async runFunction(params: FunctionRequest): Promise<GenericApiResult> {
      const timeout = params.timeout ?? config.requestTimeout;
      return apiFetch<GenericApiResult>(config, {
        path: '/function',
        query: { timeout, profile: params.profile },
        body: compact({ code: params.code, context: params.context }),
        timeout,
        profile: params.profile,
        handleResponse: readGeneric,
      });
    },

    async download(params: DownloadRequest): Promise<GenericApiResult> {
      const timeout = params.timeout ?? config.requestTimeout;
      return apiFetch<GenericApiResult>(config, {
        path: '/download',
        query: { timeout, profile: params.profile },
        body: compact({ code: params.code, context: params.context }),
        timeout,
        profile: params.profile,
        handleResponse: readGeneric,
      });
    },

    async exportPage(
      params: ExportRequest,
      signal?: AbortSignal,
    ): Promise<GenericApiResult> {
      const timeout = params.timeout ?? config.requestTimeout;
      return apiFetch<GenericApiResult>(config, {
        path: '/export',
        query: { timeout, profile: params.profile },
        body: compact({
          url: params.url,
          gotoOptions: params.gotoOptions,
          bestAttempt: params.bestAttempt,
          includeResources: params.includeResources,
          waitForTimeout: params.waitForTimeout,
        }),
        timeout,
        profile: params.profile,
        signal,
        rateLimitRecovery: true,
        handleResponse: readGeneric,
      });
    },

    async pdf(params: PdfRequest): Promise<GenericApiResult> {
      const timeout = params.timeout ?? config.requestTimeout;
      // A closed list: never spread caller input into this body.
      return apiFetch<GenericApiResult>(config, {
        path: '/pdf',
        query: { timeout },
        body: {
          url: params.url,
          options: { format: params.format, landscape: params.landscape },
          ...(params.blockConsentModals === false
            ? {}
            : { blockConsentModals: true }),
        },
        timeout,
        handleResponse: readGeneric,
      });
    },

    async screenshot(params: ScreenshotRequest): Promise<GenericApiResult> {
      const timeout = params.timeout ?? config.requestTimeout;
      const { width, height, deviceScaleFactor, mobile } =
        LIGHTHOUSE_DEVICE_SETTINGS[params.device].screenEmulation as {
          width: number;
          height: number;
          deviceScaleFactor: number;
          mobile: boolean;
        };
      const type = params.fullPage ? 'jpeg' : 'png';
      // A closed list: never spread caller input into this body.
      return apiFetch<GenericApiResult>(config, {
        path: '/screenshot',
        query: { timeout },
        // Open-source Browserless labels the reply from Accept, not options.type.
        accept: `image/${type}`,
        body: {
          url: params.url,
          options: params.fullPage
            ? { type, quality: 80, fullPage: true }
            : { type },
          viewport: { width, height, deviceScaleFactor, isMobile: mobile },
          blockConsentModals: true,
          ...(params.fullPage ? { scrollPage: true } : {}),
        },
        timeout,
        handleResponse: readGeneric,
      });
    },

    async listProfiles(
      params?: ListProfilesRequest,
    ): Promise<ProfileSummary[]> {
      return apiFetch<ProfileSummary[]>(config, {
        path: '/profiles',
        method: 'GET',
        query: { limit: params?.limit, offset: params?.offset },
        timeout: config.requestTimeout,
      });
    },

    async listPages(browserId, mint): Promise<BrowserPages> {
      return apiFetch(config, {
        path: `/browser/${encodeURIComponent(browserId)}/pages`,
        method: 'GET',
        query: { mint },
        timeout: config.requestTimeout,
        ...(mint ? { maxRetries: 0 } : {}),
      });
    },

    async getBrowserIdForTarget(targetId): Promise<string | undefined> {
      const sessions: unknown = await apiFetch(config, {
        path: '/sessions',
        method: 'GET',
        timeout: config.requestTimeout,
        maxRetries: 0,
      });
      if (!Array.isArray(sessions)) return;
      const ids = new Set<string>();
      for (const row of sessions)
        if (
          row &&
          row.id === targetId &&
          typeof row.browserId === 'string' &&
          row.browserId.length
        )
          ids.add(row.browserId);
      return ids.size === 1 ? [...ids][0] : undefined;
    },

    async createLiveURL(browserId, options): Promise<LiveURLCreated> {
      return apiFetch(config, {
        path: `/browser/${encodeURIComponent(browserId)}/live`,
        body: compact({ ...options }),
        timeout: config.requestTimeout,
        maxRetries: 0,
      });
    },

    async getLiveURL(browserId, liveURLId): Promise<LiveURLState> {
      return apiFetch(config, {
        path: `/browser/${encodeURIComponent(browserId)}/live/${encodeURIComponent(liveURLId)}`,
        method: 'GET',
        timeout: config.requestTimeout,
      });
    },

    async closeLiveURL(browserId, liveURLId): Promise<void> {
      return apiFetch(config, {
        path: `/browser/${encodeURIComponent(browserId)}/live/${encodeURIComponent(liveURLId)}`,
        method: 'DELETE',
        timeout: config.requestTimeout,
        maxRetries: 0,
        handleResponse: async (res) => {
          if (res.status !== 204) {
            if (!res.ok) await defaultHandleResponse(res);
            throw new Error(
              `Expected 204 closing live URL, received ${res.status}`,
            );
          }
        },
      });
    },

    async stripeLinkConnection(
      action: StripeLinkAction,
      identityToken?: string,
    ): Promise<StripeLinkConnectionResponse> {
      if (action !== 'status') {
        return callStripeLinkAccountMutation(config, action, identityToken);
      }
      const request = {
        path: '/integrations/stripe-link/status',
        method: 'GET' as const,
      };
      const result = await apiFetch<Record<string, unknown>>(config, {
        ...request,
        timeout: config.requestTimeout,
      });
      return normalizeStripeLinkConnection(result);
    },

    async getStatus(): Promise<{ ok: boolean; message: string }> {
      try {
        const queryParams = new URLSearchParams({
          token: config.browserlessToken,
        });
        const res = await fetch(
          `${config.browserlessApiUrl}/active?${queryParams.toString()}`,
        );
        if (res.ok) {
          return { ok: true, message: 'Browserless API is reachable' };
        }
        return { ok: false, message: `API returned status ${res.status}` };
      } catch (err) {
        return {
          ok: false,
          message: `Cannot reach API: ${(err as Error).message}`,
        };
      }
    },

    async search(
      params: SearchRequest,
      signal?: AbortSignal,
    ): Promise<SearchResponse> {
      const timeout = params.timeout ?? config.requestTimeout;
      try {
        return await apiFetch<SearchResponse>(config, {
          path: '/search',
          query: { timeout },
          body: compact({
            query: params.query,
            limit: params.limit,
            lang: params.lang,
            country: params.country,
            location: params.location,
            tbs: params.tbs,
            sources: params.sources,
            categories: params.categories,
            scrapeOptions: params.scrapeOptions,
          }),
          timeout,
          signal,
          rateLimitRecovery: true,
          handleResponse: async (res) => {
            const parsed = await defaultHandleResponse<SearchResponse>(res);
            if (
              !parsed.success &&
              (parsed.errorCode === 'upstream_timeout' ||
                parsed.errorCode === 'upstream_unavailable')
            ) {
              throw new TransientSearchError(parsed);
            }
            return parsed;
          },
        });
      } catch (error) {
        if (error instanceof TransientSearchError) {
          return error.response;
        }
        throw error;
      }
    },

    async performance(
      params: PerformanceRequest,
      signal?: AbortSignal,
    ): Promise<PerformanceResponse> {
      const timeout = params.timeout ?? config.requestTimeout;
      const body: Record<string, unknown> = { url: params.url };
      if (params.config || params.device || params.categories) {
        body.config = {
          extends: 'lighthouse:default',
          ...params.config,
          settings: {
            ...(params.config?.settings as Record<string, unknown> | undefined),
            ...(params.device && LIGHTHOUSE_DEVICE_SETTINGS[params.device]),
            ...(params.categories && { onlyCategories: params.categories }),
          },
        };
      }
      if (params.budgets) body.budgets = params.budgets;
      return apiFetch<PerformanceResponse>(config, {
        path: '/performance',
        query: { timeout, profile: params.profile },
        body,
        timeout,
        profile: params.profile,
        signal,
      });
    },

    async map(params: MapRequest): Promise<MapResponse> {
      const timeout = params.timeout ?? config.requestTimeout;
      return apiFetch<MapResponse>(config, {
        path: '/map',
        query: { timeout },
        body: compact({
          url: params.url,
          search: params.search,
          limit: params.limit,
          sitemap: params.sitemap,
          includeSubdomains: params.includeSubdomains,
          ignoreQueryParameters: params.ignoreQueryParameters,
        }),
        timeout,
      });
    },

    async crawl(params: CrawlRequest): Promise<CrawlStartResponse> {
      const timeout = params.timeout ?? config.requestTimeout;
      return apiFetch<CrawlStartResponse>(config, {
        // /crawl accepts token + profile as query params; no `timeout` query.
        path: '/crawl',
        query: { profile: params.profile },
        body: compact({
          url: params.url,
          limit: params.limit,
          maxDepth: params.maxDepth,
          maxRetries: params.maxRetries,
          allowExternalLinks: params.allowExternalLinks,
          allowSubdomains: params.allowSubdomains,
          sitemap: params.sitemap,
          includePaths: params.includePaths,
          excludePaths: params.excludePaths,
          delay: params.delay,
          scrapeOptions: params.scrapeOptions,
        }),
        timeout,
        profile: params.profile,
        handleResponse: async (res) => {
          if (!res.ok && res.status >= 500) {
            throw new Error(`Server error ${res.status}: ${res.statusText}`);
          }
          // The /crawl endpoint returns a structured
          // `{ success: false, error: string }` body on some 4xx responses
          // (e.g. 429 rate limit). Forward those so the tool can surface
          // them as a clean UserError. Non-JSON 4xx bodies surface as a
          // Server error so retry suppression catches them.
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            try {
              const parsed = JSON.parse(text);
              if (
                parsed &&
                typeof parsed === 'object' &&
                (parsed as { success?: unknown }).success === false
              ) {
                return {
                  ...(parsed as CrawlStartResponse),
                  apiStatus: res.status,
                };
              }
            } catch {
              // Non-JSON body — fall through.
            }
            const message = text.trim() || res.statusText;
            throw new Error(`Server error ${res.status}: ${message}`);
          }
          return (await res.json()) as CrawlStartResponse;
        },
      });
    },

    async getCrawl(
      crawlId: string,
      skip?: number,
    ): Promise<CrawlStatusResponse> {
      return apiFetch<CrawlStatusResponse>(config, {
        path: `/crawl/${crawlId}`,
        method: 'GET',
        query: { skip: skip !== undefined && skip > 0 ? skip : undefined },
        timeout: config.requestTimeout,
        shouldRetry: (error) =>
          !/^(Server|API) error 4/.test(error.message) &&
          !error.message.toLowerCase().includes('not found'),
        handleResponse: async (res) => {
          if (res.status === 404) throw new Error('Crawl not found');
          if (!res.ok) {
            const errorBody = await res.text().catch(() => res.statusText);
            throw new Error(`API error ${res.status}: ${errorBody}`);
          }
          return (await res.json()) as CrawlStatusResponse;
        },
      });
    },

    async cancelCrawl(crawlId: string): Promise<CrawlCancelResponse> {
      return apiFetch<CrawlCancelResponse>(config, {
        path: `/crawl/${crawlId}`,
        method: 'DELETE',
        timeout: config.requestTimeout,
        maxRetries: 0,
        shouldRetry: () => false,
        handleResponse: async (res) => {
          if (res.status === 404) throw new Error('Crawl not found');
          if (res.status === 409) {
            const body = (await res.json()) as { message?: string };
            throw new Error(
              body.message ?? 'Crawl is already in terminal state',
            );
          }
          if (!res.ok) {
            const errorBody = await res.text().catch(() => res.statusText);
            throw new Error(`API error ${res.status}: ${errorBody}`);
          }
          return (await res.json()) as CrawlCancelResponse;
        },
      });
    },
  };
}
