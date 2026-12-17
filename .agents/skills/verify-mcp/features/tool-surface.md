# tool-surface

## Sub-features

- Full surface (default) and compliant surface (`MCP_COMPLIANCE_MODE=true›).

## How to get to it (user POV)

An MCP client connects and lists the tools.

## Driving it with mcp-stdio.mjs

`node .agents/skills/verify-mcp/scripts/mcp-stdio.mjs '{"method":"tools/list"}'›.
Check that `result.tools[].name› includes your tool, with the expected `inputSchema›.

## Gotchas

- At startup the server logs to stderr which surface it serves. Check it matches the env you set.
