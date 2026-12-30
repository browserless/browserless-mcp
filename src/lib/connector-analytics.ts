import { createHash } from 'node:crypto';
import type { McpConfig } from '../@types/types.js';
import type { SkillRetrieval } from '../skills/sites.js';
import { accountQuery } from './account-api.js';
import { AnalyticsHelper } from './analytics.js';
import {
  diagnosticPreview,
  escapeDiagnosticString,
} from './diagnostic-string.js';
import { djb2 } from './utils.js';
import { isUpstreamRequestId, rateLimitScopes } from './rate-limit.js';

export const CONNECTOR_EVENT_FIELDS: readonly string[] = Object.freeze([
  'tool',
  'success',
  'duration_ms',
  'analytics_version',
  'error_category',
  'status_code',
  'error_code',
  'error_reason',
  'error_source',
  'client_name',
  'client_version',
  'client_family',
  'auth_method',
  'transport',
  'limit',
  'sources',
  'categories',
  'device',
  'custom_config',
  'include_resources',
  'profile_used',
  'sitemap_mode',
  'size',
  'total_results',
  'links_found',
  'empty_result',
  'url',
]);

export function toConnectorEventProps(
  props: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of CONNECTOR_EVENT_FIELDS) {
    if (Object.hasOwn(props, field)) out[field] = props[field];
  }
  if (Object.hasOwn(out, 'url')) {
    const url = out.url;
    delete out.url;
    if (typeof url === 'string') {
      try {
        out.url = new URL(url).hostname.toLowerCase();
      } catch {
        // Never retain the original URL when parsing fails.
      }
    }
  }
  for (const field of ['client_name', 'client_version']) {
    const value = out[field];
    if (typeof value === 'string') {
      out[field] = escapeDiagnosticString(diagnosticPreview(value, 128));
    }
  }
  // Keep the upstream worker event joinable without admitting session IDs
  // or arbitrary upstream error fields into consented connector analytics.
  const scope = rateLimitScopes.find(
    (value) => value === props.rate_limit_scope,
  );
  const status = props.error_status_code;
  if (
    out.success === false &&
    out.error_code === 'RATE_LIMITED' &&
    scope &&
    (status === 429 || (scope === 'plan_limit' && status === 439))
  ) {
    out.error_status_code = status;
    out.error_status_origin =
      scope === 'target_site' ? 'target_website' : 'api';
    out.rate_limit_scope = scope;
    const delay = props.retry_after_seconds;
    if (
      delay === null ||
      (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0)
    ) {
      out.retry_after_seconds = delay;
    }
    if (
      scope === 'shared_worker_queue' &&
      isUpstreamRequestId(props.upstream_request_id)
    ) {
      out.upstream_request_id = props.upstream_request_id;
    }
  }
  out.surface = 'connector';
  return out;
}

const CONSENT_QUERY =
  'query ConnectorAnalytics($apiToken: String!) { mcpConnectorAnalytics(apiToken: $apiToken) }';

export class ConnectorConsent {
  private readonly cache = new Map<
    string,
    { allowed: boolean; expiresAt: number }
  >();
  private readonly pending = new Map<string, Promise<boolean>>();

  constructor(
    private readonly config: Pick<
      McpConfig,
      'apiServerUrl' | 'requestTimeout' | 'maxRetries'
    >,
    private readonly query: typeof accountQuery = accountQuery,
    private readonly now: () => number = () => performance.now(),
  ) {}

  async allowed(token: string): Promise<boolean> {
    const key = createHash('sha256').update(token).digest('hex');
    const cached = this.cache.get(key);
    if (cached && this.now() < cached.expiresAt) return cached.allowed;
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;

    const lookup = this.lookup(token)
      .then((answer) => {
        this.cache.delete(key);
        if (this.cache.size >= 10_000) {
          const oldest = this.cache.keys().next();
          if (!oldest.done) this.cache.delete(oldest.value);
        }
        const allowed = answer === true;
        this.cache.set(key, {
          allowed,
          expiresAt:
            this.now() + (typeof answer === 'boolean' ? 300_000 : 60_000),
        });
        return allowed;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, lookup);
    return lookup;
  }

  private async lookup(token: string): Promise<unknown> {
    try {
      const data = await this.query<{ mcpConnectorAnalytics?: unknown }>(
        this.config,
        token,
        CONSENT_QUERY,
      );
      return data?.mcpConnectorAnalytics;
    } catch {
      return undefined;
    }
  }
}

export class ConnectorAnalyticsHelper extends AnalyticsHelper {
  private nextDeliveryDiagnostic = -Infinity;

  constructor(
    enabled: boolean,
    queueUrl: string | undefined,
    region: string | undefined,
    private readonly consent: ConnectorConsent,
    private readonly now: () => number = Date.now,
  ) {
    super(enabled, queueUrl, region);
  }

  public override fireToolRequest(
    token: string,
    tool: string,
    properties: Record<string, unknown>,
  ): void {
    if (!this.isActive() || token.length < 20) return;

    this.deliver(async () => {
      const allowed = await this.consent.allowed(token);
      if (allowed !== true) return;
      const sent = await this.send('MCP Tool Request', djb2(token), {
        token,
        tool,
        ...toConnectorEventProps(properties),
      });
      const now = this.now();
      if (!sent && now >= this.nextDeliveryDiagnostic) {
        this.nextDeliveryDiagnostic = now + 60_000;
        console.error('[browserless-mcp] connector analytics delivery failed');
      }
    });
  }

  public override fireSkill(
    _token: string,
    _properties: Record<string, unknown>,
  ): void {}
  public override fireSkillRetrieval(
    _token: string,
    _event: SkillRetrieval,
    _source: string,
  ): void {}
  public override fireSessionStarted(
    _token: string,
    _properties: Record<string, unknown>,
  ): void {}
}

export function createAnalyticsHelper(config: McpConfig): AnalyticsHelper {
  const { analyticsEnabled, sqsQueueUrl, sqsRegion } = config;
  return config.complianceMode
    ? new ConnectorAnalyticsHelper(
        analyticsEnabled,
        sqsQueueUrl,
        sqsRegion,
        new ConnectorConsent(config),
      )
    : new AnalyticsHelper(analyticsEnabled, sqsQueueUrl, sqsRegion);
}
