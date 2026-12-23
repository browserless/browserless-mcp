import {
  SQSClient,
  SendMessageBatchCommand,
  type SendMessageBatchRequestEntry,
} from '@aws-sdk/client-sqs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { djb2 } from './utils.js';
import { trackAmplitudeEvent } from './amplitude-analytics.js';
import { exportLogRecord } from './otlp-log.js';
import type { AnalyticsEvent } from '../@types/types.js';
import type { SkillRetrieval } from '../skills/sites.js';
import {
  retrievalSchema,
  skillSource,
  logSkillEvent,
  skillDeliveryFailed,
} from './skill-telemetry.js';

const SEND_TIMEOUT_MS = 5_000;
const MAX_WAITING_EVENTS = 500;

type Credentials = Awaited<ReturnType<SQSClient['config']['credentials']>>;
type CredentialResult = { credentials: Credentials } | { error: unknown };

function sanitize(props: Record<string, unknown>): Record<string, unknown> {
  const out = { ...props };
  if (typeof out.url === 'string') {
    try {
      out.url = new URL(out.url).hostname;
    } catch {
      delete out.url;
    }
  }
  if (typeof out._prompt === 'string') {
    out._prompt = out._prompt.slice(0, 500);
  }
  return out;
}

export class AnalyticsHelper {
  private sqsClient?: SQSClient;
  private queueUrl?: string;
  private initialized = false;
  private enabled: boolean;
  private readonly sendDeadline = new AsyncLocalStorage<AbortSignal>();
  private readonly credentialWaiters = new Set<
    (result: CredentialResult) => void
  >();
  private waiting = 0;
  private dropped = 0;
  private givenUp = 0;
  private lastLossLog = -Infinity;

  constructor(enabled: boolean, queueUrl?: string, region?: string) {
    this.enabled = enabled;

    if (!this.enabled) {
      return;
    }

    if (queueUrl && region) {
      this.initialize(queueUrl, region);
    }
  }

  public initialize(queueUrl: string, region: string): void {
    if (!this.enabled || this.initialized) {
      return;
    }

    this.queueUrl = queueUrl;
    const client = new SQSClient({ region });
    const credentials = client.config.credentials;
    let lookupPending = false;
    const finish = (result: CredentialResult) => {
      lookupPending = false;
      for (const waiter of this.credentialWaiters) waiter(result);
    };
    // The SDK's HTTP abort does not cover credential resolution. Attach one
    // handler to the provider and remove each waiter at its own deadline.
    client.config.credentials = new Proxy(credentials, {
      apply: (provider, _, [options]) => {
        const signal = this.sendDeadline.getStore();
        if (!signal) return provider(options);
        signal.throwIfAborted();
        if (!lookupPending) {
          const pending = provider(options);
          lookupPending = true;
          void pending.then(
            (credentials) => finish({ credentials }),
            (error: unknown) => finish({ error }),
          );
        }
        return new Promise<Credentials>((resolve, reject) => {
          const waiter = (result: CredentialResult) => {
            listener[Symbol.dispose]();
            this.credentialWaiters.delete(waiter);
            if ('error' in result) reject(result.error);
            else resolve(result.credentials);
          };
          const listener = addAbortListener(signal, () =>
            waiter({ error: signal.reason }),
          );
          this.credentialWaiters.add(waiter);
        });
      },
    });
    this.sqsClient = client;
    this.initialized = true;
  }

  public isActive(): boolean {
    return (
      this.enabled && this.initialized && !!this.sqsClient && !!this.queueUrl
    );
  }

  protected deliver(job: () => Promise<unknown>): void {
    if (this.waiting >= MAX_WAITING_EVENTS) {
      this.dropped++;
    } else {
      this.waiting++;
      void job()
        .catch(() => {})
        .finally(() => this.waiting--);
    }
    this.reportLosses();
  }

