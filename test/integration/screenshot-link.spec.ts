import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { FastMCP } from 'fastmcp';
import { getConfig } from '../../src/config.js';
import { registerFileLinkRoute } from '../../src/resources/media-preview.js';
import { registerSurface } from '../../src/tools/register.js';
import { fileLinks } from '../../src/lib/view-store.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZsAAAAASUVORK5CYII=',
  'base64',
);

async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

for (const complianceMode of [false, true]) {
  it(`serves screenshot bytes on the capability route (connector: ${complianceMode})`, async () => {
    const backend = createServer((request, response) => {
      request.resume();
      if (request.method === 'POST' && request.url?.startsWith('/pdf?')) {
        response
          .writeHead(200, { 'Content-Type': 'application/pdf' })
          .end('%PDF-1.4\n%%EOF\n');
        return;
      }
      if (
        request.method !== 'POST' ||
        !request.url?.startsWith('/screenshot?')
      ) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG);
    });
    const reserve = createServer();
    const port = await listen(reserve);
    await new Promise<void>((resolve) => reserve.close(() => resolve()));
    const base = `http://127.0.0.1:${port}`;
    const client = new Client({ name: 'screenshot test', version: '1.0.0' });
    const server = new FastMCP({
      name: 'screenshot test',
      version: '1.0.0',
      authenticate: async (request) => {
        if (!request.headers.authorization)
          throw new Response('Unauthorized', { status: 401 });
        return { token: 'test-screenshot-token' };
      },
    });
    try {
      const backendPort = await listen(backend);
      registerSurface(server, {
        ...getConfig(),
        browserlessApiUrl: `http://127.0.0.1:${backendPort}`,
        transport: 'httpStream',
        mcpBaseUrl: base,
        complianceMode,
        maxRetries: 0,
        analyticsEnabled: false,
      });
      registerFileLinkRoute(server);
      await server.start({
        transportType: 'httpStream',
        httpStream: { host: '127.0.0.1', port },
      });
      const endpoint = new URL('/mcp', base);
      const authless = await fetch(endpoint, {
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
      assert.equal(authless.status, 401);
      await authless.arrayBuffer();
      await client.connect(
        new StreamableHTTPClientTransport(endpoint, {
          requestInit: { headers: { Authorization: 'Bearer test' } },
        }),
      );

      const pdfLinks: string[] = [];
      if (complianceMode) {
        for (let i = 0; i < 20; i++) {
          const pdf = await client.callTool({
            name: 'browserless_pdf',
            arguments: { url: 'https://example.com' },
          });
          const pdfLink = (pdf.content as { text?: string }[])[0].text?.match(
            /http:\/\/127\.0\.0\.1:\d+\/mcp\/connector\/files\/[\w-]{43}/,
          )?.[0];
          assert.ok(pdfLink);
          pdfLinks.push(pdfLink);
        }
        assert.equal(
          (await fetch(pdfLinks[0], { method: 'HEAD' })).status,
          200,
        );
      }
      const result = await client.callTool({
        name: 'browserless_screenshot',
        arguments: { url: 'https://example.com' },
      });
      assert.ok(!result.isError, JSON.stringify(result.content));
      const content = result.content as {
        type: string;
        text?: string;
        resource?: { blob: string; mimeType: string };
      }[];
      assert.deepEqual(
        content.map((block) => block.type),
        ['text', 'resource'],
      );
      assert.equal(content[1].resource?.mimeType, 'image/png');
      assert.deepEqual(Buffer.from(content[1].resource!.blob, 'base64'), PNG);
      const link = content[0].text?.match(
        /http:\/\/127\.0\.0\.1:\d+\/mcp(?:\/connector)?\/files\/[\w-]{43}/,
      )?.[0];
      assert.ok(link);
      assert.equal(
        new URL(link).pathname.startsWith('/mcp/connector/'),
        complianceMode,
      );
      for (const [i, pdfLink] of pdfLinks.entries())
        assert.equal(
          (await fetch(pdfLink, { method: 'HEAD' })).status,
          i === 0 ? 404 : 200,
        );

      for (const target of [
        link,
        `${link}?utm_source=test`,
        ...(complianceMode ? [link.replace('/connector/', '/')] : []),
      ]) {
        const response = await fetch(target);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('content-type'), 'image/png');
        assert.equal(
          response.headers.get('content-disposition'),
          'inline; filename="example.com.png"',
        );
        assert.equal(
          response.headers.get('cache-control'),
          'private, no-store',
        );
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
      }
      const head = await fetch(link, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      const download = await fetch(`${link}?download=1`, {
        headers: { Range: 'bytes=0-7' },
      });
      assert.equal(download.status, 206);
      assert.equal(
        download.headers.get('content-disposition'),
        'attachment; filename="example.com.png"',
      );
      assert.deepEqual(
        Buffer.from(await download.arrayBuffer()),
        PNG.subarray(0, 8),
      );
      const unknown = await fetch(`${base}/mcp/files/${'A'.repeat(43)}`);
      assert.equal(unknown.status, 404);
      await unknown.arrayBuffer();
    } finally {
      await client.close();
      await server.stop();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
      await fileLinks.clear();
    }
  });
}
