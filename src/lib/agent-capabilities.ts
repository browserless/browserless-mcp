import type { BrowserlessSession, McpConfig } from '../@types/types.js';
import { fullHash } from './account-resolver.js';
import { buildAgentWsUrl, fetchAgentCapabilities } from './agent-client.js';
import { ResponseCache } from './cache.js';

const caches = new WeakMap<McpConfig, ResponseCache>();

export function agentCapabilities(
  config: McpConfig,
  apiUrl: string,
  token?: string,
) {
  if (!token) return Promise.resolve(undefined);
  let cache = caches.get(config);
  if (!cache) {
    cache = new ResponseCache(15_000, 2048);
    caches.set(config, cache);
  }
  const key = fullHash(JSON.stringify([apiUrl, token]));
  type Discovery = Promise<
    Awaited<ReturnType<typeof fetchAgentCapabilities>> | undefined
  >;
  const cached = cache.get<Discovery>(key);
  if (cached) return cached;
  const discovery = fetchAgentCapabilities(
    buildAgentWsUrl(apiUrl, token),
    'browserless_agent',
    2_000,
  ).catch(() => {
    // A tools/list request reads the schema and description separately.
    // Share this failure across those reads without keeping it for 15 seconds.
    if (cache.get<Discovery>(key) === discovery) cache.set(key, discovery, 100);
    return undefined;
  });
  cache.set(key, discovery);
  return discovery;
}

export async function isBasicAgentTarget(
  config: McpConfig,
  session?: Partial<Pick<BrowserlessSession, 'apiUrl' | 'token'>>,
): Promise<boolean> {
  const manifest = await agentCapabilities(
    config,
    session?.apiUrl ?? config.browserlessApiUrl,
    session?.token ?? config.browserlessToken,
  );
  return (
    manifest?.capabilities['enterprise-session-options']?.available === false
  );
}