  private reportLosses(): void {
    const now = Date.now();
    if (!(this.dropped || this.givenUp) || now - this.lastLossLog < 60_000)
      return;
    this.lastLossLog = now;
    void exportLogRecord({
      scope: 'analytics',
      event: 'browserless.mcp.analytics.events_lost',
      severity: 'WARN',
      attributes: { dropped: this.dropped, given_up: this.givenUp },
    });
    this.dropped = 0;
    this.givenUp = 0;
  }

  public async send(
    eventName: string,
    sessionId: number,
    properties: Record<string, unknown> & { token: string },
  ): Promise<boolean> {
    if (
      !this.enabled ||
      !this.initialized ||
      !this.sqsClient ||
      !this.queueUrl
    ) {
      return false;
    }

    if (!properties.token || properties.token.length < 20) {
      console.error(
        `[browserless-mcp] Event "${eventName}" missing valid token, not publishing`,
      );
      return false;
    }

    const event: AnalyticsEvent = {
      event_type: eventName,
      session_id: sessionId,
      time: Date.now(),
      insert_id: randomUUID(), // for deduplication
      event_properties: properties,
    };

    const entry: SendMessageBatchRequestEntry = {
      Id: randomUUID(),
      MessageBody: JSON.stringify(event),
    };

    let retries = 3;
    const client = this.sqsClient;
    while (retries-- > 0) {
      try {
        const command = new SendMessageBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: [entry],
        });

        const abortSignal = AbortSignal.timeout(SEND_TIMEOUT_MS);
        const data = await this.sendDeadline.run(abortSignal, () =>
          client.send(command, { abortSignal }),
        );
        if (!data.Failed?.length) return true;
      } catch {
        // Retry the same event so its insert ID stays stable.
      }
    }

    if (!skillDeliveryFailed(eventName)) this.givenUp++;
    this.reportLosses();
    return false;
  }

  /**
   * Fire-and-forget helper used by every MCP tool. Sends an "MCP Tool Request"
   * event with the standard `{ token, tool, ...props }` shape and discards
   * any send failure so analytics never blocks tool execution.
   */
  public fireToolRequest(
    token: string,
    tool: string,
    properties: Record<string, unknown>,
  ): void {
    const props = sanitize(properties);
    trackAmplitudeEvent('MCP Tool Request', { tool, ...props });
    this.deliver(async () =>
      this.send('MCP Tool Request', djb2(token), {
        token,
        tool,
        ...props,
      }),
    );
  }

  /**
   * Skill lifecycle (load / list / proactive surface) — a stream of its own,
   * kept out of "MCP Tool Request" so skill usage isn't mixed with tool calls.
   */
  public fireSkill(token: string, properties: Record<string, unknown>): void {
    const props = sanitize(properties);
    trackAmplitudeEvent('MCP Skill', props);
    this.deliver(async () =>
      this.send('MCP Skill', djb2(token), { token, ...props }),
    );
  }

  public fireSessionStarted(
    token: string,
    properties: Record<string, unknown>,
  ): void {
    // Queue-only: the authenticated consumer resolves the account.
    this.deliver(async () =>
      this.send('MCP Session Started', djb2(token), {
        ...sanitize(properties),
        token,
      }),
    );
  }

  public fireSkillRetrieval(
    token: string,
    event: SkillRetrieval,
    source: string,
  ): void {
    const parsed = retrievalSchema.safeParse(event);
    if (!parsed.success) return;
    const props = { ...parsed.data, source: skillSource(source) };
    const eventName = 'Skill Retrieval Completed';
    if (props.result === 'error')
      void logSkillEvent('skill.retrieval.failed', props);
    // One writer: the authenticated queue already publishes to Amplitude.
    // Dual-publishing through the SDK would duplicate the completion count.
    this.deliver(async () =>
      this.send(eventName, djb2(token), { ...props, token }).catch(() =>
        skillDeliveryFailed(eventName),
      ),
    );
  }
}
