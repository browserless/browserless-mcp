import type { z } from 'zod';
import type WebSocket from 'ws';
import type {
  ScrapeActionSchema,
  ScrapeFormatSchema,
  SmartScraperParamsSchema,
  SmartScraperResponseSchema,
} from '../tools/smartscraper.js';
import type { FunctionParamsSchema } from '../tools/function.js';
import type { ExportParamsSchema } from '../tools/export.js';
import type {
  SearchSourceSchema,
  SearchCategorySchema,
  TimeBasedOptionsSchema,
  SearchParamsSchema,
} from '../tools/search.js';
import type { SitemapModeSchema, MapParamsSchema } from '../tools/map.js';
import type { ListProfilesParamsSchema } from '../tools/profiles.js';
import type {
  LighthouseCategorySchema,
  LighthouseDeviceSchema,
  PerformanceParamsSchema,
} from '../tools/performance.js';
import type {
  CrawlStatusSchema,
  PageStatusSchema,
  CrawlSitemapModeSchema,
  CrawlFormatSchema,
  CrawlParamsSchema,
} from '../tools/crawl.js';
import type { AgentParamsSchema } from '../tools/agent.js';
import type { CreateProfileParams } from '../tools/schemas.js';
import type {
  PersonaOptionsSchema,
  ProxyOptionsSchema,
} from '../lib/agent-client.js';
import type { AuthMethod, McpTransport } from '../lib/attribution.js';

/* ------------------------------------------------------------------ */
/*  Session & auth                                                     */
/* ------------------------------------------------------------------ */

export type ArtifactDelivery = 'http' | 'mcp-resource';

export interface BrowserlessSession extends Record<string, unknown> {
  token: string;
  apiUrl: string;
  /** Explicit connection preference, not a capability or authorization grant. */
  artifactDelivery?: 'mcp-resource';
  /**
   * A pre-created browser session id to ATTACH to (via /chromium/agent?sessionId),
   * threaded by the caller through the `x-browserless-session-id` header. Used by
   * the autologin runner, which does POST /profile itself and hands the agent the
   * resulting id instead of letting the model open a `createProfile` session.
   */
  attachSessionId?: string;
  /** Verified account id for OAuth/Supabase-authenticated sessions. */
  accountId?: string;
  /** Verified Supabase user id used to scope browser session continuity. */
  userId?: string;
  /** Authoritative Browserless account role from the verified Supabase user. */
  userRole?: 'owner' | 'admin' | 'viewer';
  /** Verified Supabase JWT retained only for role-enforced account mutations. */
  identityToken?: string;
  /** Origin tag from the `x-browserless-mcp-source` header; see resolveMcpSource. */
  source?: string;
  /** How the HTTP session's token was obtained. */
  authMethod?: AuthMethod;
  /** HTTP endpoint the session was created on. */
  transport?: McpTransport;
  /** Sanitized user-agent header (at most 200 characters). */
  userAgent?: string;
}

export interface SupabaseJwtPayload {
  id?: string;
  sub?: string;
  email?: string;
  app_metadata?: {
    accountId?: string;
    role?: string;
  };
}

/* ------------------------------------------------------------------ */
/*  Config                                                             */
/* ------------------------------------------------------------------ */

export interface McpConfig {
  browserlessToken?: string;
  browserlessApiUrl: string;
  allowedApiUrlHosts?: string[];
  nativeFileAllowedHosts?: readonly string[];
  // Account API host — a DIFFERENT host from `browserlessApiUrl` (a browser
  // runtime). Never derive one from the other, nor let per-session URLs override.
  apiServerUrl?: string;
  transport: 'stdio' | 'httpStream';
  port: number;
  requestTimeout: number;
  // Falls back to `requestTimeout` when omitted.
  smartScrapeTimeout?: number;
  maxRetries: number;
  cacheTtlMs: number;
  analyticsEnabled: boolean;
  amplitudeApiKey?: string;
  // Required (not optional): the compliant surface is a security gate, so every
  // McpConfig must choose explicitly — an omitted field must not default to the
  // fuller/prohibited surface.
  // Named for the tool-surface policy it gates, deliberately NOT `webBotAuth`:
  // Web Bot Auth (the IETF HTTP-Message-Signatures bot-identity scheme) is a
  // separate, future mechanism — keeping the names distinct avoids a collision
  // when it lands.
  complianceMode: boolean;
  sqsQueueUrl?: string;
  sqsRegion: string;
  oauthEnabled: boolean;
  oauthRegisterRateLimitPerHour: number;
  supabaseUrl: string;
  supabaseOAuthClientId: string;
  supabaseOAuthClientSecret: string;
  supabaseServiceRoleKey: string;
  mcpBaseUrl: string;
  publicBrowserlessUrl?: string;
  redisUrl?: string;
  oauthAllowedRedirectUriPatterns: string[];
}

