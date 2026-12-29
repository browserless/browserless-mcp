import { createHash } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import { SQSClient, SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { expect } from 'chai';
import sinon from 'sinon';
import { getConfig } from '../../src/config.js';
import type { accountQuery } from '../../src/lib/account-api.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import {
  ConnectorAnalyticsHelper,
  ConnectorConsent,
  createAnalyticsHelper,
  toConnectorEventProps,
} from '../../src/lib/connector-analytics.js';
import { djb2 } from '../../src/lib/utils.js';

const token = 'synthetic-connector-key-0123456789';
const queue = 'https://sqs.example.com/queue';
const region = 'us-east-1';
const config = { requestTimeout: 100, maxRetries: 0 };

describe('connector event properties', () => {
  it('keeps only the documented fields and the website hostname', () => {
    const allowed = {
      tool: 'browserless_read_page',
      success: false,
      duration_ms: 3,
      analytics_version: 2,
      error_category: 'http_error',
      status_code: 403,
      error_code: 'FORBIDDEN',
      error_reason: 'forbidden',
      error_source: 'api',
      client_name: 'app',
      client_version: 'v'.repeat(128),
      client_family: 'openai',
      auth_method: 'api_key_header',
      transport: 'streamable-http',
      limit: 3,
      sources: ['web'],
      categories: ['news'],
      device: 'desktop',
      custom_config: false,
      include_resources: true,
      profile_used: false,
      sitemap_mode: 'include',
      size: 10,
      total_results: 2,
      links_found: 2,
      empty_result: false,
    };
    const dropped = Object.fromEntries(
      [
        'token',
        'query',
        'api_url',
        'source',
        'usage_mode',
        'user_agent',
        'user_agent_family',
        '_prompt',
        'ok',
        'content_type',
        'session_reused',
        'session_age_ms',
        'error_message',
        'error_status_code',
        'error_status_origin',
        'failed_method',
        'failed_command_index',
        'retryable',
        'unknown_new_prop',
        'mcp_run_id',
        'mcp_session_ref',
      ].map((key) => [key, 'CONNECTORSENTINELQUERY']),
    );
    expect(
      toConnectorEventProps({
        ...allowed,
        ...dropped,
        url: 'https://Sub.Example.com/path?x=secret',
        surface: 'full',
      }),
    ).to.deep.equal({
      ...allowed,
      url: 'sub.example.com',
      surface: 'connector',
    });
  });

  it('omits an absent or invalid URL', () => {
    for (const props of [{}, { url: 'not a url' }])
      expect(toConnectorEventProps(props)).to.deep.equal({
        surface: 'connector',
      });
  });

  it('keeps rate-limit status and a worker correlation ID without publishing free text', () => {
    const worker = {
      success: false,
      error_code: 'RATE_LIMITED',
      rate_limit_scope: 'shared_worker_queue',
      error_status_code: 429,
      error_status_origin: 'api',
      retry_after_seconds: 1,
      upstream_request_id: 'a1a9c240-645d-415a-93fd-21c6e3111fac',
    };
    expect(
      toConnectorEventProps({ ...worker, error_message: 'private body' }),
    ).to.deep.equal({ ...worker, surface: 'connector' });
    expect(
      toConnectorEventProps({ ...worker, upstream_request_id: 'private body' }),
    ).not.to.have.property('upstream_request_id');
    expect(
      toConnectorEventProps({ ...worker, error_status_code: 'private body' }),
    ).not.to.have.property('error_status_code');
  });

  it('truncates client attribution by code point before escaping unsafe characters', () => {
    expect(
      toConnectorEventProps({ client_name: 'a'.repeat(200) }).client_name,
    ).to.equal('a'.repeat(128));
    expect(
      toConnectorEventProps({
        client_name: '😀'.repeat(200),
        client_version: 'a\u0000b\u202ec',
      }),
    ).to.deep.equal({
      client_name: '😀'.repeat(128),
      client_version: 'a\\u0000b\\u202ec',
      surface: 'connector',
    });
  });
});

