import process from 'node:process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

// Edits built dists that expose no option for the behaviour we need:
//
// 1. fastmcp advertises `listChanged` itself; make it conditional on our
//    start-up flag so the connector advertises a static tool list.
// 2. mcp-proxy, fastmcp's HTTP layer, bundles @hono/node-server, whose stream
//    writer ends each chunk with `return reader.read().then(flow, ...)`. The
//    returned promise makes every chunk's promise adopt the next one, so a
//    response stream that stays open — the SSE stream each MCP session holds,
//    written on every keepalive ping — retains one promise per event until it
//    closes. Dropping the `return` pumps the stream the same way, unchained.
//
// This runs as postinstall and must find fastmcp wherever the consumer's
// package manager hoists it — under `npm ci` in a large tree it is NOT under
// our own node_modules. `require.resolve` follows Node resolution from here
// and returns the real install path; `patch-package` cannot (it looks under a
// cwd-relative node_modules and fails when fastmcp is hoisted).

const require = createRequire(import.meta.url);
// Startup uses the same preflight, but must never repair or write dependencies.
const checkReplay = process.argv.includes('--check-replay');

let fastmcpEntry;
try {
  // fastmcp's "." export resolves to dist/FastMCP.cjs; its sibling chunks hold
  // the FastMCPSession definition we edit.
  fastmcpEntry = require.resolve('fastmcp');
} catch (err) {
  // fastmcp genuinely absent (e.g. an install that excludes it): nothing to
  // do. Any other resolution failure is a broken install — surface it rather
  // than silently shipping unpatched.
  if (err.code === 'MODULE_NOT_FOUND') process.exit(checkReplay ? 1 : 0);
  throw err;
}

const patch = ({ name, dist, files, from, to, previous, required = true }) => {
  if (checkReplay) return;
  let changed = 0;
  let alreadyApplied = false;
  // A dist whose directory is absent (e.g. a future fastmcp without `edge`) is
  // treated as "no matching files": a `required: false` patch skips it, while a
  // required patch still throws the clear not-found error below.
  let entries;
  try {
    entries = readdirSync(dist);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    entries = [];
  }
  for (const file of entries.filter((f) => files.test(f))) {
    const path = join(dist, file);
    const src = readFileSync(path, 'utf8');
    const normalized = previous ? src.replaceAll(previous, from) : src;
    const unpatched =
      typeof from === 'string' ? normalized.replaceAll(to, from) : normalized;
    const updated = unpatched.replaceAll(from, to);
    if (updated !== src) {
      writeFileSync(path, updated);
      changed++;
    } else if (src.includes(to)) {
      alreadyApplied = true;
    }
  }

  if (changed) {
    process.stdout.write(
      `[patch-fastmcp] ${name}: patched ${changed} file(s)\n`,
    );
  } else if (alreadyApplied) {
    // Idempotent: a previous run already replaced `from` with `to`.
    process.stdout.write(`[patch-fastmcp] ${name}: already patched\n`);
  } else if (required) {
    // Neither the unpatched nor the patched snippet exists anywhere in dist:
    // the dependency's build changed and this patch no longer matches. Fail
    // loudly instead of silently shipping without it.
    throw new Error(
      `[patch-fastmcp] ${name}: target not found in ${dist}; the build may ` +
        'have changed — update scripts/patch-fastmcp.mjs',
    );
  } else {
    process.stderr.write(
      `[patch-fastmcp] ${name}: target not found in ${dist}; skipped\n`,
    );
  }
};

patch({
  name: 'tools.listChanged',
  dist: dirname(fastmcpEntry),
  files: /\.(cjs|js)$/,
  from: /this\.#capabilities\.tools = (?:\{\}|\{ listChanged: true \});/g,
  to: 'this.#capabilities.tools = globalThis.__browserlessMcpStaticTools ? {} : { listChanged: true };',
});