/* ------------------------------------------------------------------ */
/*  Analytics                                                          */
/* ------------------------------------------------------------------ */

export interface AnalyticsEvent {
  event_type: string;
  time: number;
  insert_id?: string;
  session_id?: number;
  event_properties: Record<string, unknown> & { token: string };
}

/* ------------------------------------------------------------------ */
/*  Retry                                                              */
/* ------------------------------------------------------------------ */

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs: number;
  shouldRetry?: (error: Error) => boolean;
  /** Optional override for the delay before the next retry (e.g. from Retry-After). */
  getDelayMs?: (error: Error, attempt: number) => number | undefined;
  /** Optional AbortSignal to cancel pending retry sleep immediately. */
  signal?: AbortSignal;
  /** Return false to give up instead of waiting this long for a retry. */
  shouldWait?: (delayMs: number) => boolean;
}

/* ------------------------------------------------------------------ */
/*  Agent protocol                                                     */
/* ------------------------------------------------------------------ */

export interface AgentMessage {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface AgentError {
  code?: string;
  message: string;
  retryable?: boolean;
  suggestion?: string;
  snapshot?: SnapshotResult;
}

export interface AgentResponse {
  id: number;
  result?: unknown;
  error?: AgentError;
}

export interface SnapshotElement {
  ref: number;
  role: string;
  name: string;
  selector: string;
  tag: string;
  autocomplete?: string;
  description?: string;
  text?: string;
  value?: string;
  type?: string;
  placeholder?: string;
  id?: string;
  href?: string;
  formAction?: string;
  formMethod?: string;
  intentHint?: 'destructive' | 'signout' | 'signin' | 'reset';
  disabled?: boolean;
  checked?: boolean;
  focused?: boolean;
  required?: boolean;
  ariaLabel?: string;
  frameId?: string;
  options?: string[];
}

export interface TabInfo {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
}

// for iframe handling
export interface FrameInfo {
  frameId: string;
  url: string;
  crossOrigin: boolean;
}

export interface SnapshotResult {
  url: string;
  title: string;
  elements: SnapshotElement[];
  time: number;
  tabs?: TabInfo[];
  activeTargetId?: string | null;
  detectedChallenges?: string[];
  frames?: FrameInfo[];
}

export interface ActiveSession {
  ws: WebSocket;
  msgId: number;
  // Creation identity fields are immutable. Token/user scope keys the handle;
  // browser configuration and integration binding are checked before reuse.
  readonly apiUrl: string;
  readonly token: string;
  readonly proxy?: ProxyOptions;
  /** Persona fixed when the underlying browser session is created. */
  readonly persona?: PersonaOptions;
  readonly profile?: string;
  // When set, this session was opened in profile-creation mode: the WS is bound
  // to a creation session from POST /profile rather than a fresh launch.
  readonly createProfile?: CreateProfileParams;
  // The creation session id returned by POST /profile. Reconnects attach to it
  // via /chromium/agent?sessionId rather than launching a new browser.
  creationSessionId?: string;
  // Base URL for /chromium/agent: the worker route POST /profile's `connect`
  // URL names (e.g. `<api>/e/<pin>`), since only that worker holds the
  // creation session. Defaults to apiUrl, which keeps keying the session.
  readonly attachApiUrl?: string;
  // Origin tag forwarded to the browser WS as `x-browserless-mcp-source` so the
  // server can attribute captured skills (mcp_client, cli_agent, …).
  readonly source?: string;
  readonly mcpTool?: string;
  // 1Password binding, re-sent on reconnect so loadSecret keeps its resolver
  // after a drop. Fixed for the handle and checked before reuse.
  readonly integrationId?: string;
  readonly allowedDomains?: string[];
  // Verified OAuth user identity. Accounts share API tokens, so this also feeds
  // the session-cache key and prevents cross-user handle reuse.
  readonly userId?: string;
  // Spoofed desktop OS for the stealth fingerprint (forwarded as ?emulationOs).
  // Re-sent on reconnect so the identity stays coherent after a drop.
  readonly os?: string;
  // Human-like cursor/pacing (forwarded as ?humanlike). Re-sent on reconnect.
  readonly humanlike?: boolean;
  // Recording capability for replacement browsers after an unexpected drop.
  // Fixed at browser creation; omitted follow-ups inherit the existing mode.
  readonly record?: boolean;
  // Handle the caller echoes back as `sessionId`. Feeds the session-cache key,
  // and is re-keyed in place when an orphaned browser is adopted.
  handle: string;
  readonly compliant: boolean;
  reconnecting?: Promise<WebSocket>;
  skillState: SkillFireState;
  repeatState: Map<string, number>;
  secretVisible: boolean;
  // Never cleared: once the browser may hold a sign-in (saved or new profile,
  // attached session, password integration, autologin, human handoff or
  // interactive live URL, secret commands, a credential-like `type`, Stripe
  // Link checkout), its files get no link that works without the API token.
  signedIn?: boolean;
  lastUsedAt: number;
  lastUrl?: string;
  // Last verified active-page URL for captures; independent of snapshot diffs.
  mediaPageUrl?: string;
  lastElements?: Map<string, SnapshotElement>;
  lastSnapshotElements?: SnapshotElement[];
  // Active tab the cache above belongs to; a change means re-baseline (new tab).
  lastActiveTargetId?: string | null;
  // Saved-login first-page check state; undefined on sessions without a profile.
  profileAuth?: ProfileAuthState;
  // Sanitized Stripe Link state only. Provider ids, tool output, selectors, and
  // payment data never enter the session cache.
  stripeLinkContinuation?: {
    checkoutId: string;
    allowedNextAction: 'resume' | 'report';
    validUntil: number;
  };
}

/* ------------------------------------------------------------------ */
/*  Error classifier                                                   */
/* ------------------------------------------------------------------ */

export type ErrorCategory =
  | 'SELECTOR_MISS'
  | 'SESSION_LOST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'SERVER_ERROR'
  | 'NAVIGATION_FAILED'
  | 'TIMEOUT'
  | 'INVALID_PARAMS'
  | 'UNKNOWN_METHOD'
  | 'SCRIPT_ERROR'
  | 'UNKNOWN';

/** Coarse outcome taxonomy on analytics events — routes failures to docs vs platform. */
export type AnalyticsErrorCategory =
  'user_error' | 'api_error' | 'timeout' | 'network' | 'unknown';

export interface ClassifiedError {
  category: ErrorCategory;
  code?: string;
  status?: number;
  recovery: string;
}

export interface ClassifyInput {
  err: AgentError | { code?: string; message: string; status?: number };
  cmd: { method: string; params: Record<string, unknown> };
}

/* ------------------------------------------------------------------ */
/*  Skills                                                             */
/* ------------------------------------------------------------------ */

export type SkillId =
  | 'shadow-dom'
  | 'cookie-consent'
  | 'modals'
  | 'captchas'
  | 'snapshot-misses'
  | 'dynamic-content'
  | 'screenshots'
  | 'tabs'
  | 'autonomous-login'
  | 'auth-profile'
  | 'profile-import'
  | 'file-transfers'
  | 'agentic-checkout'
  | 'vision-fallback'
  | 'autonomous-registration';

export interface DetectContext {
  snapshot?: SnapshotResult;
  error?: AgentError;
  cmd?: { method: string; params: Record<string, unknown> };
  resp?: unknown;
  apiUrl?: string;
  /** True when the active agent transport is Browserless-authenticated. */
  authenticated?: boolean;
}

export interface SkillFireState {
  fired: Map<SkillId, number>;
  cmdIndex: number;
  /** Hosts whose site-recipe pointer has already been surfaced this session. */
  sitesSurfaced: Set<string>;
}

/**
 * A single predicate evaluated against a DetectContext. Predicates compose
 * via Trigger (AND-clause) and SkillSpec.triggers (OR of AND-clauses).
 */
export type Predicate =
  | {
      kind: 'snapshot.has-element';
      roles?: string[];
      nameRegex?: RegExp;
      selectorPrefix?: string;
    }
  | { kind: 'snapshot.has-input-type'; type: string }
  | { kind: 'snapshot.url-match'; regex: RegExp }
  | { kind: 'snapshot.has-detected-challenge' }
  | { kind: 'snapshot.tabs-at-least'; count: number }
  | { kind: 'snapshot.element-cap-hit' }
  | { kind: 'snapshot.authenticated-payment-stage' }
  | { kind: 'error.code'; codes: string[] }
  | { kind: 'error.message-match'; regex: RegExp }
  | { kind: 'command.method'; methods: string[] }
  | { kind: 'command.method-not'; methods: string[] }
  | { kind: 'command.method-prefix'; prefix: string }
  | { kind: 'command.selector-not-deep' }
  | { kind: 'command.selector-deep' };

/** AND-clause: every predicate must match. */
export type Trigger = Predicate[];

export interface SkillSpec {
  id: SkillId;
  path: string;
  cloudOnly?: boolean;
  refireAfter?: number;
  /** Matching this clears the once-per-session latch for a future trigger. */
  resetTriggers?: Trigger[];
  /** OR of triggers; each trigger is an AND-clause of predicates. */
  triggers: Trigger[];
}

export interface Skill extends SkillSpec {
  body: string;
}

/* ------------------------------------------------------------------ */
/*  Zod-inferred parameter & response types                            */
/* ------------------------------------------------------------------ */

export type ScrapeFormat = z.infer<typeof ScrapeFormatSchema>;
export type SmartScraperParams = z.infer<typeof SmartScraperParamsSchema>;
export type SmartScraperResponse = z.infer<typeof SmartScraperResponseSchema>;
export type FunctionParams = z.infer<typeof FunctionParamsSchema>;
export type ExportParams = z.infer<typeof ExportParamsSchema>;
export type ProxyOptions = z.infer<typeof ProxyOptionsSchema>;
export type PersonaOptions = z.infer<typeof PersonaOptionsSchema>;
export type SearchSource = z.infer<typeof SearchSourceSchema>;
export type SearchCategory = z.infer<typeof SearchCategorySchema>;
export type TimeBasedOptions = z.infer<typeof TimeBasedOptionsSchema>;
export type SearchParams = z.infer<typeof SearchParamsSchema>;
export type SitemapMode = z.infer<typeof SitemapModeSchema>;
export type MapParams = z.infer<typeof MapParamsSchema>;
export type ListProfilesRequest = z.infer<typeof ListProfilesParamsSchema>;
export type LighthouseCategory = z.infer<typeof LighthouseCategorySchema>;
export type LighthouseDevice = z.infer<typeof LighthouseDeviceSchema>;
export type PerformanceParams = z.infer<typeof PerformanceParamsSchema>;
export type CrawlStatus = z.infer<typeof CrawlStatusSchema>;
export type PageStatus = z.infer<typeof PageStatusSchema>;
export type CrawlSitemapMode = z.infer<typeof CrawlSitemapModeSchema>;
export type CrawlFormat = z.infer<typeof CrawlFormatSchema>;
export type CrawlParams = z.infer<typeof CrawlParamsSchema>;
export type AgentParams = z.infer<typeof AgentParamsSchema>;

/* ------------------------------------------------------------------ */
/*  Generic HTTP response wrapper used by function / download / export */
/* ------------------------------------------------------------------ */

export interface GenericApiResult {
  /** Response body as text (may be base64-encoded for binary) */
  data: string;
  /** Content-Type header value */
  contentType: string;
  /** Content-Disposition header value, if any */
  contentDisposition: string | null;
  /** HTTP status code */
  statusCode: number;
  /** Whether the request succeeded (2xx) */
  ok: boolean;
  /** Size in bytes of the response body */
  size: number;
  /** Whether the data field is base64-encoded binary */
  isBinary: boolean;
}

/* ------------------------------------------------------------------ */
/*  Search                                                             */
/* ------------------------------------------------------------------ */

export interface SearchResultBase {
  title: string;
  url: string;
  description: string;
  position?: number;
}

export interface ScrapedContent {
  markdown?: string;
  html?: string;
  links?: string[];
  screenshot?: string;
  metadata?: {
    statusCode: number | null;
    strategy?: string;
    error?: string;
  };
}

export interface WebSearchResult extends SearchResultBase, ScrapedContent {}

export interface NewsSearchResult extends WebSearchResult {
  date?: string;
  imageUrl?: string;
}

export interface ImageSearchResult {
  title?: string;
  imageUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
  url?: string;
  position?: number;
}

export interface SearchResponseData {
  web?: WebSearchResult[];
  news?: NewsSearchResult[];
  images?: ImageSearchResult[];
}

export interface SearchResponse {
  success: boolean;
  data: SearchResponseData;
  totalResults: number;
  error?: string;
  /** Machine-readable failure cause; also set on partial successful results. */
  errorCode?: 'upstream_timeout' | 'upstream_unavailable' | 'no_results';
  unresponsiveEngines?: { engine: string; reason?: string }[];
}

/* ------------------------------------------------------------------ */
/*  Map                                                                */
/* ------------------------------------------------------------------ */

export interface MapLink {
  url: string;
  title?: string;
  description?: string;
}

export interface MapCoverage {
  sitemapUrls: number | null;
  pagesScanned: string[];
  timedOut: boolean;
}

export interface MapResponse {
  success: boolean;
  links?: MapLink[];
  coverage?: MapCoverage;
  error?: string;
}

/* ------------------------------------------------------------------ */
/*  Performance                                                        */
/* ------------------------------------------------------------------ */

export interface PerformanceResponse {
  data: Record<string, unknown>;
  type: string;
}

/* ------------------------------------------------------------------ */
/*  Crawl                                                              */
/* ------------------------------------------------------------------ */

export interface CrawlStartResponse {
  success: boolean;
  id: string;
  url: string;
  error?: string;
  apiStatus?: number;
  code?: string;
}

export interface CrawlPageMetadata {
  title: string | null;
  description: string | null;
  language: string | null;
  scrapedAt: string | null;
  sourceURL: string;
  statusCode: number | null;
  error: string | null;
}

export interface CrawlPageResult {
  status: PageStatus;
  contentUrl: string | null;
  metadata: CrawlPageMetadata;
}

export interface CrawlStatusResponse {
  status: CrawlStatus;
  total: number;
  completed: number;
  failed: number;
  expiresAt: string | null;
  next: string | null;
  data: CrawlPageResult[];
}

/* ------------------------------------------------------------------ */
/*  API client requests, results, and interface                        */
/* ------------------------------------------------------------------ */

export type ScrapeAction = z.infer<typeof ScrapeActionSchema>;

export interface SmartScrapeRequest {
  url: string;
  formats?: ScrapeFormat[];
  jsonOptions?: { schema?: Record<string, unknown>; prompt?: string };
  timeout?: number;
  profile?: string;
  onlyMainContent?: boolean;
  includeTags?: string[];
  excludeTags?: string[];
  headers?: Record<string, string>;
  waitFor?: number;
  actions?: ScrapeAction[];
  location?: { country?: string };
  maxAge?: number;
}

export type SmartScrapeResult = SmartScraperResponse & { cacheHit: boolean };

export interface FunctionRequest {
  code: string;
  context?: Record<string, unknown>;
  timeout?: number;
  profile?: string;
}

export interface DownloadRequest {
  code: string;
  context?: Record<string, unknown>;
  timeout?: number;
  profile?: string;
}

export interface PdfRequest {
  url: string;
  format: 'letter' | 'a4';
  landscape: boolean;
  timeout?: number;
  blockConsentModals?: boolean;
}

export interface ScreenshotRequest {
  url: string;
  device: LighthouseDevice;
  fullPage: boolean;
  timeout?: number;
}

export interface ExportRequest {
  url: string;
  gotoOptions?: Record<string, unknown>;
  bestAttempt?: boolean;
  includeResources?: boolean;
  waitForTimeout?: number;
  timeout?: number;
  profile?: string;
}

export interface SearchRequest {
  query: string;
  limit?: number;
  lang?: string;
  country?: string;
  location?: string;
  tbs?: TimeBasedOptions;
  sources?: SearchSource[];
  categories?: SearchCategory[];
  scrapeOptions?: {
    formats?: string[];
    onlyMainContent?: boolean;
    includeTags?: string[];
    excludeTags?: string[];
  };
  timeout?: number;
}

export interface MapRequest {
  url: string;
  search?: string;
  limit?: number;
  sitemap?: SitemapMode;
  includeSubdomains?: boolean;
  ignoreQueryParameters?: boolean;
  timeout?: number;
}

export interface PerformanceRequest {
  url: string;
  categories?: LighthouseCategory[];
  device?: LighthouseDevice;
  config?: Record<string, unknown>;
  budgets?: Array<Record<string, unknown>>;
  timeout?: number;
  profile?: string;
}

export interface CrawlRequest {
  url: string;
  limit?: number;
  maxDepth?: number;
  maxRetries?: number;
  allowExternalLinks?: boolean;
  allowSubdomains?: boolean;
  sitemap?: CrawlSitemapMode;
  includePaths?: string[];
  excludePaths?: string[];
  delay?: number;
  scrapeOptions?: {
    formats?: CrawlFormat[];
    onlyMainContent?: boolean;
    includeTags?: string[];
    excludeTags?: string[];
    waitFor?: number;
    headers?: Record<string, string>;
    timeout?: number;
  };
  timeout?: number;
  profile?: string;
}

export interface CrawlCancelResponse {
  status: 'cancelled';
}

/** A single authentication profile as returned by `GET /profiles`. */
export interface ProfileSummary {
  id: string;
  name: string;
  cookieCount: number;
  originCount: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  stateUpdatedAt?: string | null;
  domainAuth?: Array<{
    domain: string;
    lastSignIn?: {
      outcome: 'authenticated' | 'login_required' | 'challenge';
      observedAt: string;
    } | null;
  }>;
}

export type StripeLinkAction = 'status' | 'connect' | 'disconnect';

export interface StripeLinkConnectionResponse {
  status: 'connected' | 'not_connected';
  authorization_url?: string;
  instruction: string;
}

export interface StripeLinkCheckoutMerchant {
  name: string;
  url: string;
}

export interface StripeLinkCheckoutCartLine {
  name: string;
  quantity: number;
  unit_amount_minor: number;
}

export interface StripeLinkCheckoutSelectors {
  number: string;
  cvc: string;
  expiry?: string;
  exp_month?: string;
  exp_year?: string;
  postal?: string;
  cardholder_name?: string;
  line1?: string;
  line2?: string;
  city?: string;
}

export type StripeLinkCheckoutRequest =
  | {
      action: 'create';
      browser_session_handle: string;
      merchant: StripeLinkCheckoutMerchant;
      amount_minor: number;
      currency: 'usd';
      cart: StripeLinkCheckoutCartLine[];
      selectors?: StripeLinkCheckoutSelectors;
    }
  | {
      action: 'resume' | 'cancel';
      browser_session_handle: string;
      checkout_id: string;
    }
  | {
      action: 'report';
      browser_session_handle: string;
      checkout_id: string;
      outcome: 'success' | 'blocked' | 'abandoned';
      tags?: string[];
      step?: string;
    };

export interface StripeLinkCheckoutResponse {
  status: string;
  approval_url?: string;
  action_url?: string;
  action_type?: string;
  action_resolution?:
    | 'auto_resume'
    | 'create_new_spend_request'
    | 'create_new_spend_request_after_completion';
  action_message?: string;
  instruction?: string;
  checkout_id?: string;
  _next?: {
    action: 'resume';
    checkout_id: string;
    valid_until: string;
  };
  last4?: string;
}

export interface LiveURLOptions {
  targetId?: string;
  mode?: 'follow' | 'tab';
  interactable?: boolean;
  timeout?: number;
  quality?: number;
  type?: 'jpeg' | 'png';
  resizable?: boolean;
  showBrowserInterface?: boolean;
  instructions?:
    | string
    | {
        layout?: 'modal' | 'panel';
        format?: 'text' | 'markdown';
        title?: string;
        summary?: string;
        steps?: string[];
        currentStep?: number;
      };
  instructionsTitle?: string;
  steps?: string[];
  currentStep?: number;
  doneLabel?: string;
  failLabel?: string;
  requesterName?: string;
  instructionsFormat?: 'text' | 'markdown';
}

export interface LiveURLCreated {
  liveURL: string;
  liveURLId: string;
  timeout?: number;
  browserExpiresAt?: number | null;
  targetId?: string;
}

export interface BrowserPage {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
  browserContextId: string;
  liveURL?: string;
  liveURLId?: string;
  interactable?: boolean;
}

export interface BrowserPages {
  pages: BrowserPage[];
}

export interface LiveURLState {
  status: 'open' | 'expired' | 'closed';
  reason:
    | 'timeout'
    | 'closed'
    | 'viewerDisconnected'
    | 'userDone'
    | 'userFailed'
    | null;
  interactable: boolean;
  viewerCount: number;
  expiresAt: number;
}

export interface ApiClient {
  listPages(browserId: string, mint?: boolean): Promise<BrowserPages>;
  getBrowserIdForTarget(targetId: string): Promise<string | undefined>;
  createLiveURL(
    browserId: string,
    options: LiveURLOptions,
  ): Promise<LiveURLCreated>;
  getLiveURL(browserId: string, liveURLId: string): Promise<LiveURLState>;
  closeLiveURL(browserId: string, liveURLId: string): Promise<void>;
  smartScrape(
    params: SmartScrapeRequest,
    signal?: AbortSignal,
  ): Promise<SmartScrapeResult>;
  runFunction(params: FunctionRequest): Promise<GenericApiResult>;
  download(params: DownloadRequest): Promise<GenericApiResult>;
  exportPage(
    params: ExportRequest,
    signal?: AbortSignal,
  ): Promise<GenericApiResult>;
  pdf(params: PdfRequest): Promise<GenericApiResult>;
  screenshot(params: ScreenshotRequest): Promise<GenericApiResult>;
  search(params: SearchRequest, signal?: AbortSignal): Promise<SearchResponse>;
  map(params: MapRequest): Promise<MapResponse>;
  performance(
    params: PerformanceRequest,
    signal?: AbortSignal,
  ): Promise<PerformanceResponse>;
  crawl(params: CrawlRequest): Promise<CrawlStartResponse>;
  getCrawl(crawlId: string, skip?: number): Promise<CrawlStatusResponse>;
  cancelCrawl(crawlId: string): Promise<CrawlCancelResponse>;
  getAgentRun(runId: string): Promise<unknown>;
  listAgentRuns(params: {
    limit?: number;
    cursor?: string;
    status?: string;
  }): Promise<unknown>;
  listProfiles(params?: ListProfilesRequest): Promise<ProfileSummary[]>;
  stripeLinkConnection(
    action: StripeLinkAction,
    identityToken?: string,
  ): Promise<StripeLinkConnectionResponse>;
  getStatus(): Promise<{ ok: boolean; message: string }>;
}

export interface ProfileAuthState {
  pendingHosts: Set<string>;
  reportedHosts: Set<string>;
  targetHosts: Map<string, string>;
  activeTargetId?: string | null;
  activeHost?: string;
  /** The browser recommended saving the profile and no save has worked since. */
  saveDue?: boolean;
}
