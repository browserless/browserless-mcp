import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { metrics, trace, logs, ROOT_CONTEXT } from '@opentelemetry/api';
import {
  LoggerProvider,
  SimpleLogRecordProcessor,
  InMemoryLogRecordExporter,
} from '@opentelemetry/sdk-logs';
import {
  initTelemetry,
  normalizeOtlpBase,
  bridgeConsole,
} from '../../src/lib/metrics.js';
import {
  recordToolRequest,
  noteAccountRequest,
  resetSyncInstruments,
} from '../../src/lib/metrics-recorders.js';
import { resetMcpSemconvForTests } from '../../src/lib/mcp-semconv.js';

describe('metrics (OTLP telemetry)', () => {
  afterEach(() => {
    metrics.disable();
    logs.disable();
    trace.disable();
    resetMcpSemconvForTests();
    resetSyncInstruments();
  });

  it('recordToolRequest never throws when telemetry is not started (stdio/disabled)', () => {
    expect(() =>
      recordToolRequest('browserless_scrape', true, 123),
    ).to.not.throw();
    expect(() =>
      recordToolRequest('browserless_agent', false, 0),
    ).to.not.throw();
  });

  it('does not treat the stderr stream as error severity', async () => {
    const exporter = new InMemoryLogRecordExporter();
    const provider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter })],
    });
    logs.setGlobalLoggerProvider(provider);
    const restore = bridgeConsole();
    try {
      console.error('ordinary session diagnostic');
      console.warn('explicit warning');
      console.error('operation failed', new Error('fixture failure'));
      await provider.forceFlush();
      const records = exporter.getFinishedLogRecords();
      expect(records.map((r) => r.severityText)).to.deep.equal([
        'INFO',
        'WARN',
        'ERROR',
      ]);
      expect(
        records.every((r) => r.attributes['log.iostream'] === 'stderr'),
      ).to.equal(true);
    } finally {
      restore();
      await provider.shutdown();
    }
  });

  it('normalizeOtlpBase strips trailing slashes so signal paths never double', () => {
    expect(normalizeOtlpBase('http://host:4318/')).to.equal('http://host:4318');
    expect(normalizeOtlpBase('http://host:4318//')).to.equal(
      'http://host:4318',
    );
    expect(normalizeOtlpBase('http://host:4318')).to.equal('http://host:4318');
    expect(normalizeOtlpBase('http://host:4318/v1')).to.equal(
      'http://host:4318/v1',
    );
  });

  it('bridges console on init, restores it on shutdown, and bounds the shutdown flush', async () => {
    const originalError = console.error;
    const originalWarn = console.warn;
    const shutdown = initTelemetry({
      // Nothing is listening here: the exporter can never connect, so this
      // proves shutdown cannot hang on an unreachable collector.
      endpoint: 'http://127.0.0.1:59999',
      serviceName: 'browserless-mcp',
      serviceVersion: '0.0.0',
      surface: 'full',
      ownerOf: () => undefined,
      getLiveSessionCount: () => 0,
    });
    try {
      expect(console.error).to.not.equal(originalError);
      expect(console.warn).to.not.equal(originalWarn);
    } finally {
      const start = Date.now();
      await shutdown();
      expect(Date.now() - start).to.be.lessThan(4000);
    }
    expect(console.error).to.equal(originalError);
    expect(console.warn).to.equal(originalWarn);
  });

  it('exports sampled MCP traces, runtime metrics and logs', async () => {
    const received: { path?: string; type?: string; body: Buffer }[] = [];
    const sink = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      received.push({
        path: req.url,
        type: req.headers['content-type'],
        body: Buffer.concat(chunks),
      });
      res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
    });
    sink.listen(0, '127.0.0.1');
    await once(sink, 'listening');
    const address = sink.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const base = `http://127.0.0.1:${address.port}`;
    const previous = {
      OTEL_TRACES_EXPORTER: process.env.OTEL_TRACES_EXPORTER,
      OTEL_TRACES_SAMPLER_ARG: process.env.OTEL_TRACES_SAMPLER_ARG,
      OTEL_METRIC_EXPORT_INTERVAL: process.env.OTEL_METRIC_EXPORT_INTERVAL,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:
        process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
    };
    process.env.OTEL_TRACES_EXPORTER = 'otlp';
    // Old deployment settings must not change the fixed rate.
    process.env.OTEL_TRACES_SAMPLER_ARG = '0';
    process.env.OTEL_METRIC_EXPORT_INTERVAL = '1000';
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `${base}/v1/traces`;
    let shutdown: (() => Promise<void>) | undefined;
    try {
      shutdown = initTelemetry({
        endpoint: `${base}/`,
        serviceName: 'telemetry-fixture',
        serviceVersion: '0.0.0',
        surface: 'full',
        ownerOf: () => undefined,
        getLiveSessionCount: () => 3,
      });
      recordToolRequest('browserless_agent', false, 123, 'timeout');
      console.warn('telemetry-warning-fixture');
      // Trace IDs immediately below and at the SDK's 1% cutoff.
      for (const [name, method, traceId] of [
        [
          'semconv-fixture-kept',
          'tools/call',
          '000000000000000000000000028f5c28',
        ],
        [
          'routine-fixture-kept',
          'tools/list',
          '000000000000000000000000028f5c27',
        ],
        ['must-not-export', 'tools/list', '000000000000000000000000028f5c28'],
      ]) {
        const parent = trace.setSpanContext(ROOT_CONTEXT, {
          traceId,
          spanId: '0000000000000001',
          traceFlags: 0,
        });
        trace
          .getTracer('fixture')
          .startSpan(
            name,
            { attributes: { 'mcp.method.name': method } },
            parent,
          )
          .end();
      }
      // Wait for actual exported samples, not a fixed delay on a busy CI host.
      const deadline = Date.now() + 5000;
      while (
        !received.some(
          (r) =>
            r.path === '/v1/metrics' &&
            r.body.includes('nodejs.eventloop.delay.p99'),
        ) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      noteAccountRequest('shutdown-account-fixture');
      await shutdown();
      shutdown = undefined;

      expect([...new Set(received.map((r) => r.path))]).to.have.members([
        '/v1/traces',
        '/v1/metrics',
        '/v1/logs',
      ]);
      const traceBody = Buffer.concat(
        received.filter((r) => r.path === '/v1/traces').map((r) => r.body),
      ).toString();
      expect(traceBody.match(/semconv-fixture-kept/g)).to.have.length(1);
      expect(traceBody).to.include('routine-fixture-kept');
      expect(traceBody).not.to.include('must-not-export');
      for (const { body } of received) {
        expect(body.includes('browserless.mcp.surface')).to.equal(true);
        expect(body.includes('full')).to.equal(true);
      }
      expect(
        received.every((r) => r.type === 'application/x-protobuf'),
      ).to.equal(true);
      const metricBody = Buffer.concat(
        received.filter((r) => r.path === '/v1/metrics').map((r) => r.body),
      );
      for (const name of [
        'nodejs.eventloop.utilization',
        'nodejs.eventloop.delay.p99',
        'v8js.memory.heap.used',
        'browserless.mcp.sessions.live',
        'browserless.mcp.tool.requests',
      ]) {
        expect(metricBody.includes(name), `missing ${name}`).to.equal(true);
      }
      expect(metricBody.includes('browserless.mcp.eventloop')).to.equal(false);
      expect(
        Buffer.concat(
          received.filter((r) => r.path === '/v1/logs').map((r) => r.body),
        ).includes('browserless.mcp.account.window'),
      ).to.equal(true);
      expect(
        received
          .find((r) => r.path === '/v1/logs')!
          .body.includes('telemetry-warning-fixture'),
      ).to.equal(true);
    } finally {
      await shutdown?.();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await new Promise<void>((resolve) => sink.close(() => resolve()));
    }
  });

  it('index.ts gates telemetry on OTEL_ENABLED + httpStream, guarded so it cannot crash boot', () => {
    const source = readFileSync('src/index.ts', 'utf8');
    expect(source).to.include(
      'if (isHostedTelemetryEnabled(config.transport) && otelEndpoint)',
    );
    expect(source).not.to.include("from './lib/metrics.js'");
    expect(source).to.include("await import('./lib/metrics.js')");
    expect(source).to.include('initTelemetry(');
    // The init is wrapped in try/catch — a telemetry failure must not abort boot.
    expect(source).to.match(/try\s*\{[\s\S]*?initTelemetry\(/);
    // And flushed on shutdown.
    expect(source).to.include('telemetryShutdown');
  });

  it('wires request observation and the event-store context callback', () => {
    const source = readFileSync('src/index.ts', 'utf8');
    const storeStart = source.indexOf('new BoundedEventStore(');
    expect(source.slice(storeStart, storeStart + 200)).to.include(
      'noteMissingStoreContext(surface)',
    );
    expect(source.match(/new BoundedEventStore\(/g)).to.have.length(1);
    expect(source).to.match(/eventStore(?:\s*:\s*eventStore)?\s*,/);
    const start = source.indexOf('const hybridAuthenticate');
    const hook = source.slice(start, source.indexOf(': undefined;', start));
    expect(hook.match(/observeSessionRequest\(/g)).to.have.length(2);
  });

  it('counts MCP requests on the authenticate hook, not the Hono fall-through app', () => {
    const source = readFileSync('src/index.ts', 'utf8');
    // The Hono app from getApp() only sees non-/mcp fall-through routes, so the
    // request metrics must NOT live in a getApp().use('*') middleware.
    expect(source).to.not.match(/getApp\(\)\.use\(\s*['"]\*['"]/);
    // They belong on the authenticate hook (the one supported hook that observes
    // every POST /mcp), tracking in-flight + recording per request.
    const authStart = source.indexOf('const hybridAuthenticate');
    const authSlice = source.slice(
      authStart,
      source.indexOf(': undefined;', authStart),
    );
    expect(authStart, 'hybridAuthenticate not found').to.be.greaterThan(-1);
    expect(authSlice).to.include('mcpInFlightAdd(1)');
    expect(authSlice).to.include('recordMcpRequest(');
  });
});
