---
name: verify-mcp
description: Launch the browserless-mcp server from a fresh build and drive it over MCP JSON-RPC (initialize, tools/list, tools/call) the way an MCP client does, capturing responses as proof. Use after changing tools, schemas, skills, transports or compliance mode, before calling the work done.
---

# Verify browserless-mcp

The surface is an MCP server: stdio by default, Streamable HTTP for hosted use.
The local proof uses stdio, because it needs no network and no real Browserless
account. Tools that call the Browserless API need a real token (see Gotchas in
[`features/›](features/README.md)).

## Launch

```bash
npm ci          # runs postinstall: scripts/patch-fastmcp.mjs (must report its patches)
npm run build   # tsc + skills/templates/types/widgets into build/
```

Ready means `build/src/index.js› exists. Each drive starts its own server
process and stops it, so instances never get shared.

## Doctor

```bash
node .agents/skills/verify-mcp/scripts/mcp-stdio.mjs
```

It sends `initialize› and prints one JSON line. `result.serverInfo.version› must
equal `package.json› `version›. Anything else means a stale build.

## Drive

`scripts/mcp-stdio.mjs› spawns `node build/src/index.js›, initializes, sends
each JSON-RPC request passed as an argument, prints one line per response, and
exits non-zero on any `error› or `isError›. `BROWSERLESS_TOKEN› defaults to
`test›, since stdio doesn't validate it at startup.

```bash
mkdir -p /tmp/verify-mcp/evidence
node .agents/skills/verify-mcp/scripts/mcp-stdio.mjs \
  '{"method":"tools/list"}' \
  '{"method":"tools/call","params":{"name":"browserless_skill","arguments":{"id":"screenshots"}}}' \
  > /tmp/verify-mcp/evidence/stdio.jsonl
```

Set `MCP_COMPLIANCE_MODE=true› to drive the compliant surface instead. It lists
fewer tools than the full surface.

## Evidence

Keep the JSONL in `/tmp/verify-mcp/evidence/›. A proof shows the request and the
tool's actual output, not just that `tools/list› returned. For a schema change,
show the changed `inputSchema› and a `tools/call› that passes or fails
validation the way the change intends. Unit tests stay the regression net:
`npm test› (security test, build, mocha).

## Cleanup

The helper kills the server it spawned. For HTTP runs, kill the PID you started,
never by process name. Keep `/tmp/verify-mcp/evidence/›.
