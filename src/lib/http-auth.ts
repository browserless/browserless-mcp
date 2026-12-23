import type { IncomingMessage } from 'node:http';
import type { Context } from 'hono';
import { resolveApiKey } from './account-resolver.js';
import type { BrowserlessSession, McpConfig } from '../@types/types.js';
import { assertKnownApiKey } from './api-key-check.js';
import { assertAllowedApiUrl, InvalidApiUrlError } from './api-url-guard.js';
import { sanitizeUserAgent } from './attribution.js';
import { UNSAFE_DIAGNOSTIC_CHARACTERS } from './diagnostic-string.js';
import { requestSessionId } from './session-binding.js';

export type ResolvedBrowserlessAuth = BrowserlessSession;

export interface AuthInput {
  authHeader?: string;
  tokenQuery?: string;
  apiUrlHeader?: string;
  browserlessUrlQuery?: string;
  sessionIdHeader?: string;
  sessionIdQuery?: string;
  sourceHeader?: string;
  sourceQuery?: string;
  userAgentHeader?: string | string[];
  artifactDeliveryHeader?: string | string[];
  requestPath?: string;
  // Ask the Browserless API whether a plain key exists (session-opening requests and file routes).
  verifyApiKey?: boolean;
}

const tokenFromAuthHeader = (header?: string): string | undefined =>
  header
    ?.trim()
    .replace(/^Bearer(?:\s+|$)/i, '')
    .trim() || undefined;

export const presentsCredential = (input: AuthInput): boolean => {
  const headerToken = tokenFromAuthHeader(input.authHeader);
  return Boolean(headerToken || input.tokenQuery);
};

export function authInputFromRequest(
  request: Pick<IncomingMessage, 'headers' | 'url'>,
): AuthInput {
  const params = new URLSearchParams(request.url?.split('?')[1] ?? '');
  return {
    authHeader: request.headers.authorization as string | undefined,
    tokenQuery: params.get('token') || undefined,
    apiUrlHeader: request.headers['x-browserless-api-url'] as
      string | undefined,
    browserlessUrlQuery: params.get('browserlessUrl') || undefined,
    sessionIdHeader: request.headers['x-browserless-session-id'] as
      string | undefined,
    sessionIdQuery: params.get('browserlessSessionId') || undefined,
    sourceHeader: request.headers['x-browserless-mcp-source'] as
      string | undefined,
    sourceQuery: params.get('mcpSource') || undefined,
    userAgentHeader: request.headers['user-agent'],
    artifactDeliveryHeader: request.headers['x-browserless-artifact-delivery'],
    requestPath: request.url,
  };
}

/**
 * Resolve a Browserless API token from an inbound HTTP request, in order:
 * (1) Authorization header with a plain API key, (2) `?token=` query param,
 * (3) Authorization header with a Supabase JWT → resolved via PostgREST.
 * Throws when none is present/valid. When `verifyApiKey` is set, a plain key is
 * checked against the Browserless API and refused if the API calls it unknown.
 * Shared by the FastMCP `authenticate` callback and the custom file routes so
 * both gate on the same rules.
 */