describe('ConnectorConsent', () => {
  let query: sinon.SinonStub;
  let clock: number;
  let consent: ConnectorConsent;

  it('bounds outstanding consent lookups along with queue sends', () => {
    const lookup = sinon.stub().returns(new Promise(() => {}));
    const helper = new ConnectorAnalyticsHelper(
      true,
      queue,
      region,
      new ConnectorConsent(config, lookup),
    );
    for (let i = 0; i <= 500; i++)
      helper.fireToolRequest(`${token}-${i}`, 'test', {});
    expect(lookup.callCount).to.equal(500);
  });

  beforeEach(() => {
    query = sinon.stub();
    clock = 0;
    consent = new ConnectorConsent(
      config,
      query as typeof accountQuery,
      () => clock,
    );
  });

  for (const answer of [true, false, null, 'true', undefined]) {
    it(`uses the correct consent TTL for ${JSON.stringify(answer)}`, async () => {
      query.resolves(
        answer === undefined ? {} : { mcpConnectorAnalytics: answer },
      );
      expect(await consent.allowed(token)).to.equal(answer === true);
      query.resolves({ mcpConnectorAnalytics: answer !== true });
      clock = typeof answer === 'boolean' ? 299_999 : 59_999;
      expect(await consent.allowed(token)).to.equal(answer === true);
      expect(query.callCount).to.equal(1);
      clock += 2;
      expect(await consent.allowed(token)).to.equal(answer !== true);
      expect(query.callCount).to.equal(2);
    });
  }

  it('fails closed on a timeout or API error, caches the denial briefly and never logs the error', async () => {
    const logs = ['log', 'warn', 'error'].map((method) =>
      sinon.spy(console, method as 'log' | 'warn' | 'error'),
    );
    try {
      query.rejects(Object.assign(new Error(token), { name: 'AbortError' }));
      expect(await consent.allowed(token)).to.equal(false);
      clock = 59_000;
      expect(await consent.allowed(token)).to.equal(false);
      expect(query.callCount).to.equal(1);
      clock = 61_000;
      query.throws(new Error(`Cannot query field: ${token}`));
      expect(await consent.allowed(token)).to.equal(false);
      clock = 122_000;
      query.resolves({ mcpConnectorAnalytics: true });
      expect(await consent.allowed(token)).to.equal(true);
      expect(query.callCount).to.equal(3);
      expect(logs.every((log) => !log.called)).to.equal(true);
    } finally {
      logs.forEach((log) => log.restore());
    }
  });

  it('deduplicates simultaneous calls for one token and stores its digest as the key', async () => {
    query.resolves({ mcpConnectorAnalytics: true });
    expect(
      await Promise.all([
        consent.allowed(token),
        consent.allowed(token),
        consent.allowed(token),
      ]),
    ).to.deep.equal([true, true, true]);
    expect(query.callCount).to.equal(1);
    expect(query.firstCall.args).to.deep.equal([
      config,
      token,
      'query ConnectorAnalytics($apiToken: String!) { mcpConnectorAnalytics(apiToken: $apiToken) }',
    ]);
    const { cache } = consent as unknown as { cache: Map<string, unknown> };
    expect([...cache.keys()]).to.deep.equal([
      createHash('sha256').update(token).digest('hex'),
    ]);
  });

  it('evicts the oldest insertion after the 10,000th cached answer', async () => {
    query.resolves({ mcpConnectorAnalytics: false });
    for (let i = 0; i < 10_000; i++) await consent.allowed(`${token}${i}`);
    await consent.allowed(`${token}0`);
    await consent.allowed(`${token}10000`);
    query.resolves({ mcpConnectorAnalytics: true });
    expect(await consent.allowed(`${token}1`)).to.equal(false);
    expect(await consent.allowed(`${token}0`)).to.equal(true);
    expect(query.callCount).to.equal(10_002);
  });
});

