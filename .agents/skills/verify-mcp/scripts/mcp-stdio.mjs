#!/usr/bin/env node
// Drive the built MCP server over stdio: initialize, then send each extra
// JSON-RPC request given as an argument, print one line per response.
// Usage: node .agents/skills/verify-mcp/scripts/mcp-stdio.mjs '{"method":"tools/list"}' ...
// Env: BROWSERLESS_TOKEN (default "test"; stdio does not validate it at startup),
//      MCP_COMPLIANCE_MODE=true for the compliant tool surface.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const extra = process.argv
  .slice(2)
  .map((a, i) => ({ jsonrpc: '2.0', id: i + 2, ...JSON.parse(a) }));
const child = spawn(process.execPath, ['build/src/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    BROWSERLESS_TOKEN: process.env.BROWSERLESS_TOKEN ?? 'test',
  },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const pending = new Set([1, ...extra.map((m) => m.id)]);
let buf = '';
let failed = false;
const timer = setTimeout(() => {
  console.error('timeout waiting for ids', [...pending]);
  child.kill();
  process.exit(1);
}, 20000);
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (!pending.has(msg.id)) continue;
    pending.delete(msg.id);
    if (msg.error || msg.result?.isError) failed = true;
    console.log(JSON.stringify(msg));
    if (msg.id === 1) {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }) + '\n',
      );
      for (const m of extra) child.stdin.write(JSON.stringify(m) + '\n');
    }
    if (pending.size === 0) {
      clearTimeout(timer);
      process.exitCode = failed ? 1 : 0;
      child.stdin.end();
      child.kill();
    }
  }
});
child.stdin.write(
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'verify-mcp', version: '0' },
    },
  }) + '\n',
);
