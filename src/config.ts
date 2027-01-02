import { parseCsv } from './lib/utils.js';
import type { McpConfig } from './@types/types.js';
import { downloadsDir } from './lib/download-store.js';
import { isValidOAuthRedirectPattern } from './lib/oauth-redirect-uri.js';
import { delimiter, resolve } from 'node:path';

export const DEFAULT_API_URL = 'https://production-sfo.browserless.io';
export const DEFAULT_API_SERVER_URL = 'https://api.browserless.io';
// Pages behind a captcha can take over a minute. This is also the free plan's
// maximum session time, and the API rejects a timeout above the plan's maximum.
export const DEFAULT_SMART_SCRAPE_TIMEOUT_MS = 120_000;

// Baseline allow-list of redirect URIs for MCP clients that legitimately DCR
// against the hosted mcp.browserless.io deployment. Extend at runtime via
// OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS for additional clients.
const DEFAULT_ALLOWED_REDIRECT_URI_PATTERNS = [
  'http://localhost:*', // Claude Desktop, VS Code, Windsurf, and anything else using a local loopback callback
  'http://127.0.0.1:*',
  'http://127.0.0.1/', // VS Code also registers portless loopback
  'https://vscode.dev/redirect', // VS Code stable redirect relay
  'https://insiders.vscode.dev/redirect', // VS Code Insiders redirect relay
  'https://claude.ai/api/mcp/auth_callback', // Claude.ai web custom connectors
  'https://chatgpt.com/connector/oauth/*', // ChatGPT / OpenAI Apps SDK connector (current per-connector callback id)
  'https://chatgpt.com/connector_platform_oauth_redirect', // ChatGPT MCP connector (legacy, still honored for already-published apps)
  'https://grok.com/connectors/oauth/callback', // Grok Build web
  'https://grok.com/connectors/oauth/callback/', // Grok Build web (trailing-slash variant)
  'cursor://anysphere.cursor-mcp/oauth/callback', // Cursor (private-use URI scheme registered by the desktop app)
  'https://www.cursor.com/agents/mcp/oauth/callback', // Cursor MCP OAuth callback (hosted web callback the current Cursor client actually DCRs with)
  'https://app.notion.com/workflows/mcp/oauth/callback', // Notion production
  'https://app.stg.notion.com/workflows/mcp/oauth/callback', // Notion staging
  'https://app.dev.notion.com/workflows/mcp/oauth/callback', // Notion development
  'https://api.devin.ai/mcp/oauth/callback', // Devin prod
  'https://api.beta.devin.ai/mcp/oauth/callback', // Devin beta
  'https://api.itsdev.in/mcp/oauth/callback', // Devin dev
  'https://www.make.com/oauth/cb/mcp', // Make.com MCP client (canonical www host even for regional orgs)
  'https://us1.make.celonis.com/oauth/cb/mcp', // Make.com Celonis-hosted (enterprise) — US region
  'https://eu1.make.celonis.com/oauth/cb/mcp', // Make.com Celonis-hosted (enterprise) — EU region
  'https://replit.com/connectors/oauth/callback', // Replit Agent MCP connector
  'https://bolt.new/mcp/oauth/callback', // Bolt.new custom MCP connector
  'https://us.posthog.com/api/mcp_store/oauth_redirect/', // PostHog MCP Store (US)
  'https://eu.posthog.com/api/mcp_store/oauth_redirect/', // PostHog MCP Store (EU)
  'https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect', // Microsoft 365 Copilot and Teams
  'https://global.consent.azure-apim.net/redirect/*', // Copilot Studio / Power Platform per-connector callback
  'https://muse.ai/api/hatch/oauth/callback', // Meta Muse connectors (https://muse.ai/oauth/client.json)
  'https://platform.muse.ai/oauth/credential-test/callback', // Meta Muse connector portal credential test (https://platform.muse.ai/oauth/client-metadata.json)
];

// Fail closed: any SET value except an explicit opt-out (false/0/no/off) enables
// the compliant surface, so a fumbled flag can't leak the full one to a directory.
const COMPLIANCE_OPT_OUT = new Set(['false', '0', 'no', 'off']);
const COMPLIANCE_OPT_IN = new Set(['true', '1', 'yes', 'on']);
export function parseComplianceMode(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  return !COMPLIANCE_OPT_OUT.has(raw.trim().toLowerCase());
}

// Classify the raw flag for boot logging: `unrecognized` still resolves to
// compliant (fail-closed) but is warned, so a typo isn't read as intentional opt-in.
export function classifyComplianceInput(
  raw: string | undefined,
): 'unset' | 'opt-out' | 'opt-in' | 'unrecognized' {
  if (raw === undefined) return 'unset';
  const v = raw.trim().toLowerCase();
  if (COMPLIANCE_OPT_OUT.has(v)) return 'opt-out';
  if (COMPLIANCE_OPT_IN.has(v)) return 'opt-in';
  return 'unrecognized';
}

