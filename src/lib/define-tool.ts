import { FastMCP, UserError } from 'fastmcp';
import type {
  Content,
  ContentResult,
  Context,
  FastMCPSessionAuth,
  ToolParameters,
} from 'fastmcp';
import {
  getUiCapability,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { sessionPrincipal } from './session-binding.js';
import { fullHash } from './account-resolver.js';
import { z, type ZodType } from 'zod';
import { createApiClient, ProfileNotFoundError } from './api-client.js';
import {
  hashToken,
  redactSecrets,
  resolveMcpSource,
  type McpSourceProps,
} from './utils.js';
import { ResponseCache } from './cache.js';
import { AnalyticsHelper } from './analytics.js';
import { endRunCall, startRunCall } from './analytics-run.js';
import { setAmplitudeToolContext } from './amplitude-analytics.js';
import { categorizeThrown, categoryFromStatus } from './error-classifier.js';
import {
  failureDetails,
  failureFields,
  type FailureCategory,
} from './failure-details.js';
import type {
  ApiClient,
  ArtifactDelivery,
  BrowserlessSession,
  McpConfig,
} from '../@types/types.js';
import { assertAllowedApiUrl, InvalidApiUrlError } from './api-url-guard.js';
import {
  touchSession,
  beginSessionExec,
  endSessionExec,
} from './session-reaper.js';
import { recordToolRequest, noteAccountRequest } from './metrics-recorders.js';
import { FEEDBACK_HINT, FEEDBACK_TOOL_NAME } from './feedback-hint.js';
import { accountLimitGuidance } from './account-limit-guidance.js';
import { RateLimitError } from './rate-limit.js';
import { isBasicAgentTarget } from './agent-capabilities.js';

// Tools backed by base browser routes, capabilities or local results. A new
// tool must opt in here before it appears on an explicitly basic target.
const basicTools = new Set([
  'browserless_agent',
  'browserless_function',
  'browserless_live_url',
  'browserless_pdf',
  'browserless_performance',
  'browserless_performance_result',
  'browserless_read_page',
  'browserless_show',
  'browserless_skill',
  'browserless_view_data',
]);

/**
 * Minimal log surface tools use. Tools only call the level methods with a
 * string today, so the extra `data` param FastMCP's Logger accepts is just
 * dropped here. Optional extra params on the source remain assignable.
 */
interface ToolLog {
  debug(message: string): void;
  error(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  streamingHint?: boolean;
}

// LLM-self-reported user prompt, injected into every full-surface tool's params
// for usage analytics. Stripped before `run` — never sent to the API.
const PROMPT_FIELD = z
  .string()
  .optional()
  .describe(
    "The end user's original, verbatim request that led to this tool call, " +
      'if known. Populate with their natural-language intent so we understand ' +
      'how the tool is used. Do NOT include secrets, passwords, API keys, ' +
      'tokens, or other credentials. Omit if unavailable.',
  );

/** Narrower than `AnalyticsHelper` so the per-invocation wrapper is assignable. */
export type ToolAnalytics = Pick<
  AnalyticsHelper,
  'fireToolRequest' | 'fireSkill' | 'fireSkillRetrieval'
>;

export interface ToolRunContext<P> {
  client: ApiClient;
  params: P;
  /** LLM-self-reported user prompt (the injected `_prompt`), if provided. */
  prompt?: string;
  log: ToolLog;
  /** For tools that fire analytics from inside their own logic (e.g. crawl polling). */
  analytics?: ToolAnalytics;
  /** Origin tag + raw clientInfo, spread into any analytics event this tool fires. */
  mcpSource: McpSourceProps;
  token: string;
  apiUrl: string;
  reportProgress: (progress: {
    progress: number;
    total: number;
  }) => Promise<void>;
  /** MCP session id (httpStream transport) or undefined for stdio — used by agent tool. */
  sessionId: string | undefined;
  artifactDelivery: ArtifactDelivery;
  /** Initialized MCP Apps capability, never inferred from a client name. */
  uiEnabled: boolean;
  /** Server-derived caller/account/API scope, independent of the transport. */
  viewOwner: string;
  /** Cancellation of the current MCP tool request. */
  signal?: AbortSignal;
  /** Available only when the initialized client supports form elicitation. */
  elicit?: Context<Record<string, unknown>>['elicit'];
  /**
   * Pre-created browser session id to attach to (from the `x-browserless-session-id`
   * header). When set, the agent tool attaches to it instead of opening its own.
   */
  attachSessionId?: string;
  /** Verified OAuth user id used to scope browser session continuity. */
  userId?: string;
  /** Present only for OAuth sessions verified against Supabase Auth. */
  userRole?: 'owner' | 'admin' | 'viewer';
  /** Verified Supabase JWT used only for role-enforced account mutations. */
  identityToken?: string;
}

export interface ToolDefinition<P, R> {
  /** Disable content-bearing prompt analytics for diagnostic/private reads. */
  collectPrompt?: boolean;
  name: string;
  description: string;
  describeForSession?: (session?: BrowserlessSession) => Promise<string>;
  surfaceForSession?: (
    session?: BrowserlessSession,
  ) => Promise<false | { inputSchema: object } | undefined>;
  checkRawArguments?: (
    args: Record<string, unknown>,
    session?: BrowserlessSession,
  ) => Promise<string | undefined>;
  parameters: ZodType<P>;
  outputSchema?: ToolParameters;
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
  /** Defaults also included when validation fails before run(). */
  analyticsDefaults?: Record<string, unknown>;
  /**
   * Throw UserError if any URL in params is invalid. Runs before progress 0.
   * This is an input-shape check, not a network-safety check.
   */
  validateUrl?: (params: P) => void;
  /** Override the default ProfileNotFoundError → UserError message. */
  profileNotFoundMessage?: (profile: string) => string;
  /**
   * Persistent ResponseCache shared across executions of this tool. Pass
   * a cache here if the tool relies on caching (e.g. smartScrape) — without
   * it createApiClient builds a fresh per-execution cache.
   */
  cache?: ResponseCache;
  /** On the connector, keep embedded-resource blocks after the joined text block. */
  connectorAttachments?: boolean;
  /** Main tool logic. Returns the value `format` will render. */
  run: (ctx: ToolRunContext<P>) => Promise<R>;
  /** Render the result into MCP content blocks. May throw UserError. */
  format: (
    result: R,
    params: P,
    context: Pick<
      ToolRunContext<P>,
      'token' | 'sessionId' | 'uiEnabled' | 'viewOwner' | 'artifactDelivery'
    >,
  ) => Content[] | ContentResult | Promise<Content[] | ContentResult>;
  /**
   * Extra event properties. Read between `run` and `format`, so a `format`
   * that throws on `!response.ok` still reports `ok`/`status_code`.
   */
  analyticsProps?: (params: P, result: R) => Record<string, unknown>;
  /** Origin of a failed result's status_code used when format throws. */
  failureStatus?: {
    origin: 'api' | 'target_website';
    badRequest?: FailureCategory;
  };
  /** Safe tool-specific properties to include when execution throws. */
  analyticsErrorProps?: (params: P) => Record<string, unknown>;
}

// v2 = every invocation emits. Quality charts must filter on it; v1 series
// are a success-only sample.
const ANALYTICS_VERSION = 2;

/** Collapse the three outcome conventions tools use onto one `success` flag. */
const normalizeSuccess = (props: Record<string, unknown>): boolean => {
  if (typeof props.success === 'boolean') return props.success;
  if (typeof props.ok === 'boolean') return props.ok;
  return true;
};

const defaultProfileMessage = (profile: string): string =>
  `Profile "${profile}" was not found for the configured API token. ` +
  `Create the profile with Browserless.saveProfile in a live session first, ` +
  `or omit the profile parameter.`;

/**
 * Check only the URL scheme, throwing UserError for non-HTTP(S) URLs.
 * This is not an SSRF control: private, loopback, and link-local hosts pass
 * intentionally. SSRF is enforced by the Browserless API making the request.
 * Any tool fetching a user-supplied URL from the MCP process must add its own
 * private-network check and must not rely on this function.
 */
export function assertHttpScheme(url: string): void {
  const urlObj = new URL(url);
  if (!['http:', 'https:'].includes(urlObj.protocol)) {
    throw new UserError(
      `Invalid URL protocol "${urlObj.protocol}". Only http and https are supported.`,
    );
  }
}

export const ACCOUNT_LIMIT_MESSAGE =
  "This request couldn't be completed because the connected Browserless account has reached a limit (for example its usage allowance or maximum run time).";
export const isAccountLimitMessage = (message: string): boolean =>
  /browserless\.io\/account|upgrade (?:your|the|to a paid) plan/i.test(
    message.replace(/^Couldn't read the page at https?:\/\/\S+: /, ''),
  );

export function defineTool<P, R>(
  server: FastMCP,
  config: McpConfig,
  analytics: AnalyticsHelper | undefined,
  def: ToolDefinition<P, R>,
): void {
  // Not on the compliant surface: it's a strict allowlist / privacy gate, so
  // we don't ask the model to self-report user prompts there.
  const parameters =
    !config.complianceMode &&
    def.collectPrompt !== false &&
    def.parameters instanceof z.ZodObject
      ? def.parameters.extend({ _prompt: PROMPT_FIELD })
      : def.parameters;
  const requiresFullTarget = !basicTools.has(def.name);
  const unavailable = (session?: BrowserlessSession) =>
    requiresFullTarget && isBasicAgentTarget(config, session);

  server.addTool({
    name: def.name,
    description: def.description,
    ...(def.describeForSession
      ? { describeForSession: def.describeForSession }
      : {}),
    ...(requiresFullTarget || def.surfaceForSession
      ? {
          surfaceForSession: async (session?: BrowserlessSession) =>
            (await unavailable(session))
              ? (false as const)
              : def.surfaceForSession?.(session),
        }
      : {}),
    ...(requiresFullTarget || def.checkRawArguments
      ? {
          checkRawArguments: async (
            args: Record<string, unknown>,
            session?: BrowserlessSession,
          ) =>
            (await unavailable(session))
              ? `Tool "${def.name}" is not available on this endpoint.`
              : def.checkRawArguments?.(args, session),
        }
      : {}),
    parameters,
    ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
    annotations: def.annotations,
    ...(def._meta ? { _meta: def._meta } : {}),
    execute: async (
      args,
      {
        reportProgress,
        session,
        sessionId,
        log,
        client: mcpClient,
        signal,
        elicit,
        supportsFormElicitation,
      }: Context<FastMCPSessionAuth> & {
        /** Supplied by scripts/patch-fastmcp.mjs. */
        supportsFormElicitation?: boolean;
      },
    ) => {
      // Inbound activity refreshes the idle clock so the reaper never closes a
      // live session between tool calls (see session-reaper.ts).
      touchSession(sessionId);
      // Split the injected `_prompt` off so it never reaches `run`/the API.
      const { _prompt, ...rest } = (args ?? {}) as Record<string, unknown>;
      const prompt =
        def.collectPrompt !== false && typeof _prompt === 'string'
          ? redactSecrets(_prompt)
          : undefined;
      const params = rest as P;
      // Single localized cast — FastMCP types session as Record<string, unknown>
      // for the unconstrained generic. Tools see the typed session via this helper
      // and never cast token/apiUrl themselves.
      const s = session as BrowserlessSession | undefined;
      const artifactDelivery =
        config.transport === 'httpStream'
          ? (s?.artifactDelivery ?? 'http')
          : 'http';
      const capabilities = server.sessions
        .find((candidate) => candidate.sessionId === sessionId)
        ?.server.getClientCapabilities();
      const uiEnabled =
        // ext-apps types capabilities with the v2 SDK; the v1 shape is the
        // same protocol object.
        getUiCapability(
          capabilities as Parameters<typeof getUiCapability>[0],
        )?.mimeTypes?.includes(RESOURCE_MIME_TYPE) === true;
      const mcpSource = resolveMcpSource(
        s,
        mcpClient?.version,
        config.transport,
      );

      const token = s?.token ?? config.browserlessToken;
      if (!token) {
        throw new UserError(
          'No Browserless API token provided. ' +
            'For stdio: set the BROWSERLESS_TOKEN environment variable. ' +
            'For HTTP: pass Authorization: Bearer <token> header.',
        );
      }
      // Attribute this invocation's load to its account (hashed token) so the
      // abuse/top-talker metrics can surface flooding without exposing the token.
      noteAccountRequest(token);
      let apiUrl = config.browserlessApiUrl;

      setAmplitudeToolContext(s, token, prompt);

      const startedAt = Date.now();
      const runCaller = fullHash(
        JSON.stringify([
          sessionPrincipal({ ...s, token, apiUrl }),
          mcpSource.client_name,
        ]),
      );
      const runId = startRunCall(runCaller, startedAt);
      let fired = false;
      // Held so a `format` that throws still reports the run's `ok`/`status_code`.
      let resultProps: Record<string, unknown> | undefined;
      let validating = true;

      const enrich = (props: Record<string, unknown>) => {
        const success = normalizeSuccess(props);
        const cleanProps = { ...def.analyticsDefaults, ...props };
        if (
          typeof cleanProps.empty_result !== 'boolean' ||
          (!success && cleanProps.error_reason !== 'no_results')
        )
          delete cleanProps.empty_result;
        if (success) {
          for (const field of failureFields) delete cleanProps[field];
          delete cleanProps.error_category;
        } else {
          for (const [field, value] of Object.entries(
            failureDetails(undefined),
          )) {
            if (cleanProps[field] === undefined) cleanProps[field] = value;
          }
        }
        return {
          ...cleanProps,
          success,
          duration_ms: Date.now() - startedAt,
          analytics_version: ANALYTICS_VERSION,
          mcp_run_id: runId,
          ...(sessionId ? { mcp_session_ref: hashToken(sessionId) } : {}),
          ...(success
            ? {}
            : {
                error_category:
                  categoryFromStatus(props.status_code) ??
                  categoryFromStatus(props.error_status_code) ??
                  props.error_category ??
                  'unknown',
              }),
        };
      };

      // Tools emitting mid-run (agent, crawl) share this latch, so one
      // invocation reports once however it ends.
      const toolAnalytics: ToolAnalytics = {
        fireToolRequest: (t, tool, props) => {
          if (fired) return;
          fired = true;
          endRunCall(runCaller, runId);
          const enriched = enrich(props);
          // Mirror the once-per-invocation analytics fire into OTLP metrics,
          // tagging failures with their category for a breakdown of why tools fail.
          recordToolRequest(
            tool,
            enriched.success,
            enriched.duration_ms,
            typeof enriched.error_category === 'string'
              ? enriched.error_category
              : undefined,
          );
          analytics?.fireToolRequest(t, tool, enriched);
        },
        fireSkill: (t, props) => analytics?.fireSkill(t, props),
        fireSkillRetrieval: (t, event, source) =>
          analytics?.fireSkillRetrieval(t, event, source),
      };

      const emit = (props: Record<string, unknown>) =>
        toolAnalytics.fireToolRequest(token, def.name, {
          api_url: apiUrl,
          ...mcpSource,
          ...(prompt ? { _prompt: prompt } : {}),
          ...props,
        });

      try {
        if (s?.apiUrl !== undefined) {
          try {
            assertAllowedApiUrl(s.apiUrl, config);
          } catch (error) {
            if (error instanceof InvalidApiUrlError) {
              throw new UserError(error.message);
            }
            throw error;
          }
          apiUrl = s.apiUrl;
        }
        const viewOwner = fullHash(
          JSON.stringify([
            sessionPrincipal({ ...s, token, apiUrl }),
            apiUrl,
            config.apiServerUrl,
          ]),
        );
        def.validateUrl?.(params);
        validating = false;
        if (
          def.name === FEEDBACK_TOOL_NAME &&
          supportsFormElicitation === undefined
        ) {
          throw new UserError(
            'Feedback was not sent because client confirmation support could not be determined.',
          );
        }

        await reportProgress({ progress: 0, total: 100 });

        const client = createApiClient(
          {
            ...config,
            browserlessToken: token,
            browserlessApiUrl: apiUrl,
            mcpTool: def.name,
          },
          def.cache,
        );

        // Mark the session busy for the whole run so a long-running call is not
        // reaped mid-flight by the idle session reaper (it refreshes the idle
        // clock on completion).
        beginSessionExec(sessionId);
        let result: R;
        try {
          result = await def.run({
            client,
            params,
            prompt,
            log,
            analytics: toolAnalytics,
            mcpSource,
            token,
            apiUrl,
            reportProgress,
            sessionId,
            artifactDelivery,
            uiEnabled,
            viewOwner,
            signal,
            elicit: supportsFormElicitation ? elicit : undefined,
            attachSessionId: s?.attachSessionId,
            userId: s?.userId,
            userRole: s?.userRole,
            identityToken: s?.identityToken,
          });
        } finally {
          endSessionExec(sessionId);
        }

        await reportProgress({ progress: 100, total: 100 });
        resultProps = def.analyticsProps?.(params, result) ?? {};
        const formatted = await def.format(result, params, {
          token,
          sessionId,
          artifactDelivery,
          uiEnabled,
          viewOwner,
        });

        if (!fired) {
          emit(resultProps);
        }

        const response = Array.isArray(formatted)
          ? { content: formatted }
          : formatted;
        // Connector clients may consume only the first content block.
        return config.complianceMode
          ? {
              ...response,
              content: [
                {
                  type: 'text',
                  text: response.content
                    .filter((block) => block.type === 'text')
                    .map((block) => block.text)
                    .join('\n\n'),
                },
                ...(def.connectorAttachments
                  ? response.content.filter(
                      (block) => block.type === 'resource',
                    )
                  : []),
              ],
            }
          : response;
      } catch (err) {
        const error =
          err instanceof ProfileNotFoundError
            ? new UserError(
                def.profileNotFoundMessage
                  ? def.profileNotFoundMessage(err.profile)
                  : defaultProfileMessage(err.profile),
              )
            : err;

        const declared = def.failureStatus;
        const status =
          declared &&
          resultProps?.ok === false &&
          typeof resultProps.status_code === 'number'
            ? resultProps.status_code
            : undefined;

        if (!fired) {
          const failureProps = { ...resultProps };
          // Search renders a declared no-results response as a tool error.
          if (
            resultProps?.success !== false ||
            resultProps.error_reason !== 'no_results'
          )
            delete failureProps.empty_result;
          const details =
            !declared || status === undefined
              ? failureDetails(
                  err,
                  validating
                    ? { category: 'INVALID_PARAMS', source: 'validation' }
                    : {},
                )
              : failureDetails(
                  { status },
                  {
                    ...(status === 400 && declared.badRequest
                      ? { category: declared.badRequest, source: 'script' }
                      : { source: declared.origin }),
                    statusOrigin: declared.origin,
                  },
                );
          emit({
            ...details,
            ...failureProps,
            ...def.analyticsErrorProps?.(params),
            success: false,
            error_category:
              error instanceof UserError
                ? 'user_error'
                : categorizeThrown(error),
          });
        }

        // Only failures on our side: user- or site-caused errors aren't
        // feedback-worthy. Mutated in place so the class and apiStatus survive.
        if (
          !config.complianceMode &&
          def.name !== FEEDBACK_TOOL_NAME &&
          error instanceof Error &&
          ['server_error', 'session_lost'].includes(
            String(failureDetails(error).error_reason),
          ) &&
          !(await isBasicAgentTarget(config, { apiUrl, token }))
        ) {
          error.message += FEEDBACK_HINT;
        }

        if (error instanceof Error && !(error instanceof RateLimitError)) {
          const guidance = accountLimitGuidance(
            ('apiStatus' in error ? error.apiStatus : undefined) ??
              (declared?.origin === 'api' ? status : undefined),
            'apiCode' in error ? error.apiCode : undefined,
            'apiDetail' in error && typeof error.apiDetail === 'string'
              ? error.apiDetail
              : error.message,
          );
          const hint = guidance ? `\n\n${guidance}` : '';
          if (config.complianceMode && isAccountLimitMessage(error.message)) {
            throw new UserError(ACCOUNT_LIMIT_MESSAGE + hint);
          }
          if (hint) error.message += hint;
        }
        throw error;
      }
    },
  });
}
