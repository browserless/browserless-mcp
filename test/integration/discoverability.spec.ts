import { expect } from 'chai';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SERVER_VERSION } from '../../src/lib/server-metadata.js';

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

async function waitForHealth(base: string, child: ReturnType<typeof spawn>) {
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    const ready = await fetch(`${base}/health`).then(
      (response) => response.ok,
      () => false,
    );
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('MCP server did not start');
}

describe('discoverability and server metadata', () => {
  for (const complianceMode of [false, true]) {
    it(`serves setup, cards, and initialize metadata (connector=${complianceMode})`, async () => {
      const upstream = createServer((req, res) => {
        res.writeHead(req.url === '/active' ? 200 : 404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        upstream.listen(0, '127.0.0.1', resolve),
      );
      const api = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
      const port = await freePort();
      const base = `http://127.0.0.1:${port}`;
      const child = spawn(process.execPath, ['build/src/index.js'], {
        env: {
          ...process.env,
          TRANSPORT: 'httpStream',
          PORT: String(port),
          MCP_BASE_URL: base,
          BROWSERLESS_API_URL: api,
          BROWSERLESS_TOKEN: 'test-token',
          MCP_COMPLIANCE_MODE: complianceMode ? 'true' : 'false',
          OAUTH_ENABLED: 'false',
          REDIS_URL: '',
          ANALYTICS_ENABLED: 'false',
          OTEL_ENABLED: 'false',
        },
        stdio: 'ignore',
      });
      const exited = once(child, 'exit');
      try {
        await waitForHealth(base, child);
        const endpoint = `${base}/mcp`;
        const browserConnector = await fetch(`${base}/mcp/connector`, {
          headers: { Accept: 'text/html' },
        });
        expect(browserConnector.status).to.equal(200);
        expect(await browserConnector.text()).to.include(
          'Browserless MCP Server',
        );

        const page = await fetch(endpoint, {
          headers: { Accept: 'text/html' },
        });
        expect(page.status).to.equal(200);
        expect(page.headers.get('content-type')).to.match(/text\/html/);
        const html = await page.text();
        expect(html).to.include('Browserless MCP Server');
        expect(html).to.include(`${base}/mcp`);
        expect(html).to.include(
          'https://docs.browserless.io/mcp/browserless-mcp-server/setup',
        );

        const unauthorized = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'probe', version: '0.0.1' },
            },
          }),
        });
        expect(unauthorized.status).to.equal(401);

        const sse = await fetch(endpoint, {
          headers: { Accept: 'text/event-stream' },
        });
        expect(sse.status).to.equal(401);

        for (const path of [
          '/.well-known/mcp/server-card.json',
          '/mcp/server-card',
          '/.well-known/mcp.json',
          '/mcp.json',
          '/.well-known/ai-catalog.json',
        ]) {
          const response = await fetch(`${base}${path}`);
          expect(response.status, path).to.equal(200);
          const body = (await response.json()) as {
            version?: string;
            remotes?: Array<{ url: string }>;
            entries?: Array<{ url: string }>;
          };
          if (path.includes('ai-catalog')) {
            expect(body.entries?.[0]?.url).to.equal(`${base}/mcp/server-card`);
          } else {
            expect(body.version, path).to.equal(SERVER_VERSION);
            expect(
              body.remotes?.some((remote) => remote.url === `${base}/mcp`),
              path,
            ).to.equal(true);
            expect(
              body.remotes?.some(
                (remote) => remote.url === `${base}/mcp/connector`,
              ),
              path,
            ).to.equal(complianceMode);
          }
        }

        const logo = await fetch(`${base}/logo.png`);
        expect(logo.status).to.equal(200);
        expect(logo.headers.get('content-type')).to.equal('image/png');

        const client = new Client({ name: 'meta', version: '0.0.0' });
        const initializeAt = complianceMode
          ? `${base}/mcp/connector`
          : endpoint;
        const transport = new StreamableHTTPClientTransport(
          new URL(initializeAt),
          {
            requestInit: {
              headers: { authorization: 'Bearer test-token' },
            },
          },
        );
        await client.connect(transport);
        const info = client.getServerVersion();
        expect(info?.name).to.equal('browserless-mcp');
        expect(info?.title).to.equal('Browserless');
        expect(info?.version).to.equal(SERVER_VERSION);
        expect(info?.websiteUrl).to.equal('https://www.browserless.io');
        expect(info?.description).to.be.a('string').and.not.equal('');
        expect(
          info?.icons?.some((icon) => icon.mimeType === 'image/png'),
        ).to.equal(true);
        const instructions = client.getInstructions();
        expect(instructions).to.be.a('string').and.not.equal('');
        if (complianceMode) {
          expect(instructions).to.include('authorized');
          expect(instructions).not.to.include('browserless_agent');
        }
        const tools = await client.listTools();
        for (const tool of tools.tools) {
          expect(tool.annotations?.title, tool.name).to.be.a('string');
          expect(
            Buffer.byteLength(tool.description ?? '', 'utf8'),
          ).to.be.at.most(2048);
        }
        await client.close();
      } finally {
        child.kill('SIGTERM');
        await exited;
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    });
  }
});
