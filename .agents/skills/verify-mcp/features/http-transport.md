# http-transport

## Sub-features

- `npm run start:http` serves Streamable HTTP at `/mcp`.

## How to get to it (user POV)

A hosted client POSTs JSON-RPC to `/mcp` with `Authorization: Bearer <key>`.

## Driving it with curl

`TRANSPORT=httpStream PORT=8099 BROWSERLESS_TOKEN=test node build/src/index.js &`,
then POST an `initialize` with `accept: application/json, text/event-stream`.

## Gotchas

- The key is validated against the Browserless API (`src/lib/api-key-check.ts`). A fake key gets `401 Invalid Browserless API key`, which proves the auth gate but not the tools. A full HTTP proof needs a real key.
