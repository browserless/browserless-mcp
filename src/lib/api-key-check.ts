import { fullHash } from './account-resolver.js';
import { ResponseCache } from './cache.js';

const KNOWN_TTL_MS = 5 * 60_000;
const UNKNOWN_TTL_MS = 30_000;
const CHECK_TIMEOUT_MS = 3_000;
const MAX_ENTRIES = 10_000;

const checks = new ResponseCache(KNOWN_TTL_MS);

export class UnknownApiKeyError extends Error {
  constructor() {
    super('Invalid Browserless API key. Check the key and try again.');
    this.name = 'UnknownApiKeyError';
  }
}

/**
 * Ask the Browserless API whether a plain key exists. Throws
 * `UnknownApiKeyError` only for a definitive unknown-key answer; every other
 * outcome (billing refusals, other statuses, redirects, timeouts) lets the key through.
 */
export const assertKnownApiKey = async (
  apiUrl: string,
  key: string,
): Promise<boolean> => {
  const id = fullHash(apiUrl + '\n' + key);
  const cached = checks.get<'verified' | 'unknown' | 'ambiguous'>(id);
  if (cached === 'unknown') throw new UnknownApiKeyError();
  if (cached !== undefined) return cached === 'verified';

  let result: 'verified' | 'unknown' | 'ambiguous';
  try {
    const response = await fetch(apiUrl.replace(/\/+$/, '') + '/active', {
      headers: { authorization: 'Bearer ' + key },
      redirect: 'manual',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (response.status === 401) {
      // The API answers an unknown key with 401 "Invalid API key…"; other 401s
      // (credits, spend cap, plan) mean the key exists, so they pass.
      result = (await response.text()).trimStart().startsWith('Invalid API key')
        ? 'unknown'
        : 'ambiguous';
    } else {
      await response.body?.cancel();
      if (response.status < 200 || response.status > 299) return false;
      result = 'verified';
    }
  } catch {
    return false;
  }

  if (checks.size < MAX_ENTRIES)
    checks.set(
      id,
      result,
      result === 'unknown' ? UNKNOWN_TTL_MS : KNOWN_TTL_MS,
    );
  if (result === 'unknown') throw new UnknownApiKeyError();
  return result === 'verified';
};

export const clearApiKeyCheckCache = (): void => {
  checks.clear();
};
