import { expect } from 'chai';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { createInstance, Types } from '@amplitude/analytics-node';
import { MockAmplitudeMCPAnalytics } from '@amplitude/mcp-analytics/testing';
import {
  AmplitudeMCPAnalytics,
  createToolContext,
  runWithContext,
} from '@amplitude/mcp-analytics';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { FastMCP } from 'fastmcp';
import sinon from 'sinon';
import {
  createAmplitudeLogger,
  flushAmplitudeDelivery,
  getAmplitudeIdentity,
  initializeAmplitudeAnalytics,
  instrumentFastMcpTools,
  observeAmplitudeDelivery,
  resetAmplitudeAnalyticsForTests,
  shutdownAmplitudeAnalytics,
} from '../../src/lib/amplitude-analytics.js';
import { defineTool } from '../../src/lib/define-tool.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import type { McpConfig } from '../../src/@types/types.js';
import { z } from 'zod';

const createDeferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

describe('Amplitude MCP analytics', () => {
  const originalConnect = Server.prototype.connect;

  afterEach(() => {
    flushAmplitudeDelivery();
    resetAmplitudeAnalyticsForTests(originalConnect);
  });

  it('is disabled without an API key', () => {
    let constructed = false;
    const analytics = initializeAmplitudeAnalytics(undefined, '1.0.0', () => {
      constructed = true;
      return new MockAmplitudeMCPAnalytics({
        serverName: 'test',
        serverVersion: '1.0.0',
      });
    });

    expect(analytics).to.equal(undefined);
    expect(constructed).to.equal(false);
  });

  it('honors SDK logger levels, disabling, and re-enabling without payloads', () => {
    const sandbox = sinon.createSandbox();
    const errors = sandbox.stub(console, 'error');
    const warnings = sandbox.stub(console, 'warn');
    const stdout = sandbox.stub(console, 'log');
    const logger = createAmplitudeLogger();
    const emit = () => {
      logger.error('synthetic-private-payload');
      logger.warn('synthetic-private-payload');
      logger.log('synthetic-private-payload');
      logger.debug('synthetic-private-payload');
      logger.info();
    };
    try {
      emit();
      expect([errors.callCount, warnings.callCount]).to.deep.equal([0, 0]);
      logger.enable(Types.LogLevel.Error);
      emit();
      logger.enable(Types.LogLevel.Warn);
      emit();
      logger.disable();
      emit();
      logger.enable(Types.LogLevel.Warn);
      emit();
      logger.enable(Types.LogLevel.None);
      emit();
      expect([errors.callCount, warnings.callCount]).to.deep.equal([0, 0]);
      flushAmplitudeDelivery();
      expect(errors.callCount).to.equal(0);
      expect(warnings.callCount).to.equal(1);
      expect(warnings.firstCall.args[0]).to.include('SDK errors 3, warnings 2');
      expect(stdout.called).to.equal(false);
      expect(
        [...errors.args, ...warnings.args].flat().join(' '),
      ).not.to.contain('synthetic-private-payload');
    } finally {
      sandbox.restore();
    }
  });

  for (const automatic of [true, false]) {
    it(`keeps SDK delivery diagnostics free of credentials during ${automatic ? 'automatic delivery' : 'shutdown'}`, async () => {
      const key = 'Basic synthetic-analytics-credential';
      const previous = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
      process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
        'http://127.0.0.1:9/v1/logs';
      const exported = sinon
        .stub(globalThis, 'fetch')
        .resolves(new Response('{}'));
      const receiver = http.createServer((_req, res) => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ code: 400, error: `Invalid API key: ${key}` }),
        );
      });
      await new Promise<void>((resolve) =>
        receiver.listen(0, '127.0.0.1', resolve),
      );
      const port = (receiver.address() as AddressInfo).port;
      // Route the real SDK transport to a local receiver, never to Amplitude.
      const request = sinon
        .stub(https, 'request')
        .callsFake(((
          options: http.RequestOptions,
          callback: (res: http.IncomingMessage) => void,
        ) =>
          http.request(
            { ...options, hostname: '127.0.0.1', port, protocol: 'http:' },
            callback,
          )) as typeof https.request);
      const stderr = sinon.stub(console, 'error');
      const warnings = sinon.stub(console, 'warn');
      const stdout = sinon.stub(console, 'log');
      try {
        const amplitude = createInstance();
        const tracked = sinon.spy(amplitude, 'track');
        const analytics = initializeAmplitudeAnalytics(
          key,
          '1.0.0',
          automatic
            ? (apiKey, serverVersion) => {
                const loggerProvider = createAmplitudeLogger();
                amplitude.init(apiKey, {
                  loggerProvider,
                  flushIntervalMillis: 1,
                });
                return new AmplitudeMCPAnalytics({
                  amplitude: {
                    ...observeAmplitudeDelivery(amplitude),
                    configuration: { loggerProvider },
                  },
                  serverName: 'test',
                  serverVersion,
                });
              }
            : undefined,
        );
        expect(analytics).not.to.equal(undefined);
        analytics!.trackToolEvent(
          createToolContext(
            {
              server: { name: 'test', version: '1.0.0' },
              transport: 'stdio',
              identity: { userId: 'synthetic-user', resolvedFrom: 'explicit' },
            },
            { name: 'test_tool' },
          ),
          'test event',
        );
        // Automatic delivery preserves the response reason; explicit SDK flush reports a status prefix.
        if (automatic) await tracked.firstCall.returnValue.promise;
        else await new Promise(setImmediate);
        await shutdownAmplitudeAnalytics(analytics);
        expect(request.called).to.equal(true);
        const output = [...stderr.args, ...warnings.args, ...stdout.args]
          .flat()
          .join(' ');
        expect(output).not.to.contain(key);
        expect(output).not.to.contain('synthetic-analytics-credential');
        expect(output).to.contain('Amplitude');
        expect(stdout.called).to.equal(false);
        expect(stderr.callCount).to.equal(0);
        expect(warnings.callCount).to.equal(1);
        expect(exported.callCount).to.equal(1);
        const body = String(exported.firstCall.args[1]?.body);
        expect(body).not.to.contain('synthetic-analytics-credential');
        const record =
          JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords[0];
        expect(record.body.stringValue).to.equal(
          'browserless.mcp.amplitude.delivery_failed',
        );
        const fields = Object.fromEntries(
          record.attributes.map(
            (a: {
              key: string;
              value: { stringValue?: string; intValue?: string };
            }) => [a.key, a.value.stringValue ?? Number(a.value.intValue)],
          ),
        );
        expect(fields).to.include({
          status: 400,
          reason: automatic ? 'Invalid API key' : 'invalid',
          event_type: 'test event',
          count: 1,
        });
      } finally {
        exported.restore();
        if (previous === undefined)
          delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
        else process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = previous;
        request.restore();
        stderr.restore();
        warnings.restore();
        stdout.restore();
        await new Promise<void>((resolve) => receiver.close(() => resolve()));
      }
    });
  }

  it('observes delivery without changing arguments, return values or rejection handling', async () => {
    const amplitude = createInstance();
    const deferred = createDeferred<Types.Result>();
    const returned = { promise: deferred.promise };
    const track = sinon.stub(amplitude, 'track').returns(returned);
    const warnings = sinon.stub(console, 'warn');
    try {
      const observed = observeAmplitudeDelivery(amplitude);
      const result = observed.track(
        'test event',
        { flag: true },
        { user_id: 'test-user' },
      );
      expect(result).to.equal(returned);
      expect(track.firstCall.args).to.deep.equal([
        'test event',
        { flag: true },
        { user_id: 'test-user' },
      ]);
      const failure = {
        event: { event_type: 'test event' },
        code: 400,
        message: 'bad request',
      };
      deferred.resolve(failure);
      expect(await result.promise).to.equal(failure);
      flushAmplitudeDelivery();
      expect(warnings.firstCall.args[0]).to.include('400: 1');
      track.returns({
        promise: Promise.reject(new Error('private rejection')),
      });
      observed.track('test event');
      await new Promise(setImmediate);
      flushAmplitudeDelivery();
      expect(warnings.callCount).to.equal(1);
    } finally {
      track.restore();
      warnings.restore();
    }
  });

  it('uses account ids or hashed tokens as identity', () => {
    const token = 'plain-browserless-token';
    expect(
      getAmplitudeIdentity({ token, apiUrl: 'https://example.com' }, token),
    ).to.equal('token-Hv-TiXSqe4TOtrWa7FLy8hqVC8ermzWq7wKnBgIHrX8');
    expect(
      getAmplitudeIdentity(
        { token, apiUrl: 'https://example.com', accountId: 'account-123' },
        token,
      ),
    ).to.equal('account-123');
    expect(
      getAmplitudeIdentity({ token, apiUrl: 'https://example.com' }, token),
    ).to.not.equal(token);
  });

  it('instruments a connected SDK server without recursing', async () => {
    const mock = new MockAmplitudeMCPAnalytics({
      serverName: 'browserless-mcp',
      serverVersion: '1.0.0',
    });
    const instrumentServer = sinon.spy(mock, 'instrumentServer');
    const connect = sinon.spy(originalConnect);
    Server.prototype.connect = connect;
    initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);

    const server = new Server({ name: 'test', version: '1.0.0' });
    await server.connect({
      start: async () => undefined,
      close: async () => undefined,
      send: async () => undefined,
    });

    expect(instrumentServer.calledOnceWithExactly(server)).to.equal(true);
    expect(connect.calledOnce).to.equal(true);
  });

  it('instruments FastMCP tools once and skips instrumentation when disabled', () => {
    const mock = new MockAmplitudeMCPAnalytics({
      serverName: 'browserless-mcp',
      serverVersion: '1.0.0',
    });
    const instrumentTool = sinon.spy(mock, 'instrumentTool');
    const server = new FastMCP({ name: 'test', version: '1.0.0' });
    const addTool = sinon.spy(server, 'addTool');
    const execute = async () => ({ content: [] });

    instrumentFastMcpTools(server, mock);
    server.addTool({
      name: 'test_tool',
      parameters: z.object({}),
      execute,
    });

    expect(instrumentTool.calledOnce).to.equal(true);
    expect(instrumentTool.firstCall.args[1]).to.deep.equal({
      name: 'test_tool',
    });
    expect(addTool.firstCall.args[0].execute).to.not.equal(execute);

    const disabledMock = new MockAmplitudeMCPAnalytics({
      serverName: 'browserless-mcp',
      serverVersion: '1.0.0',
    });
    const disabledInstrumentTool = sinon.spy(disabledMock, 'instrumentTool');
    const disabledServer = new FastMCP({
      name: 'disabled-test',
      version: '1.0.0',
    });
    const disabledAddTool = sinon.spy(disabledServer, 'addTool');
    const disabledExecute = async () => ({ content: [] });

    instrumentFastMcpTools(disabledServer, undefined);
    disabledServer.addTool({
      name: 'disabled_tool',
      parameters: z.object({}),
      execute: disabledExecute,
    });

    expect(disabledInstrumentTool.notCalled).to.equal(true);
    expect(disabledAddTool.firstCall.args[0].execute).to.equal(disabledExecute);
  });

  it('executes a defined tool normally when analytics is disabled', async () => {
    const server = new FastMCP({ name: 'disabled-test', version: '1.0.0' });
    const addTool = sinon.spy(server, 'addTool');
    const config = {
      browserlessApiUrl: 'https://example.com',
      complianceMode: true,
    } as McpConfig;

    defineTool(server, config, undefined, {
      name: 'disabled_tool',
      description: 'Disabled analytics test',
      parameters: z.object({}),
      run: async () => 'ok',
      format: (result) => [{ type: 'text', text: result }],
    });

    const tool = addTool.firstCall.args[0];
    const result = await tool.execute(
      {},
      {
        reportProgress: async () => undefined,
        signal: new AbortController().signal,
        session: { token: 'test-token', apiUrl: 'https://example.com' },
        sessionId: undefined,
        log: {
          debug: () => undefined,
          error: () => undefined,
          info: () => undefined,
          warn: () => undefined,
        },
        client: { version: { name: 'test-client', version: '1.0.0' } },
        streamContent: async () => undefined,
        elicit: async () => ({ action: 'cancel' as const }),
      },
    );

    expect(result).to.deep.equal({
      content: [{ type: 'text', text: 'ok' }],
    });
  });

  it('awaits the Amplitude flush, then shuts the client down', async () => {
    const mock = new MockAmplitudeMCPAnalytics({
      serverName: 'browserless-mcp',
      serverVersion: '1.0.0',
    });
    const deferred = createDeferred<void>();
    const flush = sinon.stub(mock, 'flush') as sinon.SinonStub;
    flush.returns({ promise: deferred.promise });
    const shutdown = sinon.stub(mock, 'shutdown') as sinon.SinonStub;
    const result = shutdownAmplitudeAnalytics(mock);

    expect(
      await Promise.race([
        result.then(() => 'settled'),
        Promise.resolve('pending'),
      ]),
    ).to.equal('pending');
    expect(shutdown.notCalled).to.equal(true);
    deferred.resolve();
    await result;

    expect(flush.calledOnce).to.equal(true);
    expect(shutdown.calledOnce).to.equal(true);
  });

  it('swallows a rejected Amplitude flush', async () => {
    const mock = new MockAmplitudeMCPAnalytics({
      serverName: 'browserless-mcp',
      serverVersion: '1.0.0',
    });
    const deferred = createDeferred<void>();
    const flush = sinon.stub(mock, 'flush') as sinon.SinonStub;
    flush.returns({ promise: deferred.promise });
    const shutdown = sinon.stub(mock, 'shutdown') as sinon.SinonStub;
    const result = shutdownAmplitudeAnalytics(mock);

    expect(
      await Promise.race([
        result.then(() => 'settled'),
        Promise.resolve('pending'),
      ]),
    ).to.equal('pending');
    deferred.reject(new Error('flush failed'));
    await result;

    expect(flush.calledOnce).to.equal(true);
    expect(shutdown.calledOnce).to.equal(true);
  });

  it('resolves when the Amplitude flush never settles', async () => {
    const mock = new MockAmplitudeMCPAnalytics({
      serverName: 'browserless-mcp',
      serverVersion: '1.0.0',
    });
    const flush = sinon.stub(mock, 'flush') as sinon.SinonStub;
    flush.returns({ promise: new Promise<void>(() => {}) });
    const shutdown = sinon.stub(mock, 'shutdown') as sinon.SinonStub;

    const result = await shutdownAmplitudeAnalytics(mock);

    expect(result).to.equal(undefined);
    expect(flush.calledOnce).to.equal(true);
    expect(shutdown.calledOnce).to.equal(true);
  });

  describe('custom events', () => {
    const toolCtx = () =>
      createToolContext(
        {
          server: { name: 'browserless-mcp', version: '1.0.0' },
          transport: 'stdio',
          identity: { userId: 'account-123', resolvedFrom: 'explicit' },
        },
        { name: 'browserless_scrape' },
      );

    it('routes MCP Tool Request through the Amplitude client', () => {
      const mock = new MockAmplitudeMCPAnalytics({
        serverName: 'browserless-mcp',
        serverVersion: '1.0.0',
      });
      const trackToolEvent = sinon.spy(mock, 'trackToolEvent');
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
      const helper = new AnalyticsHelper(false);

      runWithContext(toolCtx(), () => {
        helper.fireToolRequest('plain-token', 'browserless_scrape', {
          api_url: 'https://example.com',
          success: true,
          _prompt: 'why the agent called this',
        });
      });

      expect(trackToolEvent.calledOnce).to.equal(true);
      expect(trackToolEvent.firstCall.args[1]).to.equal('MCP Tool Request');
      const props = trackToolEvent.firstCall.args[2] as Record<string, unknown>;
      // Raw token never leaves via Amplitude; rationale rides `[MCP] Rationale`.
      expect(props).to.deep.equal({
        tool: 'browserless_scrape',
        api_url: 'https://example.com',
        success: true,
      });
    });

    it('routes MCP Skill through the Amplitude client', () => {
      const mock = new MockAmplitudeMCPAnalytics({
        serverName: 'browserless-mcp',
        serverVersion: '1.0.0',
      });
      const trackToolEvent = sinon.spy(mock, 'trackToolEvent');
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
      const helper = new AnalyticsHelper(false);

      runWithContext(toolCtx(), () => {
        helper.fireSkill('plain-token', { skill: 'autonomous-login' });
      });

      expect(trackToolEvent.calledOnce).to.equal(true);
      expect(trackToolEvent.firstCall.args[1]).to.equal('MCP Skill');
      expect(trackToolEvent.firstCall.args[2]).to.deep.equal({
        skill: 'autonomous-login',
      });
    });

    it('sends retrieval completions only through the authenticated queue, never twice through the SDK', async () => {
      const mock = new MockAmplitudeMCPAnalytics({
        serverName: 'browserless-mcp',
        serverVersion: '1.0.0',
      });
      const tracked = sinon.spy(mock, 'trackToolEvent');
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
      const helper = new AnalyticsHelper(true);
      const queued = sinon.stub(helper, 'send').resolves(true);
      runWithContext(toolCtx(), () =>
        helper.fireSkillRetrieval(
          'queue-auth-token',
          {
            result: 'miss',
            skill_count: 0,
            domain: 'shop.example',
            request_id: '416e0409-25e2-4399-a3fa-6939f43a75e0',
            attempt: 1,
            duration_ms: 17,
            stage: 'validate',
          },
          'mcp_client',
        ),
      );
      await new Promise(setImmediate);
      expect(queued.callCount).to.equal(1);
      expect(queued.firstCall.args[0]).to.equal('Skill Retrieval Completed');
      expect(queued.firstCall.args[2]).to.include({
        token: 'queue-auth-token',
        source: 'mcp_client',
        skill_count: 0,
      });
      expect(tracked.callCount).to.equal(0);
    });

    it('labels Claude plugin retrievals as claude-plugin on the queue', async () => {
      const mock = new MockAmplitudeMCPAnalytics({
        serverName: 'browserless-mcp',
        serverVersion: '1.0.0',
      });
      const tracked = sinon.spy(mock, 'trackToolEvent');
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
      const helper = new AnalyticsHelper(true);
      const queued = sinon.stub(helper, 'send').resolves(true);
      runWithContext(toolCtx(), () =>
        helper.fireSkillRetrieval(
          'queue-auth-token',
          {
            result: 'miss',
            skill_count: 0,
            domain: 'shop.example',
            request_id: '416e0409-25e2-4399-a3fa-6939f43a75e0',
            attempt: 1,
            duration_ms: 17,
            stage: 'validate',
          },
          'claude-plugin',
        ),
      );
      await new Promise(setImmediate);
      expect(queued.callCount).to.equal(1);
      expect(queued.firstCall.args[0]).to.equal('Skill Retrieval Completed');
      expect(queued.firstCall.args[2]).to.include({ source: 'claude-plugin' });
      expect(tracked.callCount).to.equal(0);
    });

    it('sends session starts only through the queue even inside an SDK frame', () => {
      const mock = new MockAmplitudeMCPAnalytics({
        serverName: 'test',
        serverVersion: '1.0.0',
      });
      const tracked = sinon.spy(mock, 'trackToolEvent');
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
      const helper = new AnalyticsHelper(true);
      const queued = sinon
        .stub(helper, 'send')
        .rejects(new Error('unavailable'));
      runWithContext(toolCtx(), () =>
        helper.fireSessionStarted('queue-session-auth-token', {
          transport: 'sse',
        }),
      );
      expect(queued.firstCall.args[0]).to.equal('MCP Session Started');
      expect(tracked.callCount).to.equal(0);
    });

    it('keeps sending direct events when queue delivery is full', () => {
      const mock = new MockAmplitudeMCPAnalytics({
        serverName: 'test',
        serverVersion: '1.0.0',
      });
      const tracked = sinon.spy(mock, 'trackToolEvent');
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
      const helper = new AnalyticsHelper(true);
      const queued = sinon.stub(helper, 'send').returns(new Promise(() => {}));
      for (let i = 0; i <= 500; i++) {
        runWithContext(toolCtx(), () =>
          helper.fireToolRequest('test-token', 'browserless_scrape', {}),
        );
      }
      expect(queued.callCount).to.equal(500);
      expect(tracked.callCount).to.equal(501);
    });

    it('emits nothing when Amplitude is disabled or outside a tool frame', () => {
      const mock = new MockAmplitudeMCPAnalytics({
        serverName: 'browserless-mcp',
        serverVersion: '1.0.0',
      });
      const trackToolEvent = sinon.spy(mock, 'trackToolEvent');
      const helper = new AnalyticsHelper(false);

      // Disabled: no client was ever initialized.
      runWithContext(toolCtx(), () => {
        helper.fireToolRequest('plain-token', 'browserless_scrape', {});
      });
      expect(trackToolEvent.notCalled).to.equal(true);

      // Enabled, but no ambient context (e.g. a non-tool code path).
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
      helper.fireToolRequest('plain-token', 'browserless_scrape', {});
      expect(trackToolEvent.notCalled).to.equal(true);
    });

    it('isolates and safely diagnoses a caught skill SDK delivery failure', async () => {
      const sandbox = sinon.createSandbox();
      sandbox.useFakeTimers({ now: Date.now() + 300_000, toFake: ['Date'] });
      const oldEndpoint = process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
      process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
        'http://127.0.0.1:4318/v1/logs';
      try {
        const mock = new MockAmplitudeMCPAnalytics({
          serverName: 'browserless-mcp',
          serverVersion: '1.0.0',
        });
        sandbox
          .stub(mock, 'trackToolEvent')
          .throws(new Error('secret provider response'));
        const rawLog = sandbox.stub(console, 'error');
        const exported = sandbox
          .stub(globalThis, 'fetch')
          .resolves(new Response('{}'));
        initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);
        runWithContext(toolCtx(), () =>
          new AnalyticsHelper(false).fireSkill('secret-token', {
            skill: 'search',
          }),
        );
        await new Promise(setImmediate);
        expect(exported.callCount).to.equal(1);
        expect(String(exported.firstCall.args[1]?.body)).to.include(
          'skill.telemetry.delivery_failed',
        );
        expect(String(exported.firstCall.args[1]?.body)).not.to.include(
          'secret',
        );
        expect(rawLog.callCount).to.equal(0);
      } finally {
        sandbox.restore();
        if (oldEndpoint === undefined)
          delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
        else process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = oldEndpoint;
      }
    });
  });
});
