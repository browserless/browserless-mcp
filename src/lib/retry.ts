import type { RetryOptions } from '../@types/types.js';

export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const {
    maxRetries,
    baseDelayMs,
    shouldRetry,
    shouldWait,
    getDelayMs,
    signal,
  } = options;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err as Error;

      if (attempt === maxRetries) break;
      if (signal?.aborted) break;
      if (shouldRetry && !shouldRetry(lastError)) break;

      const customDelay = getDelayMs?.(lastError, attempt);
      const delay =
        customDelay !== undefined &&
        Number.isFinite(customDelay) &&
        customDelay > 0
          ? customDelay
          : baseDelayMs * Math.pow(2, attempt) * (0.5 + Math.random() * 0.5);
      if (shouldWait && !shouldWait(delay)) break;
      await sleepWithSignal(delay, signal);
    }
  }

  throw lastError;
}
