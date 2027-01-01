import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP } from 'fastmcp';
import type { Content } from 'fastmcp';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { registerProfilesTool } from '../../src/tools/profiles.js';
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

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

describe('browserless_profiles tool', () => {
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
    registerProfilesTool(server, mockConfig);
    return addToolSpy.firstCall.args[0].execute;
  }

  for (const profiles of [
    [],
    [{ name: 'test', cookieCount: 0, originCount: 0 }],
  ]) {
    it(`reports profile-list emptiness for ${profiles.length} profiles`, async () => {
      fetchStub.resolves(jsonResponse(profiles));
      const server = new FastMCP({ name: 'test', version: '0.1.0' });
      const spy = sinon.spy(server, 'addTool');
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      registerProfilesTool(server, mockConfig, analytics);
      await spy.firstCall.args[0].execute({}, mockContext);
      expect(fire.firstCall.args[2]).to.have.property(
        'empty_result',
        profiles.length === 0,
      );
      expect(fire.firstCall.args[2]).to.have.property('site_filter', false);
    });
  }

  it('registers the tool on the server', () => {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    expect(() => registerProfilesTool(server, mockConfig)).to.not.throw();
  });

  it('GETs /profiles and lists each profile by name', async () => {
    fetchStub.resolves(
      jsonResponse([
        {
          id: 'bp_1',
          name: 'github',
          cookieCount: 12,
          originCount: 3,
          lastUsedAt: '2026-07-14T00:00:00.000Z',
          createdAt: '2026-07-10T00:00:00.000Z',
          updatedAt: '2026-07-10T00:00:00.000Z',
        },
        {
          id: 'bp_2',
          name: 'vanta',
          cookieCount: 0,
          originCount: 1,
          lastUsedAt: null,
          createdAt: '2026-07-11T00:00:00.000Z',
          updatedAt: '2026-07-11T00:00:00.000Z',
        },
      ]),
    );

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute({}, mockContext);

    const [url, options] = fetchStub.firstCall.args;
    expect(url).to.include('/profiles');
    expect(url).to.include('token=test-token');
    expect(options.method).to.equal('GET');

    const text = (result as { content: Content[] }).content[0] as {
      text: string;
    };
    expect(text.text).to.include('Saved Profiles (2)');
    expect(text.text).to.include(
      '- github — sites not recorded — saved 2026-07-10, last used: 2026-07-14 (12 cookies, 3 origins)',
    );
    expect(text.text).to.include(
      '- vanta — sites not recorded — saved 2026-07-11, last used: never used (0 cookies, 1 origins)',
    );
  });

  it('passes limit/offset as query params', async () => {
    fetchStub.resolves(jsonResponse([]));

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    await execute({ limit: 5, offset: 10 }, mockContext);

    const [url] = fetchStub.firstCall.args;
    expect(url).to.include('limit=5');
    expect(url).to.include('offset=10');
  });

  describe('sites', () => {
    const profile = (
      name: string,
      domain?: string,
      stateUpdatedAt?: string,
    ) => ({
      name,
      cookieCount: 2,
      originCount: 0,
      updatedAt: '2026-12-29T00:00:00.000Z',
      stateUpdatedAt,
      domainAuth: domain
        ? [
            {
              domain,
              lastSignIn: {
                outcome: 'login_required',
                observedAt: '2026-12-21T00:00:00.000Z',
              },
            },
          ]
        : undefined,
    });

    for (const site of [
      'shop.com',
      'https://www.shop.com/login',
      'WWW.shop.com',
    ]) {
      it(`matches whole domain labels and orders saved dates for ${site}`, async () => {
        fetchStub.resolves(
          jsonResponse([
            profile('old', 'shop.com', '2026-12-01T00:00:00.000Z'),
            profile('unrelated', 'myshop.com'),
            profile('new', 'www.shop.com', '2026-12-22T00:00:00.000Z'),
            profile('legacy'),
          ]),
        );
        const execute = getToolExecute(
          new FastMCP({ name: 'test', version: '0.1.0' }),
        );
        const result = await execute({ site }, mockContext);
        const { text } = (result as { content: [{ text: string }] }).content[0];
        expect(fetchStub.firstCall.args[0]).to.include('limit=1000');
        expect(text).to.include(
          'www.shop.com (last seen signed out 2026-12-21)',
        );
        expect(text).to.include('saved 2026-12-22');
        expect(text).to.match(/- new[^\n]+\n- old/);
        expect(text).to.include('legacy');
        expect(text).not.to.match(/unrelated|expired|expiring|valid/);
      });
    }

    it('caps the site list, ranks the requested site and results first, and hides child domains', async () => {
      const observedAt = '2026-12-21T00:00:00.000Z';
      fetchStub.resolves(
        jsonResponse([
          {
            ...profile('multi'),
            domainAuth: [
              ...Array.from({ length: 6 }, (_, i) => ({
                domain: `other${i}.com`,
              })),
              {
                domain: 'verify.com',
                lastSignIn: { outcome: 'challenge', observedAt },
              },
              {
                domain: 'account.com',
                lastSignIn: { outcome: 'authenticated', observedAt },
              },
              { domain: 'www.shop.com' },
              { domain: 'shop.com' },
            ],
          },
        ]),
      );
      const execute = getToolExecute(
        new FastMCP({ name: 'test', version: '0.1.0' }),
      );
      const result = await execute({ site: 'shop.com' }, mockContext);
      const { text } = (result as { content: [{ text: string }] }).content[0];
      expect(text).to.include(
        '- multi — shop.com, verify.com (last seen blocked by a check 2026-12-21), account.com (last seen signed in 2026-12-21), other0.com, other1.com, +4 more sites —',
      );
      expect(text).not.to.include('www.shop.com');
    });

    it('displays a sign-in result recorded only on a child domain', async () => {
      fetchStub.resolves(
        jsonResponse([
          {
            ...profile('shop-login'),
            domainAuth: [
              { domain: 'shop.com' },
              {
                domain: 'www.shop.com',
                lastSignIn: {
                  outcome: 'authenticated',
                  observedAt: '2026-12-21T00:00:00.000Z',
                },
              },
            ],
          },
        ]),
      );
      const execute = getToolExecute(
        new FastMCP({ name: 'test', version: '0.1.0' }),
      );
      const result = await execute({ site: 'www.shop.com' }, mockContext);
      const { text } = (result as { content: [{ text: string }] }).content[0];
      expect(text).to.include('last seen signed in 2026-12-21');
    });

    it('paginates after filtering and sorting by saved date', async () => {
      fetchStub.resolves(
        jsonResponse([
          profile('old', 'shop.com', '2026-12-01T00:00:00.000Z'),
          profile('middle', 'shop.com', '2026-12-22T00:00:00.000Z'),
          profile('newest', 'shop.com'),
        ]),
      );
      const execute = getToolExecute(
        new FastMCP({ name: 'test', version: '0.1.0' }),
      );
      const result = await execute(
        { site: 'shop.com', offset: 1, limit: 1 },
        mockContext,
      );
      const { text } = (result as { content: [{ text: string }] }).content[0];
      const { searchParams } = new URL(fetchStub.firstCall.args[0]);
      expect(searchParams.get('limit')).to.equal('1000');
      expect(searchParams.has('offset')).to.equal(false);
      expect(text)
        .to.include('- middle —')
        .and.not.to.match(/- (old|newest) —/);
    });

    it('reports an exhausted page separately from a site with no matches', async () => {
      fetchStub.resolves(jsonResponse([profile('shop-login', 'shop.com')]));
      const execute = getToolExecute(
        new FastMCP({ name: 'test', version: '0.1.0' }),
      );
      const result = await execute(
        { site: 'shop.com', offset: 1 },
        mockContext,
      );
      const { text } = (result as { content: [{ text: string }] }).content[0];
      expect(text)
        .to.include('No more matching profiles')
        .and.not.to.include('No saved profile lists the requested site');
    });

    for (const site of ['shop.com', 'not a URL']) {
      it(`keeps unknown coverage distinct from having no profiles for ${site}`, async () => {
        fetchStub.resolves(
          jsonResponse([
            profile('other', 'other.com'),
            ...Array.from({ length: 21 }, (_, i) => profile(`legacy-${i}`)),
          ]),
        );
        const server = new FastMCP({ name: 'test', version: '0.1.0' });
        const spy = sinon.spy(server, 'addTool');
        const analytics = new AnalyticsHelper(false);
        const fire = sinon.stub(analytics, 'fireToolRequest');
        registerProfilesTool(server, mockConfig, analytics);
        const result = await spy.firstCall.args[0].execute(
          { site },
          mockContext,
        );
        const { text } = (result as { content: [{ text: string }] }).content[0];
        expect(text)
          .to.include('No saved profile lists the requested site')
          .and.include('keeps its login only in page storage')
          .and.include('Call again without `site`')
          .and.include('legacy-19, +1 more')
          .and.not.to.match(/No saved profiles for this token|legacy-20/);
        const props = fire.firstCall.args[2];
        expect(props).to.have.property('site_filter', true);
        expect(JSON.stringify(props)).not.to.include(site);
      });
    }
  });

  it('reports an empty list clearly', async () => {
    fetchStub.resolves(jsonResponse([]));

    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const execute = getToolExecute(server);

    const result = await execute({}, mockContext);

    const text = (result as { content: Content[] }).content[0] as {
      text: string;
    };
    expect(text.text).to.include('No saved profiles');
    expect(text.text).to.include('profile-import');
  });
});