// Tool calls over stdio can run before FastMCP lists the connected session.
patch({
  name: 'tool call form elicitation capability',
  dist: dirname(fastmcpEntry),
  files: /\.(cjs|js)$/,
  from: 'elicit: this.#createElicit(extra.requestId),',
  to: 'elicit: this.#createElicit(extra.requestId),\n              supportsFormElicitation: Boolean(this.#server.getClientCapabilities()?.elicitation?.form),',
});

patch({
  name: 'session auth accessor',
  dist: dirname(fastmcpEntry),
  files: /\.(cjs|js)$/,
  from: '  updateAuth(auth) {',
  to: '  get auth() {\n    return this.#auth;\n  }\n  updateAuth(auth) {',
});

// Keep the static cache; apply target-specific visibility, schemas and
// descriptions to each response without modifying the cached tools.
const toolListFiles = /^(?!index\.).*\.(cjs|js)$/;
patch({
  name: 'authenticated tool description hook',
  dist: dirname(fastmcpEntry),
  files: toolListFiles,
  required: false,
  from: '      if (cachedToolsList) {',
  previous:
    '      const auth = this.#auth;\n      const describe = (listed) => Promise.all(listed.map(async (tool) => {\n        const describeForSession = toolsMap.get(tool.name)?.describeForSession;\n        return describeForSession ? { ...tool, description: await describeForSession(auth) } : tool;\n      }));\n      if (cachedToolsList) {',
  to: '      const auth = this.#auth;\n      const describe = async (listed) => (await Promise.all(listed.map(async (tool) => {\n        const definition = toolsMap.get(tool.name);\n        const surface = await definition?.surfaceForSession?.(auth);\n        if (surface === false) return undefined;\n        const description = await definition?.describeForSession?.(auth);\n        return { ...tool, ...(description === undefined ? {} : { description }), ...surface };\n      }))).filter((tool) => tool !== undefined);\n      if (cachedToolsList) {',
});
patch({
  name: 'authenticated tool description responses',
  dist: dirname(fastmcpEntry),
  files: toolListFiles,
  required: false,
  from: 'tools: cachedToolsList',
  to: 'tools: await describe(cachedToolsList)',
});

patch({
  name: 'authenticated raw tool argument check',
  dist: dirname(fastmcpEntry),
  files: toolListFiles,
  required: false,
  from: '        let args = request.params.arguments ?? {};',
  to: '        const argumentError = await tool.checkRawArguments?.(request.params.arguments ?? {}, this.#auth);\n        if (argumentError) return { content: [{ type: "text", text: argumentError }], isError: true };\n        let args = request.params.arguments ?? {};',
});

// FastMCP does not expose mcp-proxy's option to disable the legacy transport.
// Set it explicitly for both stateful and stateless HTTP servers.
patch({
  name: 'Streamable HTTP only',
  dist: dirname(fastmcpEntry),
  files: /\.(cjs|js)$/,
  from: '          streamEndpoint\n        });',
  to: '          sseEndpoint: null,\n          streamEndpoint\n        });',
});

