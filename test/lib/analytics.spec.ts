import { expect } from 'chai';
import sinon from 'sinon';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { devNull } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { SQSClient, SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { djb2 } from '../../src/lib/utils.js';

// send() rejects tokens shorter than 20 chars (consumer contract)
const TOKEN = 'test-token-0123456789abcdef';

describe('AnalyticsHelper', () => {
  let sqsSendStub: sinon.SinonStub;

  beforeEach(() => {
    sqsSendStub = sinon.stub(SQSClient.prototype, 'send');
  });

  afterEach(() => {
    sinon.restore();
  });

  it('caps pending tool events and accepts another when a slot settles', async () => {
    let settle!: (result: { Failed: [] }) => void;
    sqsSendStub.returns(new Promise(() => {}));
    sqsSendStub.onFirstCall().returns(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    for (let i = 0; i < 501; i++) helper.fireToolRequest(TOKEN, 'test', {});
    expect(sqsSendStub.callCount).to.equal(500);
    settle({ Failed: [] });
    await new Promise(setImmediate);
    helper.fireToolRequest(TOKEN, 'test', {});
    helper.fireToolRequest(TOKEN, 'test', {});
    expect(sqsSendStub.callCount).to.equal(501);
  });

  it('releases a slot when a delivery job rejects', async () => {
    const helper = new AnalyticsHelper(true);
    let reject!: (error: Error) => void;
    const send = sinon.stub(helper, 'send').returns(new Promise(() => {}));
    send.onFirstCall().returns(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    for (let i = 0; i < 500; i++) helper.fireToolRequest(TOKEN, 'test', {});
    reject(new Error('failed'));
    await new Promise(setImmediate);
    helper.fireToolRequest(TOKEN, 'test', {});
    expect(send.callCount).to.equal(501);
  });

  it('gives each attempt a fresh five-second deadline', async () => {
    const controllers: AbortController[] = [];
    const timeout = sinon.stub(AbortSignal, 'timeout').callsFake(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    sqsSendStub.callsFake((_command, options) => {
      const signal = options?.abortSignal as AbortSignal | undefined;
      if (!signal) return Promise.reject(new Error('missing deadline'));
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      );
    });
    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    const sent = helper.send('MCP Tool Request', 123, { token: TOKEN });
    for (let i = 0; i < 3; i++) {
      expect(timeout.getCall(i)?.args).to.deep.equal([5000]);
      controllers[i].abort();
      await new Promise(setImmediate);
    }
    expect(await sent).to.equal(false);
    expect(sqsSendStub.callCount).to.equal(3);
  });

  async function withCredentialLookup(
    run: (fixture: {
      helper: AnalyticsHelper;
      controllers: AbortController[];
      requested: Promise<void>;
      release: () => void;
      requests: string[];
    }) => Promise<void>,
  ) {
    sqsSendStub.restore();
    const requests: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const requested = new Promise<void>((resolve) => (started = resolve));
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/credentials') {
        release = () =>
          res.end(
            JSON.stringify({
              AccessKeyId: 'synthetic-access-key',
              SecretAccessKey: 'synthetic-secret-key',
              Token: 'synthetic-session-token',
              Expiration: new Date(Date.now() + 3_600_000).toISOString(),
            }),
          );
        started();
      } else {
        req.resume();
        res.end('{"Successful":[],"Failed":[]}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    sinon.stub(process, 'env').value({
      AWS_CONTAINER_CREDENTIALS_FULL_URI: `${endpoint}/credentials`,
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_ENDPOINT_URL_SQS: endpoint,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
    });
    const controllers: AbortController[] = [];
    sinon.stub(AbortSignal, 'timeout').callsFake(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    try {
      const helper = new AnalyticsHelper(
        true,
        `${endpoint}/queue`,
        'us-east-1',
      );
      await run({
        helper,
        controllers,
        requested,
        release: () => release(),
        requests,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('delivers a late joiner after the original credential waiter times out', async () => {
    await withCredentialLookup(
      async ({ helper, controllers, requested, release, requests }) => {
        const first = helper.send('MCP Tool Request', 123, { token: TOKEN });
        await requested;
        const later = helper.send('MCP Tool Request', 456, { token: TOKEN });
        await new Promise(setImmediate);
        controllers[0].abort();
        await new Promise(setImmediate);
        release();
        expect(await later).to.equal(true);
        await first;
        expect(
          requests.filter((request) => request === 'GET /credentials'),
        ).to.have.length(1);
      },
    );
  });

  it('removes expired waiters while the provider is still stalled', async () => {
    await withCredentialLookup(
      async ({ helper, controllers, requested, requests }) => {
        const send = helper.send('MCP Tool Request', 123, { token: TOKEN });
        await requested;
        const waiters = helper['credentialWaiters'];
        for (let attempt = 0; attempt < 3; attempt++) {
          expect(waiters.size).to.equal(1);
          controllers[attempt].abort();
          expect(waiters.size).to.equal(0);
          await new Promise(setImmediate);
        }
        expect(await send).to.equal(false);
        expect(requests).to.deep.equal(['GET /credentials']);
      },
    );
  });

  it('gives up when credential lookup ignores the deadline', async () => {
    await withCredentialLookup(
      async ({ helper, controllers, requested, requests }) => {
        const send = () =>
          helper.send('MCP Tool Request', 123, { token: TOKEN });
        const first = send();
        await requested;
        const second = send();
        // Attempts interleave in two batches of three, with separate signals.
        for (const index of [0, 2, 3]) {
          await new Promise(setImmediate);
          controllers[index].abort();
        }
        expect(await first).to.equal(false);
        expect(
          await Promise.race([second, delay(20, 'still waiting')]),
        ).to.equal('still waiting');
        for (const index of [1, 4, 5]) {
          await new Promise(setImmediate);
          controllers[index].abort();
        }
        expect(await second).to.equal(false);
        expect(requests).to.deep.equal(['GET /credentials']);
      },
    );
  });

  it('reports queue losses in rate-limited totals without event data', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['Date'] });
    const fetcher = sinon
      .stub(globalThis, 'fetch')
      .callsFake(async () => new Response());
    const oldEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
      'http://127.0.0.1:4318/v1/logs';
    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    try {
      let settle!: (result: { Failed: [] }) => void;
      sqsSendStub.returns(
        new Promise((resolve) => {
          settle = resolve;
        }),
      );
      for (let i = 0; i < 503; i++) helper.fireToolRequest(TOKEN, 'test', {});
      expect(fetcher.callCount).to.equal(1);
      settle({ Failed: [] });
      await new Promise(setImmediate);
      sqsSendStub.rejects(new Error('failed'));
      helper.fireToolRequest(TOKEN, 'test', {});
      await new Promise(setImmediate);
      clock.tick(59_999);
      sqsSendStub.resolves({ Failed: [] });
      helper.fireToolRequest(TOKEN, 'test', {});
      expect(fetcher.callCount).to.equal(1);
      clock.tick(1);
      helper.fireToolRequest(TOKEN, 'test', {});
      expect(fetcher.callCount).to.equal(2);
      for (const [i, [dropped, givenUp]] of [
        [1, 0],
        [2, 1],
      ].entries()) {
        const body = String(fetcher.getCall(i).args[1]?.body);
        expect(body).not.to.include(TOKEN);
        const record =
          JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords[0];
        expect(record.severityText).to.equal('WARN');
        expect(record.attributes).to.have.deep.members([
          {
            key: 'event.name',
            value: { stringValue: 'browserless.mcp.analytics.events_lost' },
          },
          { key: 'dropped', value: { intValue: String(dropped) } },
          { key: 'given_up', value: { intValue: String(givenUp) } },
        ]);
      }
    } finally {
      if (oldEndpoint === undefined)
        delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = oldEndpoint;
    }
  });

  it('is active only when enabled and initialized with a queue', () => {
    const queueUrl = 'https://sqs.example.com/queue';
    const region = 'us-east-1';
    expect(new AnalyticsHelper(true, queueUrl, region).isActive()).to.be.true;
    expect(new AnalyticsHelper(false, queueUrl, region).isActive()).to.be.false;
    expect(new AnalyticsHelper(true, undefined, region).isActive()).to.be.false;
  });

  it('queues session starts with authentication without SDK delivery', async () => {
    sqsSendStub.resolves({ Failed: [] });
    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    helper.fireSessionStarted(TOKEN, {
      transport: 'sse',
      key_fp: 'abcd',
      token: 'must-not-override',
    });
    await new Promise(setImmediate);
    expect(sqsSendStub.callCount).to.equal(1);
    expect(sqsSendStub.firstCall.args[0]).to.be.instanceOf(
      SendMessageBatchCommand,
    );
    const event = JSON.parse(
      sqsSendStub.firstCall.args[0].input.Entries[0].MessageBody,
    );
    expect(event.event_type).to.equal('MCP Session Started');
    expect(event.event_properties).to.deep.equal({
      transport: 'sse',
      key_fp: 'abcd',
      token: TOKEN,
    });
    sqsSendStub.resetHistory();
    new AnalyticsHelper(false).fireSessionStarted(TOKEN, {});
    helper.fireSessionStarted('short', {});
    await new Promise(setImmediate);
    expect(sqsSendStub.callCount).to.equal(0);
    sqsSendStub.rejects(new Error('unavailable'));
    helper.fireSessionStarted(TOKEN, {});
    await new Promise(setImmediate);
    expect(sqsSendStub.callCount).to.equal(3);
  });

  it('does not initialize when disabled', () => {
    const helper = new AnalyticsHelper(
      false,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    // send should return false since disabled
    return helper.send('Test Event', 123, { token: TOKEN }).then((result) => {
      expect(result).to.be.false;
      expect(sqsSendStub.called).to.be.false;
    });
  });

  it('exports one classified completion and a matching safe OTLP failure', async () => {
    const fetcher = sinon
      .stub(globalThis, 'fetch')
      .resolves(new Response('{}'));
    const oldEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
      'http://127.0.0.1:4318/v1/logs';
    try {
      sqsSendStub.resolves({ Failed: [] });
      const helper = new AnalyticsHelper(
        true,
        'https://sqs.example.com/queue',
        'us-east-1',
      );
      helper.fireSkillRetrieval(
        TOKEN,
        {
          result: 'error',
          error_category: 'http_error',
          http_status: 429,
          domain: 'shop.example',
          request_id: '416e0409-25e2-4399-a3fa-6939f43a75e0',
          attempt: 1,
          duration_ms: 13,
          stage: 'fetch',
          ...{
            token: 'secret-token',
            url: 'https://secret/?password=secret',
            _prompt: 'secret prompt',
          },
        },
        'https://private/?token=secret',
      );
      await new Promise(setImmediate);
      expect(sqsSendStub.callCount).to.equal(1);
      const event = JSON.parse(
        sqsSendStub.firstCall.args[0].input.Entries[0].MessageBody,
      );
      expect(event.event_type).to.equal('Skill Retrieval Completed');
      expect(event.event_properties).to.include({
        token: TOKEN,
        source: 'unknown',
        result: 'error',
        http_status: 429,
      });
      expect(event.event_properties).not.to.have.property('skill_count');
      expect(event.event_properties).not.to.have.property('url');
      expect(event.event_properties).not.to.have.property('_prompt');
      expect(fetcher.callCount).to.equal(1);
      const payload = JSON.parse(fetcher.firstCall.args[1]?.body as string);
      const record = payload.resourceLogs[0].scopeLogs[0].logRecords[0];
      expect(record.severityText).to.equal('WARN');
      const fields = Object.fromEntries(
        record.attributes.map(
          (a: {
            key: string;
            value: { stringValue?: string; intValue?: string };
          }) => [a.key, a.value.stringValue ?? Number(a.value.intValue)],
        ),
      );
      expect(fields).to.include({
        'event.name': 'skill.retrieval.failed',
        request_id: event.event_properties.request_id,
        http_status: 429,
        duration_ms: 13,
      });
      expect(JSON.stringify(payload)).not.to.match(
        /secret|password|prompt|token/,
      );
    } finally {
      if (oldEndpoint === undefined)
        delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = oldEndpoint;
    }
  });

  it('does not initialize when queue URL is missing', () => {
    const helper = new AnalyticsHelper(true, undefined, 'us-east-1');
    return helper.send('Test Event', 123, { token: TOKEN }).then((result) => {
      expect(result).to.be.false;
      expect(sqsSendStub.called).to.be.false;
    });
  });

  it('rate limits caught delivery failures and never recursively logs a failing exporter', async () => {
    sinon.useFakeTimers({ now: Date.now() + 120_000, toFake: ['Date'] });
    const fetcher = sinon
      .stub(globalThis, 'fetch')
      .rejects(new Error('secret transport failure'));
    const oldEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
      'http://127.0.0.1:4318/v1/logs';
    try {
      sqsSendStub.rejects(new Error('secret queue failure'));
      const helper = new AnalyticsHelper(
        true,
        'https://sqs.example.com/queue',
        'us-east-1',
      );
      for (let i = 0; i < 3; i++)
        helper.fireSkillRetrieval(
          TOKEN,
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
      await new Promise(setImmediate);
      expect(sqsSendStub.callCount).to.equal(9);
      expect(fetcher.callCount).to.equal(1);
      expect(String(fetcher.firstCall.args[1]?.body)).to.include(
        'skill.telemetry.delivery_failed',
      );
      expect(String(fetcher.firstCall.args[1]?.body)).to.include(
        'Skill Retrieval Completed',
      );
      expect(String(fetcher.firstCall.args[1]?.body)).not.to.include('secret');
    } finally {
      if (oldEndpoint === undefined)
        delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = oldEndpoint;
    }
  });

  it('sends event to SQS when enabled and configured', async () => {
    sqsSendStub.resolves({ Failed: [] });

    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    const result = await helper.send('MCP Tool Request', 12345, {
      token: TOKEN,
      tool: 'browserless_smartscraper',
      url: 'https://example.com',
    });

    expect(result).to.be.true;
    expect(sqsSendStub.calledOnce).to.be.true;

    const command = sqsSendStub.firstCall.args[0];
    expect(command).to.be.instanceOf(SendMessageBatchCommand);
    expect(command.input.QueueUrl).to.equal('https://sqs.example.com/queue');

    const entries = command.input.Entries;
    expect(entries).to.have.length(1);

    const event = JSON.parse(entries[0].MessageBody);
    expect(event.event_type).to.equal('MCP Tool Request');
    expect(event.session_id).to.equal(12345);
    expect(event.event_properties.token).to.equal(TOKEN);
    expect(event.event_properties.tool).to.equal('browserless_smartscraper');
    expect(event.event_properties.url).to.equal('https://example.com');
    expect(event.time).to.be.a('number');
    expect(event.insert_id).to.be.a('string');
  });

  it('rejects events whose token is missing or shorter than 20 chars', async () => {
    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    expect(await helper.send('Test Event', 123, { token: 'abc' })).to.be.false;
    expect(await helper.send('Test Event', 123, { token: '' })).to.be.false;
    expect(sqsSendStub.called).to.be.false;
  });

  it('returns false when SQS reports failed entries', async () => {
    sqsSendStub.resolves({
      Failed: [{ Id: 'msg-1', Code: 'InternalError', SenderFault: false }],
    });

    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    const result = await helper.send('Test Event', 123, { token: TOKEN });

    expect(result).to.be.false;
  });

  it('retries on SQS errors and returns false after exhausting retries', async () => {
    sqsSendStub.rejects(new Error('Network error'));

    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    const result = await helper.send('Test Event', 123, { token: TOKEN });

    expect(result).to.be.false;
    // 3 retries
    expect(sqsSendStub.callCount).to.equal(3);
  });

  it('succeeds on retry after initial failure', async () => {
    sqsSendStub
      .onFirstCall()
      .rejects(new Error('Temporary failure'))
      .onSecondCall()
      .resolves({ Failed: [] });

    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    const result = await helper.send('Test Event', 123, { token: TOKEN });

    expect(result).to.be.true;
    expect(sqsSendStub.callCount).to.equal(2);
  });

  it('does not re-initialize if already initialized', () => {
    const helper = new AnalyticsHelper(
      true,
      'https://sqs.example.com/queue',
      'us-east-1',
    );
    // Call initialize again — should be a no-op
    helper.initialize('https://other.example.com/queue', 'eu-west-1');

    sqsSendStub.resolves({ Failed: [] });
    return helper.send('Test Event', 123, { token: TOKEN }).then(() => {
      const command = sqsSendStub.firstCall.args[0];
      // Should still use the original queue URL
      expect(command.input.QueueUrl).to.equal('https://sqs.example.com/queue');
    });
  });
});

describe('djb2', () => {
  it('returns a consistent hash for the same input', () => {
    const hash1 = djb2('test-token');
    const hash2 = djb2('test-token');
    expect(hash1).to.equal(hash2);
  });

  it('returns different hashes for different inputs', () => {
    const hash1 = djb2('token-a');
    const hash2 = djb2('token-b');
    expect(hash1).to.not.equal(hash2);
  });

  it('returns an unsigned 32-bit integer', () => {
    const hash = djb2('any-string');
    expect(hash).to.be.at.least(0);
    expect(hash).to.be.at.most(0xffffffff);
  });
});
