import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const id = process.env.MCP_OWNER_ID;

export const ownerTag =
  process.env.TRANSPORT === 'httpStream' && id && /^\d{1,19}$/.test(id)
    ? `d${id}`
    : undefined;

export const tagId = (id: string): string =>
  ownerTag ? `${ownerTag}.${id}` : id;

export const ownerOf = (id: string): string | undefined =>
  /^(d\d{1,19})\..+/.exec(id)?.[1];

export function patchApplied(): boolean {
  try {
    const require = createRequire(import.meta.url);
    const proxy = createRequire(require.resolve('fastmcp')).resolve(
      'mcp-proxy',
    );
    const dist = dirname(proxy);
    const sources = readdirSync(dist)
      .filter((file) => /\.(mjs|js)$/.test(file))
      .map((file) => readFileSync(join(dist, file), 'utf8'));
    return (
      sources.some((source) =>
        source.includes(
          'sessionIdGenerator: stateless ? void 0 : (globalThis.__browserlessMcpSessionId ?? randomUUID)',
        ),
      ) &&
      sources.every(
        (source) =>
          !source.includes(
            'sessionIdGenerator: stateless ? void 0 : randomUUID',
          ),
      )
    );
  } catch {
    return false;
  }
}
