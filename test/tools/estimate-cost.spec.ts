import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP, UserError } from 'fastmcp';

import {
  EstimateCostOutputSchema,
  EstimateCostParamsSchema,
  PROXY_UNITS_PER_MB,
  estimateCost,
  registerEstimateCostTool,
} from '../../src/tools/estimate-cost.js';
import type { McpConfig } from '../../src/@types/types.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
  transport: 'stdio',
  port: 8080,
  requestTimeout: 30000,
  smartScrapeTimeout: 120000,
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

const url = 'https://example.com';
const estimate = (
  tool: 'browserless_crawl' | 'browserless_smartscraper',
  input: Record<string, unknown> = {},
  assumptions?: Record<string, number>,
) =>
  estimateCost(
    EstimateCostParamsSchema.parse({
      tool,
      input: { url, ...input },
      assumptions,
    }),
    mockConfig,
  );
const range = ({ low, high }: { low: number; high: number }) => [low, high];

describe('browserless_estimate_cost', () => {
  afterEach(() => sinon.restore());

  describe('browserless_smartscraper', () => {
    const scrape = estimate.bind(null, 'browserless_smartscraper');

    it('ranges from a plain fetch to a slow proxied browser by default', () => {
      const { units, breakdown } = scrape();
      expect(range(breakdown.time)).to.deep.equal([0.5, 2]);
      expect(range(breakdown.proxy)).to.deep.equal([0, 2 * PROXY_UNITS_PER_MB]);
      expect(range(breakdown.captcha)).to.deep.equal([0, 0]);
      expect(range(breakdown.extraction)).to.deep.equal([0, 0]);
      expect(range(units)).to.deep.equal([0.5, 14]);
    });

    for (const [seconds, blocks] of [
      [1, 1],
      [30, 1],
      [31, 2],
      [60, 2],
    ])
      it(`rounds ${seconds}s up to ${blocks} increment(s)`, () => {
        const { time } = scrape(
          { formats: ['screenshot'] },
          { durationSeconds: seconds },
        ).breakdown;
        expect(range(time)).to.deep.equal([blocks, blocks]);
      });

    for (const [name, input] of Object.entries({
      screenshot: { formats: ['screenshot'] },
      pdf: { formats: ['pdf'] },
      waitFor: { waitFor: 100 },
      actions: { actions: [{ type: 'scroll' }] },
      profile: { profile: 'work' },
      'location.country': { location: { country: 'us' } },
    }))
      it(`rules out the half-unit plain fetch when ${name} is set`, () => {
        expect(scrape(input).breakdown.time.low).to.equal(1);
      });

    it('keeps the half-unit rate when waitFor is 0 and actions is empty', () => {
      const { time } = scrape({ waitFor: 0, actions: [] }).breakdown;
      expect(time.low).to.equal(0.5);
    });

    it('counts requested waits as a minimum duration', () => {
      const { time } = scrape({
        waitFor: 20_000,
        actions: [{ type: 'wait', milliseconds: 20_000 }],
      }).breakdown;
      expect(range(time)).to.deep.equal([2, 4]);
    });

    it('caps the default duration at the request timeout', () => {
      const { time } = scrape({ timeout: 20_000, waitFor: 30_000 }).breakdown;
      expect(range(time)).to.deep.equal([1, 1]);
    });

    it('adds provided proxy traffic and CAPTCHA solves', () => {
      const { units, breakdown } = scrape(
        { formats: ['screenshot'] },
        { durationSeconds: 45, proxyMb: 2, captchaCount: 1 },
      );
      expect(range(breakdown.proxy)).to.deep.equal([12, 12]);
      expect(range(breakdown.captcha)).to.deep.equal([10, 10]);
      expect(range(units)).to.deep.equal([24, 24]);
    });

    it('adds AI extraction per requested AI format', () => {
      expect(
        range(scrape({ formats: ['summary'] }).breakdown.extraction),
      ).to.deep.equal([1, 6]);
      expect(
        range(
          scrape({
            formats: ['json', 'summary'],
            jsonOptions: { prompt: 'prices' },
          }).breakdown.extraction,
        ),
      ).to.deep.equal([1, 12]);
    });

    it('notes the flat cache-hit price only when maxAge is set', () => {
      const notes = (input = {}) => scrape(input).assumptions.join('\n');
      expect(notes({ maxAge: 1000 })).to.include('A cache hit costs 1 unit');
      expect(notes()).not.to.include('cache hit');
    });
  });

  describe('browserless_crawl', () => {
    const crawl = estimate.bind(null, 'browserless_crawl');

    it("applies the crawl tool's defaults: 100 pages, 1 retry, polling", () => {
      const { units, breakdown, assumptions } = crawl();
      // 100 pages + start + 1 poll; 100 pages x 2 tries x 2 units + start + 62 polls
      expect(range(breakdown.time)).to.deep.equal([102, 463]);
      expect(range(breakdown.proxy)).to.deep.equal([
        0,
        200 * PROXY_UNITS_PER_MB,
      ]);
      expect(range(units)).to.deep.equal([102, 1663]);
      expect(assumptions.join('\n')).to.include('limit of 100');
    });

    it('is exact once every unknown is pinned down', () => {
      const { units } = crawl(
        { limit: 10, maxRetries: 0, waitForCompletion: false },
        { durationSeconds: 31, proxyMb: 5, captchaCount: 2 },
      );
      // 10 pages x 2 units + 1 start + 5 MB x 6 + 2 x 10
      expect(range(units)).to.deep.equal([71, 71]);
    });

    it('never applies the half-unit plain-fetch rate', () => {
      const { time } = crawl({
        limit: 1,
        waitForCompletion: false,
      }).breakdown;
      expect(time.low).to.equal(2);
    });

    it('scales status requests with the polling options', () => {
      const { time } = crawl(
        { limit: 1, maxRetries: 0, pollInterval: 1000, maxWaitTime: 10_000 },
        { durationSeconds: 5 },
      ).breakdown;
      expect(range(time)).to.deep.equal([3, 14]);
    });

    it('adds a status request per extra 1,000 pages of results', () => {
      const { time } = crawl({ limit: 2500 }).breakdown;
      expect(time.low).to.equal(2500 + 1 + 3);
    });

    it('uses scrapeOptions.waitFor as the minimum time per page', () => {
      const { time } = crawl({
        limit: 1,
        waitForCompletion: false,
        scrapeOptions: { waitFor: 31_000 },
      }).breakdown;
      expect(time.low).to.equal(3);
    });
  });

  it('adds a monthly total only when a frequency is given', () => {
    expect(estimate('browserless_smartscraper').monthly).to.equal(undefined);
    expect(
      estimate(
        'browserless_smartscraper',
        {},
        { durationSeconds: 5, proxyMb: 0.1, runsPerMonth: 30 },
      ).monthly,
    ).to.deep.equal({ runsPerMonth: 30, low: 33, high: 48 });
  });

  it('rejects input the target tool would reject, naming the field', () => {
    expect(() => estimate('browserless_crawl', { limit: 0 }))
      .to.throw(UserError)
      .with.property('message')
      .that.includes('browserless_crawl')
      .and.includes('limit');
    expect(() =>
      estimate('browserless_smartscraper', { formats: ['json'] }),
    ).to.throw(UserError, 'jsonOptions');
    expect(() =>
      estimate('browserless_crawl', { url: 'ftp://example.com' }),
    ).to.throw(UserError, 'Invalid URL protocol');
  });

  it('rejects other tools and unknown assumptions', () => {
    const parse = (value: object) =>
      EstimateCostParamsSchema.safeParse({ input: { url }, ...value }).success;
    expect(parse({ tool: 'browserless_agent' })).to.equal(false);
    expect(
      parse({ tool: 'browserless_crawl', assumptions: { proxyMB: 1 } }),
    ).to.equal(false);
  });

  it('answers without any network request and matches its output schema', async () => {
    const fetchStub = sinon
      .stub(globalThis, 'fetch')
      .rejects(new Error('no network'));
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const addTool = sinon.spy(server, 'addTool');
    registerEstimateCostTool(server, mockConfig);
    const tool = addTool.firstCall.args[0];

    expect(tool.annotations).to.include({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    for (const target of ['browserless_crawl', 'browserless_smartscraper']) {
      const result = (await tool.execute(
        {
          tool: target,
          input: { url },
          assumptions: { runsPerMonth: 4 },
        } as never,
        {
          reportProgress: sinon.stub().resolves(),
          log: { debug() {}, error() {}, info() {}, warn() {} },
          session: undefined,
          client: { version: undefined },
        } as never,
      )) as {
        content: { text: string }[];
        structuredContent: Record<string, unknown>;
      };
      expect(
        EstimateCostOutputSchema.strict().parse(result.structuredContent),
      ).to.deep.equal(result.structuredContent);
      expect(result.content[0].text)
        .to.include(target)
        .and.include('- Time:')
        .and.include('- Proxy:')
        .and.include('- CAPTCHA:')
        .and.include('Monthly, at 4 runs');
    }
    expect(fetchStub.called).to.equal(false);
  });
});