// mcp-proxy is pinned only for our own installs (package.json overrides); npm
// consumers resolve fastmcp's semver range, whose future builds may move or
// change this writer. Skip there rather than fail their install —
// package-integrity tests guard the pinned tree.
let mcpProxyEntry;
try {
  // Resolve from fastmcp's own location, whether nested or hoisted.
  mcpProxyEntry = createRequire(fastmcpEntry).resolve('mcp-proxy');
} catch (err) {
  process.stderr.write(
    `[patch-fastmcp] SSE stream writer: mcp-proxy not resolvable (${err.code}); skipped\n`,
  );
}
if (mcpProxyEntry) {
  // npm can retain the same proxy dependency across package upgrades. Remove
  // the earlier message-auth hook too: it ran even with sseEndpoint disabled.
  patch({
    name: 'remove legacy message authentication',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: /if \(req\.method === "POST" && req\.url\?\.startsWith\("\/messages"\)\) \{\n\t\t\tconst activeSSESession = [^\n]+\n\t\t\treq\.browserlessSession = [^\n]+\n\t\t\tif \(await authenticateSessionRequest\([^\n]+\n\t\t\}\n\t\t/g,
    to: '',
    required: false,
  });
  const requireSecurityPatches =
    JSON.parse(
      readFileSync(join(dirname(mcpProxyEntry), '../package.json'), 'utf8'),
    ).version ===
    JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ).overrides['mcp-proxy'];
  patch({
    name: 'session ID generator',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'sessionIdGenerator: stateless ? void 0 : randomUUID',
    to: 'sessionIdGenerator: stateless ? void 0 : (globalThis.__browserlessMcpSessionId ?? randomUUID)',
    required: requireSecurityPatches,
  });
  patch({
    name: 'verified pin identity on initialization',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: '} else if (!sessionId && isInitializeRequest(body)) {',
    to: `} else if (!sessionId && isInitializeRequest(body)) {
      const pinIdentity = globalThis.__browserlessMcpPinIdentity?.(req);
      if (pinIdentity) res.setHeader("X-Mcp-Pin-Identity", pinIdentity);`,
    required: requireSecurityPatches,
  });
  // Keep the SDK-compatible transport pin. Session identifiers are untrusted:
  // neither SSE nor Streamable HTTP may resolve an Object.prototype member.
  // As with the other transport patches, consumer versions are best-effort;
  // child-process integration tests guard the pinned hosted tree.
  for (const registry of ['activeSSETransports', 'activeStreamTransports']) {
    patch({
      name: `${registry} membership`,
      dist: dirname(mcpProxyEntry),
      files: /\.(mjs|js)$/,
      from: `const ${registry} = {};`,
      to: `const ${registry} = Object.create(null);`,
      required: requireSecurityPatches,
    });
  }
  // Close callbacks run in async event listeners, outside request containment.
  // A failed hook must neither escape to Node nor prevent the server closing.
  patch({
    name: 'session close rejection containment',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'const cleanupServer = async (server, onClose) => {\n\tif (onClose) await onClose(server);',
    to: `const cleanupServer = async (server, onClose) => {
  try {
    if (onClose) await onClose(server);
  } catch (error) {
    console.error("[mcp-proxy] error in session close callback", error);
  }`,
    required: requireSecurityPatches,
  });
  // Session setup may wait for initialize, so dispatch must not await it.
  // Contain background failures without changing the transport's call order.
  patch({
    name: 'stream initialization rejection containment',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: '\t\t\t\tserver.connect(transport);',
    to: '\t\t\t\tserver.connect(transport).catch(() => { console.error("[mcp-proxy] error connecting to server"); });',
    required: requireSecurityPatches,
  });
  // Node ignores a request listener's returned promise. Contain rejections at
  // that boundary for both HTTP and HTTPS, without a global rejection handler.
  // mcp-proxy 6.11.3 made its listener synchronous (it contains its own
  // rejections), so adopt whatever the listener returns instead of assuming a
  // promise. npm keeps an unchanged dependency's files across upgrades, so an
  // install still carrying the earlier `requestListener(req, res).catch(`
  // wrapper is rewritten in place rather than reported as a missing target.
  const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const containRequest = (createServer, call) => `${createServer}(req, res) => {
        ${call}.catch((error) => {
          console.error("[mcp-proxy] error handling request", error);
          if (res.writableEnded || res.destroyed) return;
          try {
            if (res.headersSent) res.destroy();
            else {
              // Discard all metadata prepared for the failed response.
              for (const header of res.getHeaderNames()) res.removeHeader(header);
              const body = "Internal Server Error";
              res.writeHead(500, "Internal Server Error", { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(body) }).end(body);
            }
          } catch {
            res.destroy();
          }
        });
      })`;
  for (const createServer of [
    'http.createServer(',
    'https.createServer(options, ',
  ]) {
    patch({
      name: `${createServer.startsWith('https') ? 'HTTPS' : 'HTTP'} request rejection containment`,
      dist: dirname(mcpProxyEntry),
      files: /\.(mjs|js)$/,
      from: new RegExp(
        [
          `${createServer}requestListener)`,
          containRequest(createServer, 'requestListener(req, res)'),
        ]
          .map(escapeRegExp)
          .join('|'),
        'g',
      ),
      to: containRequest(
        createServer,
        'Promise.resolve(requestListener(req, res))',
      ),
      required: requireSecurityPatches,
    });
  }
  // Backport mcp-proxy's RFC 9728 URL construction without its SDK v2 upgrade.
  // Insert the well-known segment before the resource path, preserving query
  // components. Cover both HTTP and middleware (401/403) challenge builders.
  // Best-effort for consumers resolving another version; the HTTP integration
  // test follows the advertised URL against the pinned hosted tree.
  const metadataUrl = (resource) => {
    const url = new URL(resource);
    const path = url.pathname === '/' ? '' : url.pathname;
    url.pathname = `/.well-known/oauth-protected-resource${path}`;
    return url.toString();
  };
  for (const resource of [
    'oauth.protectedResource.resource',
    'this.config.oauth.protectedResource.resource',
  ]) {
    patch({
      name: 'OAuth protected-resource metadata URL',
      dist: dirname(mcpProxyEntry),
      files: /\.(mjs|js)$/,
      from: '${' + resource + '}/.well-known/oauth-protected-resource',
      to: '${(' + metadataUrl.toString() + ')(' + resource + ')}',
      required: false,
    });
  }
  patch({
    name: 'SSE stream writer',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'else return reader.read().then(flow, handleStreamError);',
    to: 'else reader.read().then(flow, handleStreamError);',
    required: false,
  });
  // Authentication may finish after the socket has already emitted close.
  // Installing a listener then is not enough: cancel the unread response too.
  patch({
    name: 'SSE already-closed socket',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'writable.on("error", cancel);',
    to: 'writable.on("error", cancel);\n\tif (writable.destroyed || writable.closed) cancel();',
    required: false,
  });
  // mcp-proxy 6.5.1 leaves cancelled replay controllers registered, so the
  // next cursorless GET gets a permanent 409. A resumed stream may replace a
  // half-open one: only the controller that still owns the entry may delete it.
  // Like the writer patch, skip unknown consumer builds; HTTP integration
  // tests exercise the pinned hosted transport and its replacement races.
  patch({
    name: 'SSE replay cancellation',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'cancel: () => {}\n\t\t\t});',
    to: `cancel: () => {
                    const stream = this._streamMapping.get(replayedStreamId);
                    if (stream?.controller === streamController) stream.cleanup();
                }\n\t\t\t});`,
    required: false,
  });
  // BoundedEventStore can catch up synchronously after the awaited snapshot.
  // Keep that catch-up and live registration in one turn; async-only stores
  // retain their upstream behavior rather than invoking a second async replay.
  for (const [from, to] of [
    [
      'const replayedStreamId = await this._eventStore.replayEventsAfter',
      `let lastReplayedEventId = lastEventId;
            const replayEvent = (eventId, message) => {
                const written = this.writeSSEEvent(streamController, encoder, message, eventId);
                if (written) lastReplayedEventId = eventId;
                return written;
            };
            const replayedStreamId = await this._eventStore.replayEventsAfter`,
    ],
    [
      'if (!this.writeSSEEvent(streamController, encoder, message, eventId)) {',
      'if (!replayEvent(eventId, message)) {',
    ],
  ]) {
    patch({
      name: 'SSE replay cursor tracking',
      dist: dirname(mcpProxyEntry),
      files: /\.(mjs|js)$/,
      from,
      to,
      required: false,
    });
  }
  // Close displaced connections, and finish replay responses once all their
  // requests have completed. Standalone notification streams stay open.
  patch({
    name: 'SSE displaced stream closure',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'this._streamMapping.set(replayedStreamId, {',
    to: `// Do not await between catch-up and live registration or terminal close.
            if (replayedStreamId && replayedStreamId !== this._standaloneSseStreamId) this._eventStore.replayEventsAfterSync?.(lastReplayedEventId, {
                sessionId: this.sessionId,
                send: replayEvent
            });
            try { this._streamMapping.get(replayedStreamId)?.controller?.close(); } catch {}
            if (replayedStreamId && replayedStreamId !== this._standaloneSseStreamId && !Array.from(this._requestToStreamMapping.values()).includes(replayedStreamId)) {
                this._streamMapping.get(replayedStreamId)?.cleanup();
                try { streamController.close(); } catch {}
                return new Response(readable, { headers });
            }
            this._streamMapping.set(replayedStreamId, {`,
    required: false,
  });
  for (const id of ['this._standaloneSseStreamId', 'replayedStreamId']) {
    patch({
      name: `SSE cleanup ownership (${id})`,
      dist: dirname(mcpProxyEntry),
      files: /\.(mjs|js)$/,
      from: `this._streamMapping.delete(${id});`,
      to: `if (this._streamMapping.get(${id})?.controller === streamController) this._streamMapping.delete(${id});`,
      required: false,
    });
  }
  // POST request streams can also be replaced by replay. Match only their
  // SSE cancel/cleanup callbacks, not the separate JSON-response cleanup.
  for (const from of [
    'cancel: () => {\n\t\t\t\t\tthis._streamMapping.delete(streamId);',
    'this._streamMapping.delete(streamId);\n\t\t\t\t\t\ttry {',
  ]) {
    patch({
      name: 'SSE request cleanup ownership',
      dist: dirname(mcpProxyEntry),
      files: /\.(mjs|js)$/,
      from,
      to: from.replace(
        'this._streamMapping.delete(streamId);',
        'if (this._streamMapping.get(streamId)?.controller === streamController) this._streamMapping.delete(streamId);',
      ),
      required: false,
    });
  }
  // Retain request results even between connections. The existing bounded,
  // session-scoped store owns replay; completed request bookkeeping can still
  // be released without a live response. JSON responses and no-store servers
  // retain their existing missing-connection error.
  for (const [from, to] of [
    [
      'if (!this._enableJsonResponse && stream?.controller && stream?.encoder) {',
      'if (!this._enableJsonResponse && (this._eventStore || (stream?.controller && stream?.encoder))) {',
    ],
    [
      'this.writeSSEEvent(stream.controller, stream.encoder, message, eventId);',
      'if (stream?.controller && stream?.encoder) this.writeSSEEvent(stream.controller, stream.encoder, message, eventId);',
    ],
    [
      'if (!stream) throw new Error(`No connection established for request ID: ${String(requestId)}`);',
      'if (!stream && (this._enableJsonResponse || !this._eventStore)) throw new Error(`No connection established for request ID: ${String(requestId)}`);',
    ],
    // A result stored before catch-up is replayed, not live-written again.
    // Its completion must still close the newly registered replacement.
    [
      '} else stream.cleanup();',
      '} else this._streamMapping.get(streamId)?.cleanup();',
    ],
  ]) {
    patch({
      name: 'SSE disconnected result retention',
      dist: dirname(mcpProxyEntry),
      files: /\.(mjs|js)$/,
      from,
      to,
      required: false,
    });
  }
  patch({
    name: 'session request authentication',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'const handleStreamRequest = async ({',
    to: `const authenticateSessionRequest = async ({ authenticate, oauth, req, res }) => {
  if (!authenticate) return false;
  let message = "Unauthorized: Authentication failed";
  try {
    const result = await authenticate(req);
    if (result && result.authenticated !== false) return false;
    if (typeof result?.error === "string") message = result.error;
  } catch (error) {
    if (await handleResponseError(error, res)) return true;
    if (error instanceof Error) message = error.message;
  }
  const headers = { "Content-Type": "application/json" };
  const challenge = getWWWAuthenticateHeader(oauth, { error: "invalid_token", error_description: message });
  if (challenge) headers["WWW-Authenticate"] = challenge;
  res.writeHead(401, headers);
  res.end(createJsonRpcErrorResponse(-32000, message));
  return true;
};
const handleStreamRequest = async ({`,
    required: false,
  });
  patch({
    name: 'session request authentication GET',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'const activeTransport = sessionId ? activeTransports[sessionId] : void 0;',
    to: 'if (await authenticateSessionRequest({ authenticate, oauth, req, res })) return true;\n\t\tconst activeTransport = sessionId ? activeTransports[sessionId] : void 0;',
    required: false,
  });
  patch({
    name: 'session request authentication DELETE',
    dist: dirname(mcpProxyEntry),
    files: /\.(mjs|js)$/,
    from: 'console.log("[mcp-proxy] received delete request");',
    to: 'console.log("[mcp-proxy] received delete request");\n\t\tif (await authenticateSessionRequest({ authenticate, oauth, req, res })) return true;',
    required: false,
  });
}

// Supply transport context alongside retained request history. npm overrides
// do not reach consumers, so resolve SDK v1 and v2 from the actual proxy too.
// Preflight the coupled replay edits before writing any replay files. Unknown
// layouts skip the group; our runtime independently refuses unverified resume.
const replayWrites = new Map();
const proxyRequire = mcpProxyEntry ? createRequire(mcpProxyEntry) : undefined;
const activeTransportDists = new Set(
  mcpProxyEntry ? [dirname(mcpProxyEntry)] : [],
);
let activeReplayTargets = 0;
const patchReplay = (dist, context, refusalPatches) => {
  let files;
  try {
    files = readdirSync(dist);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const file of files.filter((f) => /\.(cjs|mjs|js)$/.test(f))) {
    const path = join(dist, file);
    const original = readFileSync(path, 'utf8');
    if (!/\.(?:storeEvent|replayEventsAfter)\s*\(/.test(original)) continue;
    let source = original;
    const mismatch = new Error(
      `[patch-fastmcp] replay patch: target not found in ${path}; ` +
        'no replay edits written — update scripts/patch-fastmcp.mjs',
    );
    const wasPatched =
      source.includes(
        `.replayEventsAfter(lastEventId, { sessionId: this.${context},`,
      ) ||
      source.includes(`, this.${context})`) ||
      source.includes('resolveReplayResponse') ||
      source.includes('"Invalid replay cursor"');
    const apply = (from, to) => {
      // Do not attempt to repair a half-patched file: leftover fragments could
      // duplicate declarations or leave a dangling call after replacement.
      if (wasPatched && !source.includes(to)) throw mismatch;
      source = source.replaceAll(to, from);
      if (!source.includes(from)) throw mismatch;
      source = source.replaceAll(from, to);
    };
    for (const args of [
      'streamId, {}',
      'streamId, message',
      'this._standaloneSseStreamId, message',
    ]) {
      const from = `.storeEvent(${args})`;
      const to = `.storeEvent(${args}, this.${context})`;
      if (source.includes(from) || source.includes(to)) apply(from, to);
    }
    // No event-store call may silently miss context because its shape drifted.
    const writes = [...source.matchAll(/\.storeEvent\(([^\n;]+)\)/g)];
    const calls = source.match(/\.storeEvent\s*\(/g) ?? [];
    if (
      writes.length !== calls.length ||
      writes.some((match) => !match[1].endsWith(`, this.${context}`))
    )
      throw mismatch;
    if (source.includes('replayEventsAfter')) {
      if (activeTransportDists.has(dist)) activeReplayTargets++;
      const replay = `.replayEventsAfter(lastEventId, { sessionId: this.${context},`;
      apply('.replayEventsAfter(lastEventId, {', replay);
      if (
        (source.match(/\.replayEventsAfter\s*\(/g) ?? []).length !==
        source.split(replay).length - 1
      )
        throw mismatch;
      for (const [from, to] of refusalPatches(source)) apply(from, to);
    }
    replayWrites.set(path, source);
  }
};
const transportDists = [];
if (mcpProxyEntry) transportDists.push(dirname(mcpProxyEntry));
for (const resolveFrom of [
  require,
  createRequire(fastmcpEntry),
  ...(proxyRequire ? [proxyRequire] : []),
]) {
  try {
    const dist = dirname(resolveFrom.resolve('@modelcontextprotocol/server'));
    transportDists.push(dist);
    if (resolveFrom === proxyRequire) activeTransportDists.add(dist);
  } catch (err) {
    if (
      !['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(err.code)
    )
      throw err;
  }
  try {
    const sdkServerRoot = dirname(
      dirname(
        dirname(
          resolveFrom.resolve(
            '@modelcontextprotocol/sdk/server/streamableHttp.js',
          ),
        ),
      ),
    );
    for (const format of ['esm', 'cjs'])
      transportDists.push(join(sdkServerRoot, format, 'server'));
  } catch (err) {
    // A consumer that resolves no SDK server build simply goes unpatched.
    if (
      !['MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(err.code)
    )
      throw err;
  }
}
try {
  for (const dist of [...new Set(transportDists)]) {
    // Reject before registering a live stream. These anchors follow replay in
    // the bundled proxy and both SDK versions, outside the other patch bodies.
    patchReplay(dist, 'sessionId', (source) => {
      const anchor = source.includes('// Do not await between catch-up')
        ? '// Do not await between catch-up and live registration or terminal close.'
        : 'if (this._closed || cancelled) {';
      return [
        [
          anchor,
          `if (!replayedStreamId) {
                try { streamController.close(); } catch {}
                return this.createJsonErrorResponse(400, -32000, "Invalid replay cursor");
            }
            ${anchor}`,
        ],
      ];
    });
  }
  const edgeDist = join(dirname(fastmcpEntry), 'edge');
  // Edge replay writes with backpressure in a detached task. Wait only until a
  // frame is ready or replay settles, so a refusal can still set the HTTP status
  // without buffering history or deadlocking a valid replay's first write.
  patchReplay(edgeDist, 'activeSessionId', () => [
    [
      'this._replaysInFlight.add(stream);\n    void (async () => {',
      `let resolveReplayResponse;
    const replayResponse = new Promise(resolve => { resolveReplayResponse = resolve; });
    this._replaysInFlight.add(stream);
    void (async () => {`,
    ],
    [
      'send: async (eventId, message) => {\n            await this.writeSSEEventWithId(writer, eventId, message);',
      'send: async (eventId, message) => {\n            resolveReplayResponse();\n            await this.writeSSEEventWithId(writer, eventId, message);',
    ],
    [
      '        });\n        if (this._streamGeneration !== generation) {\n          return;',
      `        });
        if (!streamId) {
          resolveReplayResponse(this.createErrorResponse(400, -32000, "Invalid replay cursor"));
          await this.closeQuietly(writer);
          return;
        }
        resolveReplayResponse();
        if (this._streamGeneration !== generation) {
          return;`,
    ],
    [
      'this._replaysInFlight.delete(stream);',
      'this._replaysInFlight.delete(stream);\n        resolveReplayResponse();',
    ],
    [
      '})().catch(() => {\n    });\n    return new Response(readable, {',
      `})().catch(() => {
    });
    const refusal = await replayResponse;
    if (refusal) return refusal;
    return new Response(readable, {`,
    ],
  ]);
  if (checkReplay) {
    if (activeReplayTargets === 0) {
      throw new Error('No supported active replay transport found');
    }
    for (const [path, source] of replayWrites) {
      if (readFileSync(path, 'utf8') !== source) {
        throw new Error(`Replay patch not applied in ${path}`);
      }
    }
  } else {
    for (const [path, source] of replayWrites) {
      if (readFileSync(path, 'utf8') !== source) writeFileSync(path, source);
    }
    process.stdout.write(
      `[patch-fastmcp] replay patch: complete (${replayWrites.size} file(s) verified)\n`,
    );
  }
} catch (error) {
  process.stderr.write(
    `[patch-fastmcp] retained replay disabled: ${error.message}; replay patch skipped\n`,
  );
  // Installation stays usable. Startup treats any verification failure as no
  // replay support, and rejects Last-Event-ID before dispatching to the SDK.
  if (checkReplay) process.exitCode = 1;
}
