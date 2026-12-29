import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastMCP } from 'fastmcp';
import type { McpConfig } from '../@types/types.js';
import {
  SERVER_DESCRIPTION,
  SERVER_NAME,
  SERVER_TITLE,
  SERVER_VERSION,
  SERVER_WEBSITE_URL,
  SETUP_DOCS_URL,
  advertisesConnectorRemote,
  mcpEndpoint,
  publicOrigin,
  serverIcons,
} from '../lib/server-metadata.js';

const assetsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets');

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match, Accept',
  'Access-Control-Expose-Headers': 'ETag',
  'Cache-Control': 'public, max-age=3600',
};

const jsonHeaders = {
  ...corsHeaders,
  'Content-Type': 'application/json',
};

export const isBrowserSetupRequest = (request: {
  method: string;
  path: string;
  accept?: string;
  sessionId?: string;
}): boolean => {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  if (request.path !== '/mcp' && request.path !== '/mcp/connector')
    return false;
  if (request.sessionId) return false;
  const accept = request.accept ?? '';
  return accept.includes('text/html') && !accept.includes('text/event-stream');
};

export const serverCard = (config: McpConfig) => {
  const origin = publicOrigin(config.mcpBaseUrl);
  return {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    description: SERVER_DESCRIPTION,
    version: SERVER_VERSION,
    websiteUrl: SERVER_WEBSITE_URL,
    icons: serverIcons(config.mcpBaseUrl),
    remotes: [
      {
        type: 'streamable-http',
        url: mcpEndpoint(config.mcpBaseUrl),
      },
      ...(advertisesConnectorRemote(config.mcpBaseUrl, config.complianceMode)
        ? [
            {
              type: 'streamable-http' as const,
              url: mcpEndpoint(config.mcpBaseUrl, true),
            },
          ]
        : []),
    ],
    repository: {
      url: 'https://github.com/browserless/browserless-mcp',
      source: 'github',
    },
    documentationUrl: SETUP_DOCS_URL,
    serverInfo: {
      name: SERVER_NAME,
      title: SERVER_TITLE,
      version: SERVER_VERSION,
    },
    url: `${origin}/mcp`,
  };
};

export const mcpManifest = (config: McpConfig) => ({
  name: SERVER_NAME,
  title: SERVER_TITLE,
  description: SERVER_DESCRIPTION,
  version: SERVER_VERSION,
  websiteUrl: SERVER_WEBSITE_URL,
  icons: serverIcons(config.mcpBaseUrl),
  remotes: serverCard(config).remotes,
});

export const aiCatalog = (config: McpConfig) => {
  const origin = publicOrigin(config.mcpBaseUrl);
  return {
    specVersion: '1.0',
    entries: [
      {
        identifier: 'urn:air:browserless.io:mcp:browserless-mcp',
        type: 'application/mcp-server-card+json',
        url: `${origin}/mcp/server-card`,
      },
    ],
  };
};

