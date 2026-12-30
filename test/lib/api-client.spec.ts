import { expect } from 'chai';
import sinon from 'sinon';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createApiClient,
  parseRetryAfterMs,
  ProfileNotFoundError,
} from '../../src/lib/api-client.js';
import { ResponseCache } from '../../src/lib/cache.js';
import type { McpConfig, SmartScrapeRequest } from '../../src/@types/types.js';

const mockConfig: McpConfig & { browserlessToken: string } = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
  transport: 'stdio',
  port: 8080,
  requestTimeout: 30000,
  maxRetries: 0,
  cacheTtlMs: 60000,
  analyticsEnabled: false,
  complianceMode: false,
  sqsRegion: 'us-east-1',
  oauthEnabled: false,
  oauthRegisterRateLimitPerHour: 300,
  supabaseUrl: '',
  supabaseOAuthClientId: '',
  supabaseOAuthClientSecret: '',
  supabaseServiceRoleKey: '',
  mcpBaseUrl: '',
  oauthAllowedRedirectUriPatterns: [],
};

const mockSuccessResponse = {
  ok: true,
  statusCode: 200,
  content: '<html>Hello</html>',
  contentType: 'text/html',
  headers: { 'content-type': 'text/html' },
  strategy: 'http-fetch',
  attempted: ['http-fetch'],
  message: null,
  screenshot: null,
  pdf: null,
  markdown: '# Hello',
  links: null,
  rawText: null,
  metadata: null,
};