export function smartScrapeTimeout(
  config: Pick<McpConfig, 'smartScrapeTimeout' | 'requestTimeout'>,
  requested?: number,
): number {
  return requested ?? config.smartScrapeTimeout ?? config.requestTimeout;
}

export function getConfig(): McpConfig & {
  uploadDirs: string[];
  oauthRedirectPatternDiagnostics: {
    effectivePatterns: string[];
    invalidEntries: number[];
  };
} {
  const oauthRegisterRateLimitPerHour = Number(
    process.env.OAUTH_REGISTER_RATE_LIMIT_PER_HOUR ?? '300',
  );
  if (
    !Number.isSafeInteger(oauthRegisterRateLimitPerHour) ||
    oauthRegisterRateLimitPerHour <= 0
  ) {
    throw new Error(
      'OAUTH_REGISTER_RATE_LIMIT_PER_HOUR must be a positive safe integer',
    );
  }
  const complianceMode = parseComplianceMode(process.env.MCP_COMPLIANCE_MODE);
  const oauthAllowedRedirectUriPatterns = [
    ...DEFAULT_ALLOWED_REDIRECT_URI_PATTERNS,
  ];
  const effectivePatterns = [...DEFAULT_ALLOWED_REDIRECT_URI_PATTERNS];
  const invalidEntries: number[] = [];
  // Log positions among non-empty CSV entries, never the operator values.
  parseCsv(process.env.OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS).forEach(
    (pattern, index) => {
      if (isValidOAuthRedirectPattern(pattern)) {
        oauthAllowedRedirectUriPatterns.push(pattern);
        effectivePatterns.push(`<additional entry #${index + 1}>`);
      } else {
        invalidEntries.push(index + 1);
      }
    },
  );
  return {
    browserlessToken: process.env.BROWSERLESS_TOKEN,
    browserlessApiUrl: process.env.BROWSERLESS_API_URL ?? DEFAULT_API_URL,
    allowedApiUrlHosts: parseCsv(process.env.MCP_ALLOWED_API_URL_HOSTS),
    // Grant only verified native file hosts in code, never from the environment.
    nativeFileAllowedHosts: [],
    apiServerUrl: process.env.BROWSERLESS_API_SERVER ?? DEFAULT_API_SERVER_URL,
    transport: (process.env.TRANSPORT as 'stdio' | 'httpStream') ?? 'stdio',
    uploadDirs: [
      downloadsDir(),
      ...(process.env.BROWSERLESS_UPLOAD_DIRS ?? '')
        .split(delimiter)
        .filter(Boolean),
    ].map((dir) => resolve(dir)),
    port: parseInt(process.env.PORT ?? '8080', 10),
    requestTimeout: parseInt(process.env.BROWSERLESS_TIMEOUT ?? '30000', 10),
    smartScrapeTimeout: parseInt(
      process.env.BROWSERLESS_TIMEOUT ??
        String(DEFAULT_SMART_SCRAPE_TIMEOUT_MS),
      10,
    ),
    maxRetries: parseInt(process.env.BROWSERLESS_MAX_RETRIES ?? '3', 10),
    cacheTtlMs: parseInt(process.env.BROWSERLESS_CACHE_TTL ?? '60000', 10),
    analyticsEnabled: process.env.ANALYTICS_ENABLED === 'true',
    amplitudeApiKey: complianceMode ? undefined : process.env.AMPLITUDE_API_KEY,
    // Per-process toggle for the compliant surface used by the OpenAI/Anthropic
    // directory listings: registers fewer tools and de-fangs the agent (see
    // tools/compliance.ts). Fails closed — see parseComplianceMode.
    complianceMode,
    sqsQueueUrl: process.env.SQS_QUEUE_URL,
    sqsRegion: process.env.SQS_REGION ?? 'us-west-2',
    // OAuth (Supabase)
    oauthEnabled: process.env.OAUTH_ENABLED === 'true',
    oauthRegisterRateLimitPerHour,
    supabaseUrl: process.env.SUPABASE_URL ?? '',
    supabaseOAuthClientId: process.env.SUPABASE_OAUTH_CLIENT_ID ?? '',
    supabaseOAuthClientSecret: process.env.SUPABASE_OAUTH_CLIENT_SECRET ?? '',
    supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
    mcpBaseUrl: process.env.MCP_BASE_URL ?? 'https://mcp.browserless.io',
    publicBrowserlessUrl: process.env.BROWSERLESS_PUBLIC_URL || undefined,
    redisUrl: process.env.REDIS_URL || undefined,
    oauthAllowedRedirectUriPatterns,
    oauthRedirectPatternDiagnostics: { effectivePatterns, invalidEntries },
  };
}