export const setupPage = (config: McpConfig): string => {
  const fullUrl = mcpEndpoint(config.mcpBaseUrl);
  const connectorUrl = mcpEndpoint(config.mcpBaseUrl, true);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Browserless MCP Server</title>
  <link rel="icon" href="/logo.svg" type="image/svg+xml">
  <style>
    :root { color-scheme: light dark; }
    body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 0; background: #0b0d10; color: #f4f6f8; }
    main { max-width: 760px; margin: 0 auto; padding: 48px 24px 72px; }
    header { display: flex; gap: 16px; align-items: center; margin-bottom: 24px; }
    header img { width: 28px; height: 28px; filter: brightness(0) invert(1); }
    h1 { font-size: 1.8rem; margin: 0; }
    p, li { line-height: 1.55; color: #d5dbe3; }
    a { color: #8ec8ff; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    pre { background: #151a21; padding: 16px; overflow: auto; border-radius: 8px; }
    .url { font-size: 1.05rem; }
  </style>
</head>
<body>
  <main>
    <header>
      <img src="/logo.svg" alt="Browserless logo">
      <div>
        <h1>Browserless MCP Server</h1>
        <p>Real browsers for AI agents: search, scrape, crawl, and drive web pages.</p>
      </div>
    </header>
    <p>This host speaks the Model Context Protocol. Connect an MCP client; a browser visit is only a setup page.</p>
    <h2>Endpoints</h2>
    <p class="url">Full server: <code>${fullUrl}</code></p>
    ${
      advertisesConnectorRemote(config.mcpBaseUrl, config.complianceMode)
        ? `<p class="url">Connector: <code>${connectorUrl}</code></p>`
        : ''
    }
    <p>Setup guide: <a href="${SETUP_DOCS_URL}">${SETUP_DOCS_URL}</a></p>
    <h2>Example client configs</h2>
    <p>Hosted URL with an API token query parameter:</p>
    <pre>{
  "mcpServers": {
    "browserless": {
      "url": "${fullUrl}?token=YOUR_API_TOKEN"
    }
  }
}</pre>
    <p>Header authentication:</p>
    <pre>{
  "mcpServers": {
    "browserless": {
      "url": "${fullUrl}",
      "headers": {
        "Authorization": "Bearer YOUR_API_TOKEN"
      }
    }
  }
}</pre>
    <p>Claude Code:</p>
    <pre>claude mcp add --transport http browserless ${fullUrl} \\
  --header "Authorization: Bearer YOUR_API_TOKEN"</pre>
    <p>OAuth sign-in is available on the hosted full server. Discovery documents:</p>
    <ul>
      <li><a href="/.well-known/mcp/server-card.json">/.well-known/mcp/server-card.json</a></li>
      <li><a href="/mcp/server-card">/mcp/server-card</a></li>
      <li><a href="/.well-known/mcp.json">/.well-known/mcp.json</a></li>
      <li><a href="/.well-known/ai-catalog.json">/.well-known/ai-catalog.json</a></li>
    </ul>
  </main>
</body>
</html>`;
};

const sendJson = (body: unknown, contentType = 'application/json'): Response =>
  new Response(JSON.stringify(body, null, 2), {
    status: 200,
    headers: { ...jsonHeaders, 'Content-Type': contentType },
  });

export function registerDiscoverabilityRoutes(
  server: FastMCP,
  config: McpConfig,
): void {
  const app = server.getApp();
  const logoSvg = readFileSync(join(assetsDir, 'logo.svg'));
  const logoPng = readFileSync(join(assetsDir, 'logo.png'));

  app.get('/logo.svg', (c) =>
    c.body(logoSvg, 200, {
      ...corsHeaders,
      'Content-Type': 'image/svg+xml',
    }),
  );
  app.get('/logo.png', (c) =>
    c.body(logoPng, 200, {
      ...corsHeaders,
      'Content-Type': 'image/png',
    }),
  );

  const card = () =>
    sendJson(serverCard(config), 'application/mcp-server-card+json');
  const manifest = () => sendJson(mcpManifest(config));
  const catalog = () =>
    sendJson(aiCatalog(config), 'application/ai-catalog+json');

  for (const path of [
    '/.well-known/mcp/server-card.json',
    '/mcp/server-card',
    '/mcp/connector/server-card',
  ]) {
    app.get(path, () => card());
    app.on('HEAD', path, () => card());
  }
  for (const path of ['/.well-known/mcp.json', '/mcp.json']) {
    app.get(path, () => manifest());
    app.on('HEAD', path, () => manifest());
  }
  app.get('/.well-known/ai-catalog.json', () => catalog());
  app.on('HEAD', '/.well-known/ai-catalog.json', () => catalog());

  app.use(async (c, next) => {
    if (
      isBrowserSetupRequest({
        method: c.req.method,
        path: c.req.path,
        accept: c.req.header('accept'),
        sessionId: c.req.header('mcp-session-id'),
      })
    ) {
      return c.html(setupPage(config), 200, {
        'Cache-Control': 'no-store',
      });
    }
    return next();
  });

  // The connector process listens on /mcp. Standalone clients use /mcp/connector,
  // and the hosted proxy rewrites that path to /mcp before it reaches this process.
  if (config.complianceMode) {
    app.use(async (c, next) => {
      const incoming = (c.env as { incoming?: IncomingMessage } | undefined)
        ?.incoming;
      if (incoming?.url) {
        const url = new URL(incoming.url, 'http://localhost');
        if (url.pathname === '/mcp/connector') {
          incoming.url = `/mcp${url.search}`;
        }
      }
      return next();
    });
  }
}
