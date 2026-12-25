import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { z } from 'zod';
import { registerSearchTool } from '../../src/tools/search.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import type { McpConfig } from '../../src/@types/types.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
  transport: 'stdio',
  port: 8080,
  requestTimeout: 30000,
  maxRetries: 0,
  cacheTtlMs: 0,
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

const mockContext = {
  reportProgress: sinon.stub().resolves(),
  signal: new AbortController().signal,
  log: {
    debug: sinon.stub(),
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
  },
  session: undefined,
  client: { version: undefined },
  streamContent: sinon.stub().resolves(),
  elicit: sinon.stub().resolves({ action: 'cancel' }),
};

describe('browserless_search tool', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
    mockContext.reportProgress.resetHistory();
  });

  afterEach(() => {
    sinon.restore();
  });

  function getToolExecute(server: FastMCP) {
    const addToolSpy = sinon.spy(server, 'addTool');
    registerSearchTool(server, mockConfig);
    return addToolSpy.firstCall.args[0].execute;
  }

  it('registers the tool on the server', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    expect(() => registerSearchTool(server, mockConfig)).to.not.throw();
  });

  for (const complianceMode of [false, true]) {
    it(`omits an unrequested search limit in ${complianceMode ? 'compliant' : 'full'} mode`, async () => {
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const spy = sinon.spy(server, 'addTool');
      registerSearchTool(server, { ...mockConfig, complianceMode });
      const tool = spy.firstCall.args[0];
      const params = (
        tool.parameters as z.ZodType<Record<string, unknown>>
      ).parse({
        query: 'test query',
      });
      fetchStub.resolves(
        new Response(
          JSON.stringify({
            success: true,
            totalResults: 0,
            data: {},
          }),
        ),
      );

      await tool.execute(params, mockContext);

      const body = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(body.query).to.equal('test query');
      expect(body).not.to.have.own.property('limit');
      expect(params).not.to.have.own.property('limit');
    });
  }

  it('publishes an optional plan-capped limit with unchanged input bounds', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    registerSearchTool(server, mockConfig);
    const schema = spy.firstCall.args[0].parameters as z.ZodType;

    for (const [limit, accepted] of [
      [1, true],
      [100, true],
      [0, false],
      [101, false],
      [1.5, false],
    ]) {
      expect(
        schema.safeParse({ query: 'test', limit }).success,
        `limit ${limit}`,
      ).to.equal(accepted);
    }
    const limit = z.toJSONSchema(schema).properties?.limit;
    expect(limit).not.to.have.property('default');
    expect(limit).to.have.property(
      'description',
      "Maximum number of results to return. Omit to use the default: 10, or your plan's maximum when that is lower. A value above your plan's maximum is rejected.",
    );
  });

  for (const limit of [undefined, 5]) {
    it(`reports ${limit === undefined ? 'no implicit limit' : 'the explicit limit'} in search analytics`, async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({
            success: true,
            totalResults: 0,
            data: {},
          }),
        ),
      );
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const spy = sinon.spy(server, 'addTool');
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      registerSearchTool(server, mockConfig, analytics);
      const tool = spy.firstCall.args[0];
      const schema = tool.parameters as z.ZodType<Record<string, unknown>>;
      const params = schema.parse(
        limit === undefined ? { query: 'test' } : { query: 'test', limit },
      );

      await tool.execute(params, mockContext);

      expect(fire.firstCall.args[2].limit).to.equal(limit);
    });
  }

  it('reports generic search failure as unclassified without changing its coarse category', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: false,
          totalResults: 0,
          data: {},
          error: 'private query cookie=secret ' + 'x'.repeat(600),
        }),
      ),
    );
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    registerSearchTool(server, mockConfig, analytics);
    try {
      await spy.firstCall.args[0].execute({ query: 'test' }, mockContext);
    } catch {
      /* assert event */
    }
    expect(fire.calledOnce).to.equal(true);
    const props = fire.firstCall.args[2];
    expect(props).to.include({
      success: false,
      error_reason: 'unknown',
      error_source: 'unknown',
      error_message: 'Unclassified search failure.',
      error_category: 'user_error',
    });
    expect(JSON.stringify(props)).not.to.match(/secret|private|xxx/);
  });

  it('preserves safe structured search diagnostics without inventing status provenance', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: false,
          totalResults: 0,
          data: {},
          error: { code: 'FORBIDDEN', status: 403, message: 'private' },
        }),
      ),
    );
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    registerSearchTool(server, mockConfig, analytics);
    try {
      await spy.firstCall.args[0].execute({ query: 'test' }, mockContext);
    } catch {
      /* assert event */
    }
    expect(fire.calledOnce).to.equal(true);
    expect(fire.firstCall.args[2]).to.include({
      error_reason: 'forbidden',
      error_source: 'unknown',
      error_code: 'FORBIDDEN',
      error_status_code: 403,
      error_status_origin: 'unknown',
    });
    expect(fire.firstCall.args[2].error_message).not.to.include('Unclassified');
  });

  async function searchEvent(body: Record<string, unknown>) {
    fetchStub.resolves(new Response(JSON.stringify(body)));
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    registerSearchTool(server, mockConfig, analytics);
    try {
      await spy.firstCall.args[0].execute({ query: 'test' }, mockContext);
    } catch {
      /* assert event */
    }
    expect(fire.calledOnce).to.equal(true);
    return fire.firstCall.args[2];
  }

  for (const [errorCode, reason] of [
    ['upstream_timeout', 'timeout'],
    ['upstream_unavailable', 'server_error'],
    ['no_results', 'no_results'],
  ] as const) {
    it(`classifies backend errorCode ${errorCode} as ${reason}`, async () => {
      const props = await searchEvent({
        success: false,
        totalResults: 0,
        data: {},
        errorCode,
        error: 'private prose',
        unresponsiveEngines: [{ engine: 'private-engine', reason: 'timeout' }],
      });
      expect(props).to.include({
        success: false,
        error_reason: reason,
        error_source: 'api',
        error_code: errorCode,
      });
      expect(JSON.stringify(props)).not.to.match(/private/);
    });
  }

  it('marks genuine no results while leaving an outage unmarked', async () => {
    const empty = { success: false, totalResults: 0, data: {} };
    expect(await searchEvent({ ...empty, errorCode: 'no_results' })).to.include(
      {
        success: false,
        empty_result: true,
      },
    );
    expect(
      await searchEvent({ ...empty, errorCode: 'upstream_unavailable' }),
    ).not.to.have.property('empty_result');
    expect(
      await searchEvent({
        success: true,
        totalResults: 1,
        data: {
          web: [{ url: 'https://example.com', title: 'Example' }],
        },
      }),
    ).to.have.property('empty_result', false);
  });

  it('ignores errorCode on partial successful results', async () => {
    const props = await searchEvent({
      success: true,
      totalResults: 1,
      data: { web: [{ title: 'A', url: 'https://example.com' }] },
      errorCode: 'upstream_unavailable',
      error: 'partial',
    });
    expect(props.success).to.equal(true);
    expect(props).not.to.have.property('error_reason');
    expect(props).not.to.have.property('error_code');
  });

  for (const errorCode of ['private-opaque-code', ['upstream_unavailable']]) {
    it(`ignores an undocumented or non-string errorCode: ${JSON.stringify(errorCode)}`, async () => {
      const props = await searchEvent({
        success: false,
        totalResults: 0,
        data: {},
        errorCode,
      });
      expect(props).to.include({
        error_reason: 'unknown',
        error_message: 'Unclassified search failure.',
        error_code: 'UNKNOWN',
      });
    });
  }

  it('returns web search results', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: true,
          totalResults: 2,
          data: {
            web: [
              {
                title: 'Result 1',
                url: 'https://example.com/1',
                description: 'First result',
              },
              {
                title: 'Result 2',
                url: 'https://example.com/2',
                description: 'Second result',
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute({ query: 'test query' }, mockContext);

    const content = (result as { content: Content[] }).content;
    expect(content).to.be.an('array');
    expect(content.length).to.be.at.least(2);

    const mainContent = content[0] as { type: string; text: string };
    expect(mainContent.text).to.include('Web Results');
    expect(mainContent.text).to.include('Result 1');
    expect(mainContent.text).to.include('Result 2');
  });

  it('sends correct request to /search endpoint', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: true,
          totalResults: 0,
          data: {},
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    registerSearchTool(server, mockConfig);
    const tool = spy.firstCall.args[0];
    const schema = tool.parameters as z.ZodType<Record<string, unknown>>;
    await tool.execute(
      schema.parse({
        query: 'test query',
        limit: 3,
        lang: 'en',
        sources: ['web', 'news'],
      }),
      mockContext,
    );

    expect(fetchStub.calledOnce).to.be.true;
    const [url, options] = fetchStub.firstCall.args;
    expect(url).to.include('/search');
    expect(url).to.include('token=test-token');
    const body = JSON.parse(options.body);
    expect(body.query).to.equal('test query');
    expect(body.limit).to.equal(3);
    expect(body.lang).to.equal('en');
    expect(body.sources).to.deep.equal(['web', 'news']);
  });

  it('handles news results', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: true,
          totalResults: 1,
          data: {
            news: [
              {
                title: 'News Article',
                url: 'https://news.com/article',
                description: 'Breaking news',
                date: '2024-01-01',
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute(
      { query: 'news', sources: ['news'] },
      mockContext,
    );

    const content = (result as { content: Content[] }).content;
    const mainContent = content[0] as { type: string; text: string };
    expect(mainContent.text).to.include('News Results');
    expect(mainContent.text).to.include('News Article');
  });

  it('handles image results', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: true,
          totalResults: 1,
          data: {
            images: [
              {
                title: 'Image',
                imageUrl: 'https://example.com/image.png',
                url: 'https://example.com',
                imageWidth: 800,
                imageHeight: 600,
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute(
      { query: 'images', sources: ['images'] },
      mockContext,
    );

    const content = (result as { content: Content[] }).content;
    const mainContent = content[0] as { type: string; text: string };
    expect(mainContent.text).to.include('Image Results');
    expect(mainContent.text).to.include('800x600');
  });

  it('throws UserError when search fails', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: false,
          totalResults: 0,
          data: {},
          error: 'Search service unavailable',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    try {
      await execute({ query: 'test' }, mockContext);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('Search failed');
    }
  });

  it('throws UserError when no token is provided', async () => {
    const noTokenConfig = { ...mockConfig, browserlessToken: undefined };
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addToolSpy = sinon.spy(server, 'addTool');
    registerSearchTool(server, noTokenConfig);
    const execute = addToolSpy.firstCall.args[0].execute;

    try {
      await execute({ query: 'test' }, mockContext);
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).to.be.instanceOf(UserError);
      expect((err as Error).message).to.include('No Browserless API token');
    }
  });

  it('reports progress during execution', async () => {
    fetchStub.resolves(
      new Response(
        JSON.stringify({
          success: true,
          totalResults: 0,
          data: {},
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute({ query: 'test' }, mockContext);

    expect(mockContext.reportProgress.calledTwice).to.be.true;
    expect(mockContext.reportProgress.firstCall.args[0]).to.deep.equal({
      progress: 0,
      total: 100,
    });
    expect(mockContext.reportProgress.secondCall.args[0]).to.deep.equal({
      progress: 100,
      total: 100,
    });
  });

  it('rejects whitespace-only search queries during schema validation', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    registerSearchTool(server, mockConfig);
    const schema = spy.firstCall.args[0].parameters as z.ZodType;
    expect(schema.safeParse({ query: '   ' }).success).to.equal(false);
    expect(schema.safeParse({ query: '  browserless  ' }).success).to.equal(
      true,
    );
  });

  for (const [errorCode, expectedHint] of [
    ['upstream_timeout', 'simplify the query'],
    ['upstream_unavailable', 'browserless_smartscraper'],
    ['no_results', 'broaden or simplify'],
  ] as const) {
    it(`includes actionable recovery guidance for ${errorCode}`, async () => {
      fetchStub.resolves(
        new Response(
          JSON.stringify({
            success: false,
            totalResults: 0,
            data: {},
            error: 'backend error',
            errorCode,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const execute = getToolExecute(server);
      try {
        await execute({ query: 'test' }, mockContext);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).to.be.instanceOf(UserError);
        expect((err as Error).message).to.include('Search failed:');
        expect((err as Error).message).to.include(expectedHint);
      }
    });
  }
});
