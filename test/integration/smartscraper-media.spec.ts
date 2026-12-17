import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import sinon from 'sinon';
import { FastMCP } from 'fastmcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getConfig } from '../../src/config.js';
import { registerSmartScraperTool } from '../../src/tools/smartscraper.js';
import { registerShowTools } from '../../src/tools/show.js';
import { registerViewWidget } from '../../src/resources/view-widget.js';
import { registerMediaPreviewRoute } from '../../src/resources/media-preview.js';
import { registerDownloadResource } from '../../src/resources/download-resource.js';
import { replayViews } from '../../src/lib/view-store.js';
import { ShowOutputSchema } from '../../src/lib/view-schemas.js';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmhsAAAAASUVORK5CYII=';

describe('smartscraper screenshot media view over MCP', () => {
  afterEach(() => sinon.restore());

  it('pairs the inline screenshot with a viewRef only for widget clients, and browserless_show displays it', async () => {
    let scrapes = 0;
    const backend = createServer(async (request, response) => {
      for await (const _ of request);
      scrapes++;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          ok: true,
          statusCode: 200,
          content: null,
          contentType: 'text/html',
          headers: {},
          strategy: 'browser-fetch',
          attempted: ['browser-fetch'],
          message: null,
          screenshot: png,
          pdf: null,
          markdown: null,
          links: null,
          rawText: null,
          metadata: null,
        }),
      );
    });
    await new Promise<void>((resolve) =>
      backend.listen(0, '127.0.0.1', resolve),
    );
    const api = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    const reserve = createServer();
    await new Promise<void>((resolve) =>
      reserve.listen(0, '127.0.0.1', resolve),
    );
    const port = (reserve.address() as AddressInfo).port;
    await new Promise<void>((resolve) => reserve.close(() => resolve()));
    const base = `http://127.0.0.1:${port}`;
    const config = {
      ...getConfig(),
      browserlessToken: undefined,
      browserlessApiUrl: api,
      transport: 'httpStream' as const,
      mcpBaseUrl: base,
      complianceMode: false,
      analyticsEnabled: false,
      cacheTtlMs: 0,
      maxRetries: 0,
    };
    const server = new FastMCP({
      name: 'Smartscraper media integration',
      version: '1.0.0',
      authenticate: async (request) => ({
        token: 'upstream-secret',
        apiUrl: api,
        authMethod: 'oauth',
        accountId: 'shared',
        userId: request.headers.authorization?.slice(7) ?? 'alice',
        artifactDelivery:
          request.headers['x-browserless-artifact-delivery'] === 'mcp-resource'
            ? ('mcp-resource' as const)
            : ('http' as const),
      }),
    });
    registerSmartScraperTool(server, config);
    registerShowTools(server, config);
    registerViewWidget(server, config);
    registerMediaPreviewRoute(server);
    registerDownloadResource(server, config);
    const clients: Client[] = [];
    async function connect(user: string, ui = true, native = false) {
      const client = new Client(
        { name: 'Media test', version: '1.0.0' },
        {
          capabilities: ui
            ? {
                extensions: {
                  'io.modelcontextprotocol/ui': {
                    mimeTypes: ['text/html;profile=mcp-app'],
                  },
                },
              }
            : {},
        },
      );
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
          requestInit: {
            headers: {
              Authorization: 'Bearer ' + user,
              ...(native
                ? { 'x-browserless-artifact-delivery': 'mcp-resource' }
                : {}),
            },
          },
        }),
      );
      return client;
    }
    const scrape = (client: Client, args: Record<string, unknown> = {}) =>
      client.callTool({
        name: 'browserless_smartscraper',
        arguments: {
          url: 'https://example.com/',
          formats: ['screenshot'],
          ...args,
        },
      });
    const viewRefIn = (content: unknown) =>
      JSON.stringify(content).match(/view_[0-9a-f-]+/)?.[0];
    try {
      await server.start({
        transportType: 'httpStream',
        httpStream: { host: '127.0.0.1', port },
      });
      const alice = await connect('alice');
      const tool = (await alice.listTools()).tools.find(
        (t) => t.name === 'browserless_smartscraper',
      )!;
      assert.match(tool.description!, /browserless_show/);
      assert.equal(tool._meta, undefined);

      const scraped = await scrape(alice);
      assert.ok(!scraped.isError, JSON.stringify(scraped.content));
      const content = scraped.content as any[];
      assert.deepEqual(content[0], {
        type: 'image',
        data: png,
        mimeType: 'image/png',
      });
      assert.equal(content[1].type, 'text');
      assert.match(content[1].text, /browserless_show/);
      assert.doesNotMatch(content[1].text, /Untrusted source content/);
      assert.match(content[2].text, /^Untrusted source content/);
      const viewRef = viewRefIn(content[1]);
      assert.ok(viewRef);

      const before = scrapes;
      const shown = await alice.callTool({
        name: 'browserless_show',
        arguments: { viewRef },
      });
      assert.ok(!shown.isError, JSON.stringify(shown.content));
      const view = ShowOutputSchema.parse(shown.structuredContent);
      assert.equal(view.kind, 'agent-media');
      assert.equal(scrapes, before, 'showing never scrapes again');
      const [asset] = (shown._meta!.payload as any).artifacts;
      assert.equal(asset.website, 'example.com');
      assert.equal(asset.width, 1);
      assert.equal(asset.height, 1);
      const bytes = await fetch(asset.previewUrl);
      assert.deepEqual(
        Buffer.from(await bytes.arrayBuffer()),
        Buffer.from(png, 'base64'),
      );

      const bob = await connect('bob');
      const foreign = await bob.callTool({
        name: 'browserless_show',
        arguments: { viewRef },
      });
      assert.ok(foreign.isError, 'another user cannot open the view');

      const legacy = await connect('alice', false);
      const plain = await scrape(legacy);
      assert.equal((plain.content as any[])[0].type, 'image');
      assert.equal(viewRefIn(plain.content), undefined);

      const native = await connect('alice', true, true);
      const saved = await scrape(native);
      assert.ok(!saved.isError, JSON.stringify(saved.content));
      assert.ok(!(saved.content as any[]).some((b) => b.type === 'image'));
      assert.equal(viewRefIn(saved.content), undefined);

      const inlineOverride = await scrape(native, { toDisk: false });
      assert.ok(viewRefIn(inlineOverride.content));

      sinon.stub(replayViews, 'prepareMedia').rejects(new Error('disk full'));
      const fallback = await scrape(alice);
      assert.ok(!fallback.isError, JSON.stringify(fallback.content));
      assert.equal((fallback.content as any[])[0].data, png);
      assert.equal(viewRefIn(fallback.content), undefined);
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      await server.stop();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  });
});