describe('ConnectorAnalyticsHelper', () => {
  let sqs: sinon.SinonStub;
  let allowed: sinon.SinonStub;
  let helper: ConnectorAnalyticsHelper;
  let consent: ConnectorConsent;
  let clock: number;

  beforeEach(() => {
    sqs = sinon.stub(SQSClient.prototype, 'send').resolves({ Failed: [] });
    allowed = sinon.stub(ConnectorConsent.prototype, 'allowed').resolves(true);
    consent = new ConnectorConsent(config);
    clock = 0;
    helper = new ConnectorAnalyticsHelper(
      true,
      queue,
      region,
      consent,
      () => clock,
    );
  });

  afterEach(() => sinon.restore());

  it('waits for affirmative consent and sends the filtered event without the full-surface path', async () => {
    const parent = sinon.stub(AnalyticsHelper.prototype, 'fireToolRequest');
    let allow!: (value: boolean) => void;
    allowed.returns(
      new Promise<boolean>((resolve) => {
        allow = resolve;
      }),
    );
    helper.fireToolRequest(token, 'browserless_read_page', {
      token: 'do-not-use',
      query: 'CONNECTORSENTINELQUERY',
      url: 'https://example.com/private?q=secret',
    });
    await flush();
    expect(sqs.called).to.equal(false);
    allow(true);
    await flush();
    expect(parent.called).to.equal(false);
    expect(sqs.callCount).to.equal(1);
    const command = sqs.firstCall.args[0] as SendMessageBatchCommand;
    expect(command).to.be.instanceOf(SendMessageBatchCommand);
    expect(JSON.parse(command.input.Entries![0].MessageBody!)).to.deep.include({
      event_type: 'MCP Tool Request',
      session_id: djb2(token),
      event_properties: {
        token,
        tool: 'browserless_read_page',
        url: 'example.com',
        surface: 'connector',
      },
    });
  });

  it('does not send or log when consent is false or rejects', async () => {
    const unhandled = sinon.spy();
    const stderr = sinon.stub(console, 'error');
    process.on('unhandledRejection', unhandled);
    try {
      allowed.onFirstCall().resolves(false);
      allowed.onSecondCall().rejects(new Error(token));
      helper.fireToolRequest(token, 'test', {});
      helper.fireToolRequest(token, 'test', {});
      await flush();
      expect(sqs.called).to.equal(false);
      expect(stderr.called).to.equal(false);
      expect(unhandled.called).to.equal(false);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('skips consent and delivery for disabled or unconfigured analytics and short tokens', async () => {
    new ConnectorAnalyticsHelper(false, queue, region, consent).fireToolRequest(
      token,
      'test',
      {},
    );
    new ConnectorAnalyticsHelper(
      true,
      undefined,
      region,
      consent,
    ).fireToolRequest(token, 'test', {});
    helper.fireToolRequest('short', 'test', {});
    await flush();
    expect(allowed.called).to.equal(false);
    expect(sqs.called).to.equal(false);
  });

  it('does not send skill or session events', async () => {
    helper.fireSkill(token, {});
    helper.fireSessionStarted(token, {});
    helper.fireSkillRetrieval(
      token,
      {
        result: 'miss',
        skill_count: 0,
        domain: 'shop.example',
        request_id: '416e0409-25e2-4399-a3fa-6939f43a75e0',
        attempt: 1,
        duration_ms: 9,
        stage: 'validate',
      },
      'mcp_client',
    );
    await flush();
    expect(sqs.called).to.equal(false);
  });

  it('logs only a rate-limited generic diagnostic after delivery retries fail', async () => {
    sqs.rejects(new Error(token));
    const stderr = sinon.stub(console, 'error');
    for (const time of [0, 10_000, 61_000]) {
      clock = time;
      helper.fireToolRequest(token, 'test', {});
      await flush();
      expect(stderr.callCount).to.equal(time === 61_000 ? 2 : 1);
    }
    expect(sqs.callCount).to.equal(9);
    expect(stderr.args).to.deep.equal(
      Array.from({ length: 2 }, () => [
        '[browserless-mcp] connector analytics delivery failed',
      ]),
    );
  });
});

it('selects a connector helper only for the compliant surface', () => {
  const config = getConfig();
  expect(
    createAnalyticsHelper({ ...config, complianceMode: true }),
  ).to.be.instanceOf(ConnectorAnalyticsHelper);
  const full = createAnalyticsHelper({ ...config, complianceMode: false });
  expect(Object.getPrototypeOf(full)).to.equal(AnalyticsHelper.prototype);
});
