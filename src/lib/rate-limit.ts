import { UserError } from 'fastmcp';
import { sleepWithSignal } from './retry.js';

const requestIdPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const correlationSuffix = new RegExp(
  ` \\(requestId: (${requestIdPattern})\\)$`,
);
const correlationId = new RegExp(`^${requestIdPattern}$`);
export const isUpstreamRequestId = (value: unknown): value is string =>
  typeof value === 'string' && correlationId.test(value);
export const rateLimitScopes = [
  'shared_worker_queue',
  'plan_limit',
  'target_site',
  'unknown',
] as const;
type Limit = (typeof rateLimitScopes)[number];

export function parseRetryAfterMs(
  header: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  const ms = /^\d+$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - now;
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

const guidance: Record<Limit, string> = {
  shared_worker_queue:
    'The Browserless worker is busy. Reduce parallel requests.',
  plan_limit:
    'Wait for an active browser to close or increase your plan concurrency: https://www.browserless.io/pricing',
  target_site:
    'The target site is limiting requests. Reduce your request rate and follow the site’s retry policy.',
  unknown:
    'The server did not identify the limit. Reduce parallel requests and check your usage before retrying.',
};

export class RateLimitError extends UserError {
  readonly code = 'RATE_LIMITED';
  readonly requestId: string | undefined;
  readonly retryAfter: number | null;

  constructor(
    readonly limit: Limit,
    readonly status: number,
    readonly retryAfterMs: number | null,
    requestId?: string,
  ) {
    const id = isUpstreamRequestId(requestId) ? requestId : undefined;
    const retryAfter =
      retryAfterMs === null ? null : Math.ceil(retryAfterMs / 1000);
    super(
      `RATE_LIMITED (HTTP ${status}; limit: ${limit}; retry_after: ${retryAfter === null ? 'unknown' : `${retryAfter}s`}${id ? `; request_id: ${id}` : ''}). ${guidance[limit]}`,
    );
    this.requestId = id;
    this.retryAfter = retryAfter;
  }

  get apiStatus(): number | undefined {
    return this.limit === 'target_site' ? undefined : this.status;
  }
}

export function apiRateLimit(
  status: number,
  body: string,
  retryAfter: string | null | undefined,
): RateLimitError {
  let detail = body.trim();
  try {
    const error: unknown = JSON.parse(detail)?.error;
    if (typeof error === 'string') detail = error.trim();
  } catch {
    // Plain-text admission errors also use the correlation suffix.
  }
  const suffix = correlationSuffix.exec(detail);
  const message = suffix ? detail.slice(0, suffix.index) : detail;
  const limit =
    status === 439 ||
    message === 'Account live-browser concurrency limit reached.'
      ? 'plan_limit'
      : suffix && message === 'Too many requests'
        ? 'shared_worker_queue'
        : 'unknown';
  const delay = parseRetryAfterMs(retryAfter);
  return new RateLimitError(
    limit,
    status,
    delay ?? (limit === 'shared_worker_queue' ? 1000 : null),
    suffix?.[1],
  );
}

// Bound retained work per process. New requests never wait behind retries.
const MAX_QUEUED_RETRIES = 16;
const MAX_RETRY_DELAY_MS = 10_000;
let queuedRetries = 0;

export async function retryWorkerAdmission<T>(
  error: unknown,
  retry: () => Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  if (
    !(error instanceof RateLimitError) ||
    error.limit !== 'shared_worker_queue'
  )
    throw error;
  const delay = error.retryAfterMs ?? 1_000;
  if (
    queuedRetries >= MAX_QUEUED_RETRIES ||
    delay > MAX_RETRY_DELAY_MS ||
    Date.now() + delay >= deadline
  )
    throw error;
  queuedRetries++;
  try {
    await sleepWithSignal(delay, signal);
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw error;
    return await retry();
  } finally {
    queuedRetries--;
  }
}