export const resolveBrowserlessAuth = async (
  input: AuthInput,
  config: Pick<
    McpConfig,
    | 'browserlessApiUrl'
    | 'allowedApiUrlHosts'
    | 'supabaseUrl'
    | 'supabaseServiceRoleKey'
  >,
  onVerified?: (identity: string) => void,
): Promise<ResolvedBrowserlessAuth> => {
  const transport = input.requestPath?.split('?')[0].startsWith('/sse')
    ? 'sse'
    : 'streamable-http';
  const userAgent = sanitizeUserAgent(input.userAgentHeader).user_agent;
  const override = input.apiUrlHeader ?? input.browserlessUrlQuery;
  if (override !== undefined) assertAllowedApiUrl(override, config);
  const apiUrl = override ?? config.browserlessApiUrl;

  if (
    input.artifactDeliveryHeader !== undefined &&
    input.artifactDeliveryHeader !== 'mcp-resource'
  ) {
    throw Response.json(
      {
        error: 'invalid_request',
        error_description: 'Invalid artifact delivery mode.',
      },
      { status: 400 },
    );
  }
  const artifactDelivery = input.artifactDeliveryHeader as
    'mcp-resource' | undefined;

  // A pre-created session id to attach to, threaded by the autologin runner.
  // The agent tool opens /chromium/agent?sessionId=<this> instead of doing its
  // own POST /profile.
  if (
    [input.sessionIdHeader, input.sessionIdQuery].some(
      (id) =>
        id !== undefined && id.search(UNSAFE_DIAGNOSTIC_CHARACTERS) !== -1,
    )
  ) {
    throw Response.json(
      {
        error: 'invalid_request',
        error_description:
          'Invalid Browserless session ID: control, format, and line separator characters are not allowed.',
      },
      { status: 400 },
    );
  }
  const attachSessionId = input.sessionIdHeader ?? input.sessionIdQuery;

  // Analytics-only origin tag set by our own callers; absent for external LLMs.
  const source = input.sourceHeader ?? input.sourceQuery;

  const headerToken = tokenFromAuthHeader(input.authHeader);

  // JWTs have 3 dot-separated base64url segments; plain API keys do not.
  const isJwt = headerToken ? headerToken.split('.').length === 3 : false;

  // A plain key (header or ?token=) is used directly and wins over JWT exchange.
  const plainKey = (isJwt ? undefined : headerToken) ?? input.tokenQuery;
  if (plainKey) {
    const authMethod =
      !isJwt && headerToken ? 'api_key_header' : 'api_key_query';
    if (input.verifyApiKey) {
      const verified = await assertKnownApiKey(apiUrl, plainKey);
      // Pin admission trusts only the configured authority, not a URL override.
      if (verified && apiUrl === config.browserlessApiUrl)
        onVerified?.(plainKey);
    }
    return {
      token: plainKey,
      apiUrl,
      attachSessionId,
      source,
      authMethod,
      transport,
      userAgent,
      ...(artifactDelivery ? { artifactDelivery } : {}),
    };
  }

  // A JWT is exchanged for the account's Browserless API key via PostgREST.
  if (isJwt && headerToken) {
    const { apiKey, accountId, userId, userRole } = await resolveApiKey(
      config.supabaseUrl,
      config.supabaseServiceRoleKey,
      headerToken,
    );
    onVerified?.(userId);
    return {
      token: apiKey,
      apiUrl,
      attachSessionId,
      source,
      accountId,
      authMethod: 'oauth',
      transport,
      userAgent,
      userId,
      userRole,
      identityToken: headerToken,
      ...(artifactDelivery ? { artifactDelivery } : {}),
    };
  }

  throw new Error(
    'No Browserless API token provided. ' +
      'Pass it as Authorization: Bearer <token> header, ' +
      '?token= query parameter, or authenticate via OAuth.',
  );
};

export const resolveBrowserlessRequestAuth = (
  request: IncomingMessage,
  config: McpConfig,
  onVerified?: (identity: string) => void,
): Promise<ResolvedBrowserlessAuth> => {
  return resolveBrowserlessAuth(
    {
      ...authInputFromRequest(request),
      verifyApiKey: !requestSessionId(request),
    },
    config,
    onVerified,
  );
};

export const guardRouteAuth = async (
  c: Context,
  config: Parameters<typeof resolveBrowserlessAuth>[1],
): Promise<Response | ResolvedBrowserlessAuth> => {
  try {
    return await resolveBrowserlessAuth(
      {
        authHeader: c.req.header('authorization'),
        tokenQuery: c.req.query('token'),
        apiUrlHeader: c.req.header('x-browserless-api-url'),
        browserlessUrlQuery: c.req.query('browserlessUrl'),
        verifyApiKey: true,
      },
      config,
    );
  } catch (error) {
    if (error instanceof InvalidApiUrlError) {
      return c.json({ ok: false, error: 'Invalid x-browserless-api-url' }, 400);
    }
    return c.json({ ok: false, error: 'Unauthorized' }, 401);
  }
};