describe('REST API base URL normalization', () => {
  it('joins REST paths with one slash, preserves prefixes and leaves the input unchanged', async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      const path = new URL(req.url!, 'http://localhost').pathname;
      paths.push(path);
      if (!/^\/(gateway\/)?(smart-scrape|function|active)$/.test(path)) {
        res.writeHead(404).end('Unexpected path');
      } else if (path.endsWith('/function')) {
        res.setHeader('Content-Type', 'text/plain');
        res.end('function result');
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(mockSuccessResponse));
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      for (const prefix of ['', '/gateway']) {
        for (const suffix of ['', '/', '///']) {
          const browserlessApiUrl = `http://127.0.0.1:${port}${prefix}${suffix}`;
          const config = Object.freeze({ ...mockConfig, browserlessApiUrl });
          const client = createApiClient(config);
          expect(
            (await client.smartScrape({ url: 'https://example.com' })).markdown,
          ).to.equal('# Hello');
          expect(
            (await client.runFunction({ code: 'return 1;' })).data,
          ).to.equal('function result');
          expect((await client.getStatus()).ok).to.equal(true);
          expect(paths.splice(0)).to.deep.equal([
            `${prefix}/smart-scrape`,
            `${prefix}/function`,
            `${prefix}/active`,
          ]);
          expect(config.browserlessApiUrl).to.equal(browserlessApiUrl);
        }
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe('createApiClient', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('MCP tool attribution', () => {
    it('forwards the MCP tool name as x-browserless-mcp-tool', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient({
        ...mockConfig,
        mcpTool: 'browserless_smartscraper',
      });
      await client.smartScrape({ url: 'https://example.com' });

      const [, options] = fetchStub.firstCall.args;
      expect(options.headers).to.deep.equal({
        'Content-Type': 'application/json',
        'x-browserless-mcp-tool': 'browserless_smartscraper',
      });
    });

    it('omits the header when no MCP tool is configured', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.smartScrape({ url: 'https://example.com' });

      const [, options] = fetchStub.firstCall.args;
      expect(options.headers).to.not.have.property('x-browserless-mcp-tool');
    });
  });

  describe('smartScrape', () => {
    it('separates schemas while reusing recursively equivalent JSON options', async () => {
      fetchStub.callsFake(
        async () =>
          new Response(
            JSON.stringify({
              ...mockSuccessResponse,
              json: { request: fetchStub.callCount },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );
      const cache = new ResponseCache(mockConfig.cacheTtlMs);
      const cacheSet = sinon.spy(cache, 'set');
      const client = createApiClient(mockConfig, cache);
      const base: SmartScrapeRequest = {
        url: 'https://example.com',
        profile: 'my-profile',
        formats: ['json'],
      };
      const first = await client.smartScrape({
        ...base,
        jsonOptions: {
          schema: {
            type: 'object',
            properties: { title: { type: 'string', description: 'Title' } },
          },
        },
      });
      const different = await client.smartScrape({
        ...base,
        jsonOptions: {
          schema: {
            type: 'object',
            properties: { heading: { type: 'string' } },
          },
        },
      });
      const reordered = await client.smartScrape({
        ...base,
        jsonOptions: {
          schema: {
            properties: { title: { description: 'Title', type: 'string' } },
            type: 'object',
          },
        },
      });
      expect(fetchStub.callCount).to.equal(2);
      expect(cacheSet.firstCall.args[0]).not.to.equal(
        cacheSet.secondCall.args[0],
      );
      expect(first.json).to.deep.equal({ request: 1 });
      expect(different.json).to.deep.equal({ request: 2 });
      expect(reordered.json).to.deep.equal({ request: 1 });
      expect(reordered.cacheHit).to.be.true;
    });

    it('forwards JSON options unchanged but hashes them in the cache key', async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({
            ...mockSuccessResponse,
            json: {},
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const cache = new ResponseCache(mockConfig.cacheTtlMs);
      const cacheSet = sinon.spy(cache, 'set');
      const client = createApiClient(mockConfig, cache);
      const jsonOptions = {
        schema: { type: 'object' },
        prompt: 'PRIVATE extraction prompt',
      };
      await client.smartScrape({
        url: 'https://example.com',
        formats: ['json'],
        jsonOptions,
      });
      expect(JSON.parse(fetchStub.firstCall.args[1].body)).to.deep.equal({
        url: 'https://example.com',
        formats: ['json'],
        onlyMainContent: false,
        jsonOptions,
      });
      const key = cacheSet.firstCall.args[0];
      expect(JSON.parse(key).jsonOptions).to.match(/^[0-9a-f]{16}$/);
      expect(key).not.to.include(jsonOptions.prompt);
    });

    for (const format of ['json', 'summary'] as const) {
      for (const missing of format === 'summary'
        ? [null, undefined, '']
        : [null, undefined]) {
        it(`retries ${format} extraction when its result is ${String(missing)}`, async () => {
          fetchStub.callsFake(
            async () =>
              new Response(
                JSON.stringify({
                  ...mockSuccessResponse,
                  [format]: missing,
                  warning: 'Extraction failed; retry',
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                },
              ),
          );
          const client = createApiClient(mockConfig);
          const params: SmartScrapeRequest = {
            url: 'https://example.com',
            formats: [format],
            ...(format === 'json'
              ? { jsonOptions: { prompt: 'get title' } }
              : {}),
          };
          const first = await client.smartScrape(params);
          const second = await client.smartScrape(params);
          expect(fetchStub.callCount).to.equal(2);
          expect(first.cacheHit).to.be.false;
          expect(second.cacheHit).to.be.false;
        });
      }
    }

    it('still caches a non-empty summary', async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({ ...mockSuccessResponse, summary: 'Page summary' }),
        ),
      );
      const client = createApiClient(mockConfig);
      const params: SmartScrapeRequest = {
        url: 'https://example.com',
        formats: ['summary'],
      };
      await client.smartScrape(params);
      const repeated = await client.smartScrape(params);
      expect(fetchStub.callCount).to.equal(1);
      expect(repeated.cacheHit).to.be.true;
      expect(repeated.summary).to.equal('Page summary');
    });

    it('isolates JSON extraction cache entries by token', async () => {
      fetchStub.callsFake(
        async () =>
          new Response(
            JSON.stringify({
              ...mockSuccessResponse,
              json: { request: fetchStub.callCount },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );
      const cache = new ResponseCache(mockConfig.cacheTtlMs);
      const clientA = createApiClient(
        { ...mockConfig, browserlessToken: 'a' },
        cache,
      );
      const clientB = createApiClient(
        { ...mockConfig, browserlessToken: 'b' },
        cache,
      );
      const params: SmartScrapeRequest = {
        url: 'https://example.com',
        formats: ['json'],
        jsonOptions: { prompt: 'get title' },
      };
      const first = await clientA.smartScrape(params);
      const second = await clientB.smartScrape(params);
      expect(fetchStub.callCount).to.equal(2);
      expect(first.json).to.deep.equal({ request: 1 });
      expect(second.json).to.deep.equal({ request: 2 });
      expect(first.cacheHit).to.be.false;
      expect(second.cacheHit).to.be.false;
    });

    it('sends correct request to the /smart-scrape endpoint', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.smartScrape({ url: 'https://example.com' });

      expect(fetchStub.calledOnce).to.be.true;
      const [url, options] = fetchStub.firstCall.args;
      expect(url).to.include('https://api.example.com/smart-scrape');
      expect(url).to.include('token=test-token');
      expect(url).to.include('timeout=30000');
      expect(options.method).to.equal('POST');
      const body = JSON.parse(options.body);
      expect(body).to.deep.equal({
        url: 'https://example.com',
        formats: ['markdown'],
        onlyMainContent: false,
      });
    });

    for (const onlyMainContent of [true, false]) {
      it(`forwards explicit onlyMainContent: ${onlyMainContent}`, async () => {
        fetchStub.resolves(
          new Response(JSON.stringify(mockSuccessResponse), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

        const client = createApiClient(mockConfig);
        await client.smartScrape({
          url: 'https://example.com',
          onlyMainContent,
        });

        expect(JSON.parse(fetchStub.firstCall.args[1].body)).to.deep.equal({
          url: 'https://example.com',
          formats: ['markdown'],
          onlyMainContent,
        });
      });
    }

    it('uses the smart scrape default unless the caller sets a timeout', async () => {
      fetchStub.callsFake(
        async () => new Response(JSON.stringify(mockSuccessResponse)),
      );
      const client = createApiClient({
        ...mockConfig,
        smartScrapeTimeout: 120000,
      });
      await client.smartScrape({ url: 'https://example.com/default' });
      await client.smartScrape({
        url: 'https://example.com/explicit',
        timeout: 45000,
      });

      const timeouts = fetchStub.args.map(([url]) =>
        new URL(String(url)).searchParams.get('timeout'),
      );
      expect(timeouts).to.deep.equal(['120000', '45000']);
    });

    for (const { name, failAfterMs, retryAfter, calls } of [
      { name: 'retries a quick server error', failAfterMs: 10, calls: 2 },
      {
        name: 'does not retry once half the timeout has been spent',
        failAfterMs: 6000,
        calls: 1,
      },
      {
        name: 'does not retry when Retry-After would use up the timeout',
        failAfterMs: 50,
        retryAfter: '10',
        calls: 1,
      },
    ]) {
      it(name, async () => {
        const clock = sinon.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'Date'],
        });
        try {
          fetchStub.callsFake(
            () =>
              new Promise((resolve) =>
                setTimeout(
                  () =>
                    resolve(
                      new Response('', {
                        status: 503,
                        headers: retryAfter
                          ? { 'Retry-After': retryAfter }
                          : {},
                      }),
                    ),
                  failAfterMs,
                ),
              ),
          );
          const client = createApiClient({ ...mockConfig, maxRetries: 1 });
          const settled = client
            .smartScrape({ url: 'https://example.com', timeout: 10000 })
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          await clock.tickAsync(30000);

          expect(await settled).to.have.property('apiStatus', 503);
          expect(fetchStub.callCount).to.equal(calls);
        } finally {
          clock.restore();
        }
      });
    }

    it('gives a retry only the time left', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      try {
        fetchStub
          .onFirstCall()
          .callsFake(
            () =>
              new Promise((resolve) =>
                setTimeout(
                  () => resolve(new Response('', { status: 503 })),
                  40000,
                ),
              ),
          );
        fetchStub
          .onSecondCall()
          .callsFake(
            (_url: string, init: RequestInit) =>
              new Promise((_resolve, reject) =>
                init.signal!.addEventListener('abort', () =>
                  reject(init.signal!.reason),
                ),
              ),
          );
        const client = createApiClient({ ...mockConfig, maxRetries: 3 });
        const settled = client
          .smartScrape({ url: 'https://example.com', timeout: 120000 })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        await clock.tickAsync(125001);

        expect(await settled).to.be.instanceOf(Error);
        expect(fetchStub.callCount).to.equal(2);
        const retryTimeout = Number(
          new URL(String(fetchStub.secondCall.args[0])).searchParams.get(
            'timeout',
          ),
        );
        expect(retryTimeout).to.be.within(79000, 79500);
      } finally {
        clock.restore();
      }
    });

    it('aborts the request and does not retry when the caller cancels', async () => {
      const caller = new AbortController();
      fetchStub.callsFake(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) =>
            init.signal!.addEventListener('abort', () =>
              reject(init.signal!.reason),
            ),
          ),
      );
      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      const settled = client
        .smartScrape({ url: 'https://example.com' }, caller.signal)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      const reason = new Error('client cancelled');
      caller.abort(reason);

      expect(await settled).to.equal(reason);
      expect(fetchStub.callCount).to.equal(1);
    });

    it('preserves the exact request URL for an allowed API override', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient({
        ...mockConfig,
        browserlessApiUrl: 'https://production-lon.browserless.io',
      });
      await client.smartScrape({ url: 'https://example.com' });

      expect(fetchStub.firstCall.args[0]).to.equal(
        'https://production-lon.browserless.io/smart-scrape?token=test-token&timeout=30000',
      );
    });

    it('returns parsed response', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.smartScrape({
        url: 'https://example.com',
      });

      expect(result.ok).to.be.true;
      expect(result.strategy).to.equal('http-fetch');
      expect(result.markdown).to.equal('# Hello');
      expect(result.links).to.be.null;
      expect(result.cacheHit).to.be.false;
    });

    it('uses custom timeout from params', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.smartScrape({
        url: 'https://example.com',
        timeout: 5000,
      });

      const [url] = fetchStub.firstCall.args;
      expect(url).to.include('timeout=5000');
    });

    it('caches identical requests', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      const first = await client.smartScrape({ url: 'https://example.com' });
      const second = await client.smartScrape({ url: 'https://example.com' });

      expect(fetchStub.calledOnce).to.be.true;
      expect(first.cacheHit).to.be.false;
      expect(second.cacheHit).to.be.true;
    });

    it('bypasses cache reads and writes for explicit freshness or actions', async () => {
      fetchStub.callsFake(async () =>
        Response.json({
          ...mockSuccessResponse,
          markdown: `call ${fetchStub.callCount}`,
        }),
      );
      const bypassOptions: Partial<SmartScrapeRequest>[] = [
        { maxAge: 0 },
        { maxAge: 60000 },
        { actions: [{ type: 'scrape' }] },
      ];
      for (const options of bypassOptions) {
        const client = createApiClient(mockConfig);
        const plain = { url: 'https://example.com' };
        const original = await client.smartScrape(plain);
        const first = await client.smartScrape({ ...plain, ...options });
        const second = await client.smartScrape({ ...plain, ...options });
        expect(first.cacheHit).to.be.false;
        expect(second.cacheHit).to.be.false;
        expect(second.markdown).not.to.equal(first.markdown);
        expect(JSON.parse(fetchStub.lastCall.args[1].body)).to.deep.include(
          options,
        );
        const cached = await client.smartScrape({ ...plain, actions: [] });
        expect(cached.cacheHit).to.be.true;
        expect(cached.markdown).to.equal(original.markdown);
      }
    });

    it('isolates countries in cache but shares case variants', async () => {
      fetchStub.callsFake(async () => Response.json(mockSuccessResponse));
      const client = createApiClient(mockConfig);
      const plain = { url: 'https://example.com' };
      for (const [country, cacheHit] of [
        ['US', false],
        ['us', true],
        ['de', false],
      ] as const) {
        expect(
          (await client.smartScrape({ ...plain, location: { country } }))
            .cacheHit,
        ).to.equal(cacheHit);
      }
      expect(fetchStub.callCount).to.equal(2);
    });

    it('does not repeat an action chain after a retryable response', async () => {
      fetchStub.callsFake(
        async () => new Response('Unavailable', { status: 500 }),
      );
      const clock = sinon.useFakeTimers();
      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      const plain = { url: 'https://example.com' };
      const cases: [Partial<SmartScrapeRequest>, number][] = [
        [{ actions: [{ type: 'scrape' }] }, 1],
        [{}, 4],
      ];
      for (const [options, calls] of cases) {
        fetchStub.resetHistory();
        const failure = client.smartScrape({ ...plain, ...options });
        const result = failure.catch((error: unknown) => error);
        await clock.runAllAsync();
        expect(await result).to.be.instanceOf(Error);
        expect(fetchStub.callCount).to.equal(calls);
      }
    });

    it('does not cache different requests', async () => {
      fetchStub.callsFake(() =>
        Promise.resolve(
          new Response(JSON.stringify(mockSuccessResponse), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );

      const client = createApiClient(mockConfig);
      await client.smartScrape({ url: 'https://example.com' });
      await client.smartScrape({ url: 'https://other.com' });

      expect(fetchStub.calledTwice).to.be.true;
    });

    it('keys and forwards content-shaping options without header-order collisions', async () => {
      fetchStub.callsFake(async (_url, options) => {
        const body = JSON.parse(String(options.body));
        return new Response(
          JSON.stringify({
            ...mockSuccessResponse,
            content: body.onlyMainContent ? 'main' : 'full',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      const cache = new ResponseCache(mockConfig.cacheTtlMs);
      const cacheSet = sinon.spy(cache, 'set');
      const client = createApiClient(mockConfig, cache);
      const full = await client.smartScrape({
        url: 'https://example.com',
        headers: { 'X-Trace': 'trace-value', 'X-Api-Key': 'TOP-SECRET-123' },
      });
      const main = await client.smartScrape({
        url: 'https://example.com',
        onlyMainContent: true,
        includeTags: ['article'],
        excludeTags: ['nav'],
        headers: { 'X-Api-Key': 'TOP-SECRET-123', 'X-Trace': 'trace-value' },
        waitFor: 1500,
      });
      const fullAgain = await client.smartScrape({
        url: 'https://example.com',
        headers: { 'x-api-key': 'TOP-SECRET-123', 'x-trace': 'trace-value' },
      });

      expect(fetchStub.calledTwice).to.be.true;
      expect(full.content).to.equal('full');
      expect(main.content).to.equal('main');
      expect(fullAgain.content).to.equal('full');
      expect(fullAgain.cacheHit).to.be.true;
      for (const [key] of cacheSet.args) {
        expect(key).not.to.include('x-api-key');
        expect(key).not.to.include('TOP-SECRET-123');
        expect(JSON.parse(key).headers).to.match(/^[0-9a-f]{16}$/);
      }
      expect(JSON.parse(fetchStub.secondCall.args[1].body)).to.deep.equal({
        url: 'https://example.com',
        formats: ['markdown'],
        onlyMainContent: true,
        includeTags: ['article'],
        excludeTags: ['nav'],
        headers: { 'X-Api-Key': 'TOP-SECRET-123', 'X-Trace': 'trace-value' },
        waitFor: 1500,
      });
    });

    it('isolates the cache by each shaping option', async () => {
      fetchStub.callsFake(() =>
        Promise.resolve(
          new Response(JSON.stringify(mockSuccessResponse), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );
      const client = createApiClient(mockConfig);
      const variants: Array<Partial<SmartScrapeRequest>> = [
        { onlyMainContent: true },
        { includeTags: ['article'] },
        { excludeTags: ['nav'] },
        { waitFor: 100 },
        { headers: { 'X-A': 'a' } },
        { headers: { 'X-B': 'a' } },
        { headers: { 'X-A': 'b' } },
      ];

      await client.smartScrape({ url: 'https://example.com' });
      for (const fields of variants) {
        await client.smartScrape({ url: 'https://example.com', ...fields });
      }

      expect(fetchStub.callCount).to.equal(variants.length + 1);
    });

    it('isolates cache entries by API URL when the cache is shared', async () => {
      // Mirrors production where one ResponseCache is owned by the tool
      // registration and reused across requests that can override apiUrl per
      // session. Two backends sharing a token must not share cached responses.
      fetchStub.callsFake(() =>
        Promise.resolve(
          new Response(JSON.stringify(mockSuccessResponse), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );

      const sharedCache = new ResponseCache(60000);
      const clientA = createApiClient(mockConfig, sharedCache);
      const clientB = createApiClient(
        {
          ...mockConfig,
          browserlessApiUrl: 'https://other-backend.example.com',
        },
        sharedCache,
      );

      const first = await clientA.smartScrape({ url: 'https://example.com' });
      const second = await clientB.smartScrape({ url: 'https://example.com' });

      expect(fetchStub.calledTwice).to.be.true;
      expect(first.cacheHit).to.be.false;
      expect(second.cacheHit).to.be.false;
    });

    it('throws ProfileNotFoundError on 404 with profile set', async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({ error: 'Profile "missing" was not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.smartScrape({
          url: 'https://example.com',
          profile: 'missing',
        });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
        expect((err as ProfileNotFoundError).profile).to.equal('missing');
      }
    });

    it('throws ProfileNotFoundError even when 404 body is malformed', async () => {
      // Locks in the deterministic behavior: a 404 with profile set is always
      // treated as profile-not-found, regardless of body shape or parseability.
      fetchStub.resolves(
        new Response('not json at all', {
          status: 404,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.smartScrape({
          url: 'https://example.com',
          profile: 'missing',
        });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
        expect((err as ProfileNotFoundError).profile).to.equal('missing');
      }
    });

    it('does not retry on ProfileNotFoundError', async () => {
      fetchStub.callsFake(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ error: 'Profile "missing" was not found' }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );

      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      try {
        await client.smartScrape({
          url: 'https://example.com',
          profile: 'missing',
        });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
      }
      expect(fetchStub.calledOnce).to.be.true;
    });

    it('isolates cache entries by profile', async () => {
      fetchStub.callsFake(() =>
        Promise.resolve(
          new Response(JSON.stringify(mockSuccessResponse), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      );

      const client = createApiClient(mockConfig);
      const first = await client.smartScrape({
        url: 'https://example.com',
        profile: 'user-a',
      });
      const second = await client.smartScrape({
        url: 'https://example.com',
        profile: 'user-b',
      });
      const third = await client.smartScrape({
        url: 'https://example.com',
        profile: 'user-a',
      });
      const fourth = await client.smartScrape({
        url: 'https://example.com',
      });

      expect(fetchStub.callCount).to.equal(3);
      expect(first.cacheHit).to.be.false;
      expect(second.cacheHit).to.be.false;
      expect(third.cacheHit).to.be.true;
      expect(fourth.cacheHit).to.be.false;
    });

    it('forwards formats array in request body', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.smartScrape({
        url: 'https://example.com',
        formats: ['markdown', 'screenshot', 'pdf', 'links'],
      });

      const body = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(body.formats).to.deep.equal([
        'markdown',
        'screenshot',
        'pdf',
        'links',
      ]);
    });

    it('rejects non-profile 4xx with Server error prefix and does not cache it', async () => {
      // First call: 401 must throw with Server error prefix (so retry
      // suppression catches it) and must not write to the cache.
      fetchStub.resolves(
        new Response('Invalid token', {
          status: 401,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.smartScrape({ url: 'https://example.com' });
        expect.fail('expected Server error');
      } catch (err) {
        expect((err as Error).message).to.match(/^Server error 401:/);
      }

      // Second call: replay the same URL with a 200. If the cache had been
      // poisoned by the 401, we'd see a cache hit and zero further fetches.
      fetchStub.resetHistory();
      fetchStub.resolves(
        new Response(JSON.stringify(mockSuccessResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const result = await client.smartScrape({ url: 'https://example.com' });

      expect(fetchStub.calledOnce).to.be.true;
      expect(result.cacheHit).to.be.false;
    });

    it('throws on 500 errors', async () => {
      fetchStub.resolves(
        new Response('Internal Server Error', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.smartScrape({ url: 'https://example.com' });
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include('Server error 500');
      }
    });
  });

  describe('crawl', () => {
    it('rejects non-profile 4xx with Server error prefix', async () => {
      fetchStub.resolves(
        new Response('Bad Request', {
          status: 400,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.crawl({ url: 'https://example.com' });
        expect.fail('expected Server error');
      } catch (err) {
        expect((err as Error).message).to.match(/^Server error 400:/);
      }
    });

    it('throws ProfileNotFoundError on 404 with profile set', async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({ error: 'Profile "missing-c" was not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.crawl({
          url: 'https://example.com',
          profile: 'missing-c',
        });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
        expect((err as ProfileNotFoundError).profile).to.equal('missing-c');
      }
    });

    it('does not retry on ProfileNotFoundError', async () => {
      fetchStub.callsFake(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ error: 'Profile "missing-c" was not found' }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );

      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      try {
        await client.crawl({
          url: 'https://example.com',
          profile: 'missing-c',
        });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
      }
      expect(fetchStub.calledOnce).to.be.true;
    });
  });

  describe('runFunction', () => {
    it('sends correct request to the /function endpoint', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify({ books: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.runFunction({
        code: 'export default async ({ page }) => ({ data: {}, type: "application/json" })',
        context: { page: 1 },
      });

      expect(fetchStub.calledOnce).to.be.true;
      const [url, options] = fetchStub.firstCall.args;
      expect(url).to.include('https://api.example.com/function');
      expect(url).to.include('token=test-token');
      expect(options.method).to.equal('POST');
      const body = JSON.parse(options.body);
      expect(body.code).to.be.a('string');
      expect(body.context).to.deep.equal({ page: 1 });
    });

    it('returns GenericApiResult with text data for JSON responses', async () => {
      fetchStub.resolves(
        new Response('{"result":"ok"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.runFunction({ code: 'test' });

      expect(result.ok).to.be.true;
      expect(result.statusCode).to.equal(200);
      expect(result.isBinary).to.be.false;
      expect(result.data).to.equal('{"result":"ok"}');
      expect(result.contentType).to.equal('application/json');
    });

    it('returns GenericApiResult with base64 data for binary responses', async () => {
      const pdfBuffer = Buffer.from('fake-pdf');
      fetchStub.resolves(
        new Response(pdfBuffer, {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.runFunction({ code: 'test' });

      expect(result.ok).to.be.true;
      expect(result.isBinary).to.be.true;
      expect(result.data).to.equal(pdfBuffer.toString('base64'));
    });

    it('does not include context when not provided', async () => {
      fetchStub.resolves(
        new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.runFunction({ code: 'test' });

      const body = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(body).to.not.have.property('context');
    });

    it('forwards profile as a query parameter', async () => {
      fetchStub.resolves(
        new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.runFunction({ code: 'test', profile: 'my-login' });

      const [url] = fetchStub.firstCall.args;
      expect(url).to.include('profile=my-login');
    });

    it('throws ProfileNotFoundError on 404 with profile set', async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({ error: 'Profile "missing" was not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.runFunction({ code: 'test', profile: 'missing' });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
        expect((err as ProfileNotFoundError).profile).to.equal('missing');
      }
    });

    it('does not retry on ProfileNotFoundError', async () => {
      fetchStub.callsFake(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({ error: 'Profile "missing" was not found' }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );

      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      try {
        await client.runFunction({ code: 'test', profile: 'missing' });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
      }
      expect(fetchStub.calledOnce).to.be.true;
    });
  });

  describe('download', () => {
    it('sends correct request to the /download endpoint', async () => {
      fetchStub.resolves(
        new Response('csv,data', {
          status: 200,
          headers: {
            'Content-Type': 'text/csv',
            'Content-Disposition': 'attachment; filename="data.csv"',
          },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.download({ code: 'test-code' });

      expect(fetchStub.calledOnce).to.be.true;
      const [url] = fetchStub.firstCall.args;
      expect(url).to.include('https://api.example.com/download');
    });

    it('returns content-disposition header', async () => {
      fetchStub.resolves(
        new Response('csv,data', {
          status: 200,
          headers: {
            'Content-Type': 'text/csv',
            'Content-Disposition': 'attachment; filename="data.csv"',
          },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.download({ code: 'test-code' });

      expect(result.contentDisposition).to.include('data.csv');
      expect(result.isBinary).to.be.false;
      expect(result.data).to.equal('csv,data');
    });

    it('forwards profile as a query parameter', async () => {
      fetchStub.resolves(
        new Response('data', {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.download({ code: 'test-code', profile: 'my-login' });

      const [url] = fetchStub.firstCall.args;
      expect(url).to.include('profile=my-login');
    });

    it('throws ProfileNotFoundError on 404 with profile set', async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({ error: 'Profile "missing" was not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.download({ code: 'test', profile: 'missing' });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
        expect((err as ProfileNotFoundError).profile).to.equal('missing');
      }
    });
  });

  describe('exportPage', () => {
    it('sends correct request to the /export endpoint', async () => {
      fetchStub.resolves(
        new Response('<html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.exportPage({
        url: 'https://example.com',
        gotoOptions: { waitUntil: 'networkidle0' },
        bestAttempt: true,
      });

      expect(fetchStub.calledOnce).to.be.true;
      const [url, options] = fetchStub.firstCall.args;
      expect(url).to.include('https://api.example.com/export');
      expect(url).to.include('token=test-token');
      const body = JSON.parse(options.body);
      expect(body.url).to.equal('https://example.com');
      expect(body.gotoOptions).to.deep.equal({ waitUntil: 'networkidle0' });
      expect(body.bestAttempt).to.be.true;
    });

    it('returns HTML content as text', async () => {
      fetchStub.resolves(
        new Response('<html><body>Hello</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.exportPage({ url: 'https://example.com' });

      expect(result.ok).to.be.true;
      expect(result.isBinary).to.be.false;
      expect(result.data).to.include('Hello');
    });

    it('returns binary content as base64 for ZIP', async () => {
      const zipBuffer = Buffer.from('PK-fake-zip');
      fetchStub.resolves(
        new Response(zipBuffer, {
          status: 200,
          headers: { 'Content-Type': 'application/zip' },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.exportPage({
        url: 'https://example.com',
        includeResources: true,
      });

      expect(result.ok).to.be.true;
      expect(result.isBinary).to.be.true;
      expect(result.data).to.equal(zipBuffer.toString('base64'));
    });

    it('does not include optional fields when not provided', async () => {
      fetchStub.resolves(
        new Response('<html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.exportPage({ url: 'https://example.com' });

      const body = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(body).to.have.property('url');
      expect(body).to.not.have.property('gotoOptions');
      expect(body).to.not.have.property('bestAttempt');
      expect(body).to.not.have.property('includeResources');
    });

    it('throws on 500 errors', async () => {
      fetchStub.resolves(
        new Response('Internal Server Error', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.exportPage({ url: 'https://example.com' });
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include('Server error 500');
      }
    });

    it('forwards profile as a query parameter', async () => {
      fetchStub.resolves(
        new Response('<html></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.exportPage({
        url: 'https://example.com',
        profile: 'my-login',
      });

      const [url] = fetchStub.firstCall.args;
      expect(url).to.include('profile=my-login');
    });

    it('throws ProfileNotFoundError on 404 with profile set', async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({ error: 'Profile "missing" was not found' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.exportPage({
          url: 'https://example.com',
          profile: 'missing',
        });
        expect.fail('expected ProfileNotFoundError');
      } catch (err) {
        expect(err).to.be.instanceOf(ProfileNotFoundError);
        expect((err as ProfileNotFoundError).profile).to.equal('missing');
      }
    });
  });

  describe('getStatus', () => {
    it('returns ok when API is reachable', async () => {
      fetchStub.resolves(new Response('[]', { status: 200 }));

      const client = createApiClient(mockConfig);
      const status = await client.getStatus();

      expect(status.ok).to.be.true;
      expect(status.message).to.equal('Browserless API is reachable');
    });

    it('returns not ok on non-200 status', async () => {
      fetchStub.resolves(new Response('Unauthorized', { status: 401 }));

      const client = createApiClient(mockConfig);
      const status = await client.getStatus();

      expect(status.ok).to.be.false;
      expect(status.message).to.include('401');
    });

    it('returns not ok on network error', async () => {
      fetchStub.rejects(new Error('ECONNREFUSED'));

      const client = createApiClient(mockConfig);
      const status = await client.getStatus();

      expect(status.ok).to.be.false;
      expect(status.message).to.include('ECONNREFUSED');
    });
  });

  describe('search', () => {
    const mockSearchResponse = {
      success: true,
      totalResults: 2,
      data: {
        web: [
          {
            title: 'Result 1',
            url: 'https://example.com/1',
            description: 'First',
          },
          {
            title: 'Result 2',
            url: 'https://example.com/2',
            description: 'Second',
          },
        ],
      },
    };

    it('sends correct request to the /search endpoint', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSearchResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.search({ query: 'test query' });

      expect(fetchStub.calledOnce).to.be.true;
      const [url, options] = fetchStub.firstCall.args;
      expect(url).to.include('https://api.example.com/search');
      expect(url).to.include('token=test-token');
      expect(options.method).to.equal('POST');
      const body = JSON.parse(options.body);
      expect(body.query).to.equal('test query');
    });

    it('returns search response with results', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSearchResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.search({ query: 'test' });

      expect(result.success).to.be.true;
      expect(result.totalResults).to.equal(2);
      expect(result.data.web).to.have.length(2);
    });

    it('includes optional parameters in request', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockSearchResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.search({
        query: 'test',
        limit: 5,
        lang: 'es',
        sources: ['web', 'news'],
        categories: ['github'],
      });

      const body = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(body.limit).to.equal(5);
      expect(body.lang).to.equal('es');
      expect(body.sources).to.deep.equal(['web', 'news']);
      expect(body.categories).to.deep.equal(['github']);
    });

    it('throws on 500 errors', async () => {
      fetchStub.resolves(
        new Response('Internal Server Error', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.search({ query: 'test' });
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include('Server error 500');
      }
    });
  });

  describe('map', () => {
    const mockMapResponse = {
      success: true,
      links: [
        { url: 'https://example.com/', title: 'Home' },
        { url: 'https://example.com/about', title: 'About' },
      ],
    };

    it('sends correct request to the /map endpoint', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockMapResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.map({ url: 'https://example.com' });

      expect(fetchStub.calledOnce).to.be.true;
      const [url, options] = fetchStub.firstCall.args;
      expect(url).to.include('https://api.example.com/map');
      expect(url).to.include('token=test-token');
      expect(options.method).to.equal('POST');
      const body = JSON.parse(options.body);
      expect(body.url).to.equal('https://example.com');
    });

    it('returns map response with links', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockMapResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      const result = await client.map({ url: 'https://example.com' });

      expect(result.success).to.be.true;
      expect(result.links).to.have.length(2);
      expect(result.links![0].url).to.equal('https://example.com/');
    });

    it('includes optional parameters in request', async () => {
      fetchStub.resolves(
        new Response(JSON.stringify(mockMapResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const client = createApiClient(mockConfig);
      await client.map({
        url: 'https://example.com',
        search: 'products',
        limit: 100,
        sitemap: 'only',
        includeSubdomains: false,
      });

      const body = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(body.search).to.equal('products');
      expect(body.limit).to.equal(100);
      expect(body.sitemap).to.equal('only');
      expect(body.includeSubdomains).to.be.false;
    });

    it('throws on 500 errors', async () => {
      fetchStub.resolves(
        new Response('Internal Server Error', {
          status: 500,
          statusText: 'Internal Server Error',
        }),
      );

      const client = createApiClient(mockConfig);
      try {
        await client.map({ url: 'https://example.com' });
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include('Server error 500');
      }
    });
  });

  describe('resilience and recovery', () => {
    const requestId = 'a1a9c240-645d-415a-93fd-21c6e3111fac';
    const workerRefusal = () =>
      new Response(`Too many requests (requestId: ${requestId})`, {
        status: 429,
        headers: { 'Retry-After': '1' },
      });

    it('does not cache a target-site throttle in a successful API response', async () => {
      fetchStub.onFirstCall().resolves(
        new Response(
          JSON.stringify({
            ...mockSuccessResponse,
            ok: false,
            statusCode: 429,
          }),
        ),
      );
      fetchStub
        .onSecondCall()
        .resolves(new Response(JSON.stringify(mockSuccessResponse)));
      const client = createApiClient(mockConfig);
      const request = { url: 'https://example.com/throttled' };
      expect(await client.smartScrape(request)).to.include({
        ok: false,
        statusCode: 429,
      });
      expect(await client.smartScrape(request)).to.include({
        ok: true,
        cacheHit: false,
      });
      expect(fetchStub.callCount).to.equal(2);
    });

    it('retries a worker admission refusal within the export deadline', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      fetchStub.onFirstCall().callsFake(async () => workerRefusal());
      fetchStub.onSecondCall().resolves(new Response('exported'));
      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      const pending = client.exportPage({
        url: 'https://example.com',
        timeout: 5000,
      });
      const observed = pending.catch((error: unknown) => error);
      await clock.tickAsync(999);
      expect(fetchStub.callCount).to.equal(1);
      await clock.tickAsync(1);
      expect(await observed).to.deep.include({ ok: true, data: 'exported' });
      expect(fetchStub.callCount).to.equal(2);
      expect(
        new URL(fetchStub.secondCall.args[0]).searchParams.get('timeout'),
      ).to.equal('4000');
    });

    it('preserves worker status and correlation when the retry cannot fit', async () => {
      fetchStub.callsFake(async () => workerRefusal());
      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      const error: unknown = await client
        .search({ query: 'test', timeout: 900 })
        .catch((error: unknown) => error);
      expect(error).to.include({
        apiStatus: 429,
        limit: 'shared_worker_queue',
        requestId,
        retryAfter: 1,
      });
      expect(fetchStub.callCount).to.equal(1);
    });

    it('does not retry rate limits whose body cannot be read', async () => {
      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      for (const [status, limit] of [
        [429, 'unknown'],
        [439, 'plan_limit'],
      ] as const) {
        const res = new Response(null, {
          status,
          headers: { 'Retry-After': '2' },
        });
        sinon.stub(res, 'text').rejects(new TypeError('terminated'));
        fetchStub.resetHistory();
        fetchStub.resolves(res);
        const error: unknown = await client
          .search({ query: 'test', timeout: 3000 })
          .catch((err: unknown) => err);
        expect(error).to.include({ apiStatus: status, limit, retryAfter: 2 });
        expect(fetchStub.callCount).to.equal(1);
      }
    });

    it('bounds queued retries and releases capacity on cancellation', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      fetchStub.callsFake(async () => workerRefusal());
      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      const controller = new AbortController();
      const search = (signal?: AbortSignal) =>
        client
          .search({ query: 'test', timeout: 5000 }, signal)
          .catch((error: unknown) => error);
      const queued = Array.from({ length: 16 }, () =>
        search(controller.signal),
      );
      await clock.tickAsync(0);
      const overflow = await search();
      expect(overflow).to.include({ limit: 'shared_worker_queue', requestId });
      expect(fetchStub.callCount).to.equal(17);
      controller.abort();
      expect(await Promise.all(queued)).to.deep.equal(
        Array(16).fill(controller.signal.reason),
      );

      const accepted = search();
      await clock.tickAsync(1000);
      expect(await accepted).to.include({
        limit: 'shared_worker_queue',
        requestId,
      });
      await clock.tickAsync(2000);
      expect(fetchStub.callCount).to.equal(19); // One retry, even when it is refused again.
    });

    it('never retries a plan limit or an action-bearing scrape', async () => {
      const client = createApiClient({ ...mockConfig, maxRetries: 3 });
      fetchStub
        .onFirstCall()
        .resolves(
          new Response(
            `{"error":"Account live-browser concurrency limit reached. (requestId: ${requestId})"}`,
            { status: 429 },
          ),
        );
      fetchStub.onSecondCall().callsFake(async () => workerRefusal());
      const plan: unknown = await client
        .search({ query: 'test' })
        .catch((error: unknown) => error);
      expect(plan).to.include({ limit: 'plan_limit', requestId });
      const action: unknown = await client
        .smartScrape({
          url: 'https://example.com',
          actions: [{ type: 'scroll' }],
        })
        .catch((error: unknown) => error);
      expect(action).to.include({ limit: 'shared_worker_queue', requestId });
      expect(fetchStub.callCount).to.equal(2);
    });

    it('retries a worker refusal with a zero-second delay inside a subsecond budget', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      fetchStub.onFirstCall().resolves(
        new Response(`Too many requests (requestId: ${requestId})`, {
          status: 429,
          headers: { 'Retry-After': '0' },
        }),
      );
      fetchStub.onSecondCall().resolves(new Response('exported'));
      const client = createApiClient({ ...mockConfig, maxRetries: 1 });
      const result = client
        .exportPage({ url: 'https://example.com', timeout: 800 })
        .catch((err: unknown) => err);
      await clock.tickAsync(1);
      expect(await result).to.include({ ok: true, data: 'exported' });
      expect(fetchStub.callCount).to.equal(2);
    });

    it('allows bounded HTTP transit after the worker execution budget', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      fetchStub.callsFake(async (_url: string, init: RequestInit) => {
        await clock.tickAsync(5150);
        init.signal?.throwIfAborted();
        return new Response('exported');
      });
      const client = createApiClient({ ...mockConfig, maxRetries: 1 });
      expect(
        await client.exportPage({ url: 'https://example.com', timeout: 5000 }),
      ).to.include({ ok: true, data: 'exported' });
      expect(fetchStub.callCount).to.equal(1);
    });

    it('parses delta-seconds and HTTP-date Retry-After headers', () => {
      expect(parseRetryAfterMs('5')).to.equal(5000);
      expect(parseRetryAfterMs('0')).to.equal(0);
      expect(parseRetryAfterMs('')).to.equal(undefined);
      expect(parseRetryAfterMs(null)).to.equal(undefined);
      expect(parseRetryAfterMs('invalid')).to.equal(undefined);
      const now = Date.parse('2026-12-18T12:00:00Z');
      expect(parseRetryAfterMs('Fri, 18 Dec 2026 12:00:07 GMT', now)).to.equal(
        7000,
      );
      expect(parseRetryAfterMs('Fri, 18 Dec 2026 11:59:55 GMT', now)).to.equal(
        undefined,
      );
    });

    it('surfaces Retry-After hint on 429 without retrying', async () => {
      fetchStub.resolves(
        new Response('Too Many Requests', {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'Retry-After': '7' },
        }),
      );

      const client = createApiClient({ ...mockConfig, maxRetries: 2 });
      try {
        await client.search({ query: 'test' });
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as Error).message).to.include(
          'limit: unknown; retry_after: 7s',
        );
        expect(fetchStub.callCount).to.equal(1);
      }
    });

    it('retries transient SearXNG upstream_timeout and recovers on next attempt', async () => {
      fetchStub
        .onFirstCall()
        .resolves(
          new Response(
            JSON.stringify({
              success: false,
              totalResults: 0,
              data: {},
              error: 'SearXNG timed out',
              errorCode: 'upstream_timeout',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        )
        .onSecondCall()
        .resolves(
          new Response(
            JSON.stringify({
              success: true,
              totalResults: 1,
              data: {
                web: [{ title: 'Result', url: 'https://example.com' }],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );

      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      try {
        const client = createApiClient({ ...mockConfig, maxRetries: 2 });
        const promise = client.search({ query: 'browserless' });
        await clock.tickAsync(3000);
        const res = await promise;
        expect(res.success).to.equal(true);
        expect(res.totalResults).to.equal(1);
        expect(fetchStub.callCount).to.equal(2);
      } finally {
        clock.restore();
      }
    });

    it('returns the final SearXNG failure response after exhausting retries', async () => {
      fetchStub.callsFake(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              totalResults: 0,
              data: {},
              error: 'Upstream unavailable',
              errorCode: 'upstream_unavailable',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );

      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      try {
        const client = createApiClient({ ...mockConfig, maxRetries: 1 });
        const promise = client.search({ query: 'browserless' });
        await clock.tickAsync(3000);
        const res = await promise;
        expect(res.success).to.equal(false);
        expect(res.errorCode).to.equal('upstream_unavailable');
        expect(fetchStub.callCount).to.equal(2);
      } finally {
        clock.restore();
      }
    });

    it('converts client-side fetch timeout into a non-retried TIMEOUT error', async () => {
      fetchStub.callsFake(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(
                new DOMException('This operation was aborted', 'AbortError'),
              );
            });
          }),
      );

      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      try {
        const client = createApiClient({
          ...mockConfig,
          requestTimeout: 1000,
          maxRetries: 3,
        });
        const promise = client.map({ url: 'https://slow.example' });
        const settled = promise.then(
          () => undefined,
          (err: unknown) => err,
        );
        await clock.tickAsync(7000);
        const err = (await settled) as Error & { code?: string };
        expect(err).to.be.instanceOf(Error);
        expect(err.code).to.equal('TIMEOUT');
        expect(err.message).to.include('Request timed out after 1000ms');
        expect(fetchStub.callCount).to.equal(1);
      } finally {
        clock.restore();
      }
    });

    /** Response whose body never finishes until the request signal aborts. */
    const stalledBody = (
      signal: AbortSignal | null | undefined,
      status = 200,
      headers: Record<string, string> = {},
    ) =>
      new Response(
        new ReadableStream({
          start(controller) {
            const abort = () =>
              controller.error(
                new DOMException('This operation was aborted', 'AbortError'),
              );
            if (signal?.aborted) abort();
            else signal?.addEventListener('abort', abort, { once: true });
          },
        }),
        { status, headers: { 'Content-Type': 'application/json', ...headers } },
      );

    const fakeClock = () =>
      sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    it('classifies a deadline abort while reading a JSON body as TIMEOUT without retrying', async () => {
      fetchStub.callsFake(async (_url: string, init?: RequestInit) =>
        stalledBody(init?.signal),
      );
      const clock = fakeClock();
      try {
        const client = createApiClient({
          ...mockConfig,
          requestTimeout: 1000,
          maxRetries: 3,
        });
        const settled = client.map({ url: 'https://slow.example' }).then(
          () => undefined,
          (err: unknown) => err,
        );
        await clock.tickAsync(7000);
        const err = (await settled) as Error & { code?: string };
        expect(err.code).to.equal('TIMEOUT');
        expect(err.message).to.include('Request timed out after 1000ms');
        expect(fetchStub.callCount).to.equal(1);
      } finally {
        clock.restore();
      }
    });

    it('classifies a deadline abort while reading a generic body as TIMEOUT without retrying', async () => {
      fetchStub.callsFake(async (_url: string, init?: RequestInit) =>
        stalledBody(init?.signal, 200, { 'Content-Type': 'text/html' }),
      );
      const clock = fakeClock();
      try {
        const client = createApiClient({
          ...mockConfig,
          requestTimeout: 1000,
          maxRetries: 3,
        });
        const settled = client.exportPage({ url: 'https://slow.example' }).then(
          () => undefined,
          (err: unknown) => err,
        );
        await clock.tickAsync(7000);
        const err = (await settled) as Error & { code?: string };
        expect(err.code).to.equal('TIMEOUT');
        expect(fetchStub.callCount).to.equal(1);
      } finally {
        clock.restore();
      }
    });

    it('does not reclassify body read errors that are not aborts', async () => {
      fetchStub.callsFake(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('terminated'));
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      );
      const client = createApiClient({ ...mockConfig, maxRetries: 0 });
      const err = (await client.map({ url: 'https://example.com' }).then(
        () => undefined,
        (e: unknown) => e,
      )) as Error & { code?: string };
      expect(err).to.be.instanceOf(TypeError);
      expect(err.code).to.equal(undefined);
      expect(err.message).to.equal('terminated');
    });

    it('preserves caller cancellation while reading a body', async () => {
      const caller = new AbortController();
      fetchStub.callsFake(async (_url: string, init?: RequestInit) =>
        stalledBody(init?.signal),
      );
      const client = createApiClient({ ...mockConfig, maxRetries: 0 });
      const settled = client
        .performance({ url: 'https://example.com' }, caller.signal)
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
      caller.abort();
      const err = (await settled) as Error & { code?: string };
      expect(err.name).to.equal('AbortError');
      expect(err.code).not.to.equal('TIMEOUT');
      expect(fetchStub.callCount).to.equal(1);
    });

    it('does not retry a deadline timeout through a custom shouldRetry predicate', async () => {
      fetchStub.callsFake(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(
                new DOMException('This operation was aborted', 'AbortError'),
              );
            });
          }),
      );
      const clock = fakeClock();
      try {
        const client = createApiClient({
          ...mockConfig,
          requestTimeout: 1000,
          maxRetries: 3,
        });
        const settled = client.getCrawl('crawl-1').then(
          () => undefined,
          (err: unknown) => err,
        );
        await clock.tickAsync(30000);
        const err = (await settled) as Error & { code?: string };
        expect(err.code).to.equal('TIMEOUT');
        expect(fetchStub.callCount).to.equal(1);
      } finally {
        clock.restore();
      }
    });

    it('honors Retry-After from a custom response handler', async () => {
      fetchStub
        .onFirstCall()
        .resolves(
          new Response('busy', {
            status: 503,
            headers: { 'Retry-After': '4' },
          }),
        )
        .onSecondCall()
        .resolves(
          new Response(JSON.stringify({ status: 'completed', pages: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      const clock = fakeClock();
      try {
        const client = createApiClient({ ...mockConfig, maxRetries: 2 });
        const promise = client.getCrawl('crawl-1');
        await clock.tickAsync(3000);
        expect(fetchStub.callCount).to.equal(1);
        await clock.tickAsync(1500);
        await promise;
        expect(fetchStub.callCount).to.equal(2);
      } finally {
        clock.restore();
      }
    });
  });
});
