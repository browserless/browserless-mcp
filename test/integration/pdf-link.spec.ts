import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FastMCP } from 'fastmcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getConfig } from '../../src/config.js';
import { registerPdfTool } from '../../src/tools/pdf.js';
import { registerFileLinkRoute } from '../../src/resources/media-preview.js';
import { FileLinkStore, fileLinks } from '../../src/lib/view-store.js';

const PDF = Buffer.concat([
  Buffer.from('%PDF-1.4\n'),
  Buffer.alloc(2048, 32),
  Buffer.from('\n%%EOF\n'),
]);

const readBody = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });

const listen = async (server: ReturnType<typeof createServer>) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

const reservePort = async () => {
  const reserve = createServer();
  const port = await listen(reserve);
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  return port;
};

for (const complianceMode of [false, true]) {
  const surface = complianceMode ? 'connector' : 'full';

  describe(`browserless_pdf file links over MCP (${surface})`, () => {
    const seen: { method?: string; path?: string; body: string }[] = [];
    let backend: ReturnType<typeof createServer>;
    let server: FastMCP;
    let client: Client;
    let base: string;
    let link: string;
    let capability: string;

    before(async () => {
      backend = createServer(async (request, response) => {
        const body = await readBody(request);
        seen.push({
          method: request.method,
          path: request.url?.split('?')[0],
          body,
        });
        if (request.method === 'POST' && request.url?.startsWith('/pdf')) {
          response.writeHead(200, { 'Content-Type': 'application/pdf' });
          response.end(PDF);
          return;
        }
        response.writeHead(404).end();
      });
      const backendUrl = `http://127.0.0.1:${await listen(backend)}`;
      const port = await reservePort();
      base = `http://127.0.0.1:${port}`;
      const config = {
        ...getConfig(),
        browserlessToken: undefined,
        browserlessApiUrl: backendUrl,
        transport: 'httpStream' as const,
        mcpBaseUrl: base,
        complianceMode,
        analyticsEnabled: false,
        maxRetries: 0,
      };
      server = new FastMCP({
        name: 'PDF link integration',
        version: '1.0.0',
        authenticate: async (request) => {
          if (!request.headers.authorization)
            throw new Response('Unauthorized', { status: 401 });
          return {
            token: 'upstream-secret',
            apiUrl: backendUrl,
            authMethod: 'oauth',
            accountId: 'shared',
            userId: request.headers.authorization.slice(7),
          };
        },
      });
      registerPdfTool(server, config, undefined);
      registerFileLinkRoute(server);
      await server.start({
        transportType: 'httpStream',
        httpStream: { host: '127.0.0.1', port },
      });
      client = new Client({ name: 'PDF test', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
          requestInit: { headers: { Authorization: 'Bearer alice' } },
        }),
      );
    });

    after(async () => {
      await client?.close();
      await server?.stop();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
      await fileLinks.clear();
    });

    it('replies with the link text first and the PDF second', async () => {
      const result = await client.callTool({
        name: 'browserless_pdf',
        arguments: { url: 'https://example.com' },
      });
      assert.ok(!result.isError, JSON.stringify(result.content));
      const content = result.content as {
        type: string;
        text?: string;
        resource?: { uri: string; mimeType: string; blob: string };
      }[];
      assert.deepEqual(
        content.map((block) => block.type),
        ['text', 'resource'],
      );
      const prefix = complianceMode
        ? `${base}/mcp/connector/files/`
        : `${base}/mcp/files/`;
      const match = new RegExp(
        `${prefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}([A-Za-z0-9_-]{43})`,
      ).exec(content[0].text!);
      assert.ok(match, content[0].text);
      link = match[0];
      capability = match[1];
      assert.equal(
        content[1].resource!.uri,
        'browserless://pdf/example.com.pdf',
      );
      assert.equal(content[1].resource!.mimeType, 'application/pdf');
      assert.deepEqual(Buffer.from(content[1].resource!.blob, 'base64'), PDF);
      assert.ok(!JSON.stringify(content).includes('upstream-secret'));
    });

    it('sent the backend the fixed /pdf body', () => {
      const call = seen.find((request) => request.path === '/pdf');
      assert.ok(call);
      assert.equal(call.method, 'POST');
      assert.equal(
        call.body,
        '{"url":"https://example.com","options":{"format":"letter","landscape":false},"blockConsentModals":true}',
      );
    });

    it('serves the file at the link without an Authorization header', async () => {
      const response = await fetch(link);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.equal(
        response.headers.get('content-disposition'),
        'inline; filename="example.com.pdf"',
      );
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), PDF);
    });

    it('answers HEAD without a body', async () => {
      const response = await fetch(link, { method: 'HEAD' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.equal((await response.arrayBuffer()).byteLength, 0);
    });

    it('ignores unknown query parameters and honours download=1', async () => {
      const tracked = await fetch(`${link}?utm_source=chatgpt.com`);
      assert.equal(tracked.status, 200);
      await tracked.arrayBuffer();
      const download = await fetch(`${link}?download=1`);
      assert.equal(download.status, 200);
      assert.equal(
        download.headers.get('content-disposition'),
        'attachment; filename="example.com.pdf"',
      );
      await download.arrayBuffer();
    });

    it('serves byte ranges', async () => {
      const response = await fetch(link, { headers: { Range: 'bytes=0-3' } });
      assert.equal(response.status, 206);
      assert.equal(
        Buffer.from(await response.arrayBuffer()).toString(),
        '%PDF',
      );
    });

    if (complianceMode)
      it('serves the connector link on the path the proxy rewrites it to', async () => {
        const response = await fetch(`${base}/mcp/files/${capability}`);
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), PDF);
      });

    it('returns 404 for unknown, short and foreign capabilities', async () => {
      const other = new FileLinkStore({
        ttlMs: 60_000,
        maxPerOwner: 20,
        maxBytes: 1024 * 1024,
        maxEntries: 10,
      });
      try {
        const foreign = await other.put('alice', {
          mimeType: 'application/pdf',
          filename: 'example.com.pdf',
          body: PDF,
        });
        assert.ok(foreign);
        for (const cap of [
          'A'.repeat(43),
          capability.slice(0, 42),
          foreign.capability,
        ]) {
          const response = await fetch(`${base}/mcp/files/${cap}`);
          assert.equal(response.status, 404, cap);
          await response.arrayBuffer();
        }
      } finally {
        await other.clear();
      }
    });

    it('still requires a key for the MCP endpoint', async () => {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'anonymous', version: '1.0.0' },
          },
        }),
      });
      assert.equal(response.status, 401);
      await response.arrayBuffer();
    });
  });
}
