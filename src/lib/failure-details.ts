import type { ErrorCategory } from '../@types/types.js';
import { RateLimitError } from './rate-limit.js';

export type FailureCategory =
  ErrorCategory | 'RATE_LIMITED' | 'NO_RESULTS' | 'RESPONSE_TOO_LARGE';

type Source =
  'validation' | 'script' | 'target_website' | 'api' | 'transport' | 'unknown';

const reasons = {
  SELECTOR_MISS: 'selector_miss',
  INVALID_PARAMS: 'invalid_params',
  UNKNOWN_METHOD: 'unknown_method',
  SCRIPT_ERROR: 'script_error',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not_found',
  SERVER_ERROR: 'server_error',
  SESSION_LOST: 'session_lost',
  NAVIGATION_FAILED: 'navigation_failed',
  TIMEOUT: 'timeout',
  RATE_LIMITED: 'rate_limited',
  NO_RESULTS: 'no_results',
  RESPONSE_TOO_LARGE: 'response_too_large',
  UNKNOWN: 'unknown',
} satisfies Record<FailureCategory, string>;

// Every category name is also a code that maps to itself; the rest are aliases.
const codeCategories: Partial<Record<string, FailureCategory>> = {
  ...(Object.fromEntries(
    Object.keys(reasons).map((category) => [category, category]),
  ) as Record<FailureCategory, FailureCategory>),
  SELECTOR_NOT_FOUND: 'SELECTOR_MISS',
  BROWSER_CRASHED: 'SESSION_LOST',
  NAVIGATION_TIMEOUT: 'TIMEOUT',
  INVALID_RESPONSE: 'SERVER_ERROR',
};

const statusCategories: Partial<Record<number, FailureCategory>> = {
  400: 'INVALID_PARAMS',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  408: 'TIMEOUT',
  422: 'INVALID_PARAMS',
  429: 'RATE_LIMITED',
};

// Generic codes that yield to a structured status but beat `unknown`.
const fallbackCodeCategories: Partial<Record<string, ErrorCategory>> = {
  INTERNAL_ERROR: 'SERVER_ERROR',
  TAB_NOT_FOUND: 'NOT_FOUND',
};

export const fallbackCodeCategory = (code: unknown) =>
  typeof code === 'string' && Object.hasOwn(fallbackCodeCategories, code)
    ? fallbackCodeCategories[code]
    : undefined;

// Codes are untrusted text too. Only documented categories and transport codes
// are safe to publish; an opaque provider code could itself contain a secret.
const safeCodes = new Set([
  ...Object.keys(codeCategories),
  'INTERNAL_ERROR',
  'TAB_NOT_FOUND',
  'TAB_CLOSED',
  'TAB_LIMIT_EXCEEDED',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
]);

export const failureFields = [
  'error_reason',
  'error_source',
  'error_code',
  'error_message',
  'error_status_code',
  'error_status_origin',
  'rate_limit_scope',
  'retry_after_seconds',
  'upstream_request_id',
  'failed_method',
  'failed_command_index',
  'retryable',
] as const;

/** Build analytics only from structured evidence, never arbitrary error prose. */
export function failureDetails(
  error: unknown,
  options: {
    category?: FailureCategory;
    source?: Source;
    statusOrigin?: 'api' | 'target_website';
  } = {},
): Record<string, unknown> {
  const err =
    error && typeof error === 'object'
      ? (error as {
          code?: unknown;
          status?: unknown;
          statusCode?: unknown;
          apiStatus?: unknown;
          apiCode?: unknown;
          retryable?: unknown;
        })
      : {};
  const rawStatus = err.apiStatus ?? err.status ?? err.statusCode;
  const status =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : undefined;
  const rawCode = err.apiCode ?? err.code;
  const code =
    typeof rawCode === 'string' && safeCodes.has(rawCode) ? rawCode : undefined;
  const category =
    options.category ??
    (code === undefined ? undefined : codeCategories[code]) ??
    (status === undefined ? undefined : statusCategories[status]) ??
    (status !== undefined && status >= 500 ? 'SERVER_ERROR' : undefined) ??
    fallbackCodeCategory(code) ??
    'UNKNOWN';
  const reason = reasons[category];
  const source =
    options.source ??
    (error instanceof RateLimitError && error.limit === 'target_site'
      ? 'target_website'
      : err.apiStatus !== undefined
        ? 'api'
        : code === 'INVALID_PARAMS' || code === 'UNKNOWN_METHOD'
          ? 'validation'
          : code === 'RESPONSE_TOO_LARGE'
            ? 'script'
            : 'unknown');
  return {
    error_reason: reason,
    error_source: source,
    // Synthesized summaries deliberately omit raw text rather than attempting
    // best-effort regex redaction of arbitrary scripts, selectors, or bodies.
    error_message: `Request failed: ${reason.replaceAll('_', ' ')}.`.slice(
      0,
      500,
    ),
    // A failure without a published code reports its category name, so every
    // failed event carries a stable code; `UNKNOWN` covers anything unmapped.
    error_code: code ?? category,
    ...(error instanceof RateLimitError
      ? {
          rate_limit_scope: error.limit,
          retry_after_seconds: error.retryAfter,
          ...(error.requestId ? { upstream_request_id: error.requestId } : {}),
        }
      : {}),
    ...(typeof err.retryable === 'boolean' ? { retryable: err.retryable } : {}),
    ...(status === undefined
      ? {}
      : {
          error_status_code: status,
          error_status_origin:
            options.statusOrigin ??
            (source === 'api' || source === 'target_website'
              ? source
              : 'unknown'),
        }),
  };
}
