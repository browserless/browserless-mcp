import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { MockAmplitudeMCPAnalytics } from '@amplitude/mcp-analytics/testing';
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  metrics,
  trace,
} from '@opentelemetry/api';
import {
  DataPointType,
  InMemoryMetricExporter,
  AggregationTemporality,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  InMemorySpanExporter,
  SamplingDecision,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import sinon from 'sinon';
import {
  classifyMcpOutcome,
  installMcpSemconv,
  McpSampler,
  parseSamplerRatio,
  resetMcpSemconvForTests,
} from '../../src/lib/mcp-semconv.js';
import {
  initializeAmplitudeAnalytics,
  resetAmplitudeAnalyticsForTests,
} from '../../src/lib/amplitude-analytics.js';
import {
  createSyncInstruments,
  resetSyncInstruments,
} from '../../src/lib/metrics-recorders.js';
import { sessionPrincipal } from '../../src/lib/session-binding.js';
import { hashToken } from '../../src/lib/utils.js';

describe('MCP semantic conventions', () => {
  it('parses ratios and warns only on invalid settings', () => {
    const warn = sinon.stub(console, 'warn');
    try {
      for (const [raw, expected, warns] of [
        [undefined, 0.01, false],
        ['', 0.01, false],
        ['  ', 0.01, false],
        ['0', 0, false],
        ['1', 1, false],
        ['1.0', 1, false],
        ['0.01', 0.01, false],
        ['0.5 ', 0.5, false],
        ['1e-2', 0.01, false],
        ...['-0.1', '1.5', 'abc', 'NaN', 'Infinity'].map(
          (s) => [s, 0.01, true] as const,
        ),
      ] as const) {
        warn.resetHistory();
        assert.equal(parseSamplerRatio(raw), expected, raw);
        assert.equal(warn.callCount, Number(warns), raw);
      }
    } finally {
      warn.restore();
    }
  });

  it('always samples tool calls and ignores remote sampling decisions', () => {
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const remote = trace.setSpanContext(ROOT_CONTEXT, {
      traceId,
      spanId: 'b7ad6b7169203331',
      traceFlags: 1,
      isRemote: true,
    });
    for (const [ratio, method, context, decision] of [
      [0, 'tools/call', ROOT_CONTEXT, SamplingDecision.RECORD_AND_SAMPLED],
      [0, 'tools/list', ROOT_CONTEXT, SamplingDecision.NOT_RECORD],
      [0, 'tools/list', remote, SamplingDecision.NOT_RECORD],
      [1, 'tools/list', ROOT_CONTEXT, SamplingDecision.RECORD_AND_SAMPLED],
    ] as const) {
      assert.equal(
        new McpSampler(ratio).shouldSample(
          context,
          traceId,
          method,
          SpanKind.SERVER,
          { 'mcp.method.name': method },
          [],
        ).decision,
        decision,
      );
    }
  });

  it('classifies tool errors and matches JSON-RPC status codes', () => {
    for (const result of [
      { content: [] },
      { isError: 'true' },
      undefined,
      null,
    ]) {
      assert.deepEqual(classifyMcpOutcome({ result }), {});
    }
    assert.deepEqual(classifyMcpOutcome({ result: { isError: true } }), {
      errorType: '_OTHER',
    });
    for (const code of [-32700, -32600, -32601, -32602, -32002]) {
      assert.deepEqual(classifyMcpOutcome({ error: { code } }), {
        rpcStatusCode: String(code),
      });
    }
    for (const error of [
      { code: -32603 },
      new Error('failure'),
      { code: 1.5 },
      { code: 'ECONNRESET' },
      null,
      undefined,
    ]) {
      assert.deepEqual(classifyMcpOutcome({ error }), {
        rpcStatusCode: '-32603',
        errorType: '-32603',
      });
    }
    assert.deepEqual(classifyMcpOutcome({ error: { code: -32001 } }), {
      rpcStatusCode: '-32001',
      errorType: '-32001',
    });
  });

  it('exports only string and number request IDs, even when owner lookup fails', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    trace.setGlobalTracerProvider(provider);
    installMcpSemconv({
      ownerOf: () => {
        throw new Error('lookup failed');
      },
    });
    try {
      const server = new Server({ name: 'fixture', version: '0' });
      const { _requestHandlers: handlers } = server as unknown as {
        _requestHandlers: Map<
          string,
          (request: object, extra: object) => Promise<unknown>
        >;
      };
      const ping = handlers.get('ping')!;
      for (const requestId of [7, 'abc', undefined, null, {}]) {
        assert.deepEqual(
          await ping(
            { method: 'ping' },
            { requestId, sessionId: 'session-fixture' },
          ),
          {},
        );
      }
      await provider.forceFlush();
      assert.deepEqual(
        exporter
          .getFinishedSpans()
          .map((span) => span.attributes['jsonrpc.request.id']),
        ['7', 'abc', undefined, undefined, undefined],
      );
    } finally {
      resetMcpSemconvForTests();
      trace.disable();
      await provider.shutdown();
    }
  });

  it('traces dispatched operations and records one identity-free duration per operation and session', async () => {
    const spanExporter = new InMemorySpanExporter();
    const tracer = new TracerProvider({
      sampler: new McpSampler(1),
      spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
    });
    const metricExporter = new InMemoryMetricExporter(
      AggregationTemporality.CUMULATIVE,
    );
    const reader = new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: 2 ** 31 - 1,
    });
    const meter = new MeterProvider({ readers: [reader] });
    const originalConnect = Server.prototype.connect;
    const originalSetRequestHandler = Server.prototype.setRequestHandler;
    const mock = new MockAmplitudeMCPAnalytics({
      serverName: 'fixture',
      serverVersion: '1.0.0',
    });
    const instrument = sinon.spy(mock, 'instrumentServer');
    const client = new Client({ name: 'fixture', version: '0' });
    try {
      trace.setGlobalTracerProvider(tracer);
      metrics.setGlobalMeterProvider(meter);
      createSyncInstruments();
      initializeAmplitudeAnalytics('test-key', '1.0.0', () => mock);

      const auth = {
        token: 'fixture-token-not-a-credential',
        apiUrl: 'http://127.0.0.1:9',
      };
      const sessionId = 'sess-raw-1';
      installMcpSemconv({
        ownerOf: (id) => (id === sessionId ? auth : undefined),
      });
      installMcpSemconv({ ownerOf: () => undefined });
      const server = new Server(
        { name: 'fixture', version: '0' },
        { capabilities: { tools: {}, prompts: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
      server.setRequestHandler(
        CallToolRequestSchema,
        ({ params: { name } }) => {
          if (name === 'ok_tool') return { content: [] };
          if (name === 'err_tool') return { isError: true, content: [] };
          throw new McpError(ErrorCode.InvalidParams, `Unknown tool ${name}`);
        },
      );
      server.setRequestHandler(
        GetPromptRequestSchema,
        ({ params: { name } }) => {
          if (name === 'greet') return { messages: [] };
          throw new McpError(ErrorCode.InvalidParams, `Unknown prompt ${name}`);
        },
      );
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      serverTransport.sessionId = sessionId;
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      await client.listTools();
      await client.ping();
      await client.callTool({ name: 'ok_tool' });
      await client.callTool({ name: 'err_tool' });
      await assert.rejects(
        client.callTool({ name: 'unknown_tool' }),
        /Unknown tool/,
      );
      await client.getPrompt({ name: 'greet' });
      await assert.rejects(
        client.getPrompt({ name: 'unknown_prompt' }),
        /Unknown prompt/,
      );
      await client.close();
      await tracer.forceFlush();
      await reader.forceFlush();

      const spans = spanExporter.getFinishedSpans();
      assert.deepEqual(
        spans.map(({ name, attributes: a, status }) => [
          name,
          a['error.type'],
          a['rpc.status_code'],
          status.code,
          a['gen_ai.tool.name'] ?? a['gen_ai.prompt.name'],
        ]),
        [
          ['initialize', undefined, undefined, 0, undefined],
          ['tools/list', undefined, undefined, 0, undefined],
          ['ping', undefined, undefined, 0, undefined],
          ['tools/call ok_tool', undefined, undefined, 0, 'ok_tool'],
          [
            'tools/call err_tool',
            '_OTHER',
            undefined,
            SpanStatusCode.ERROR,
            'err_tool',
          ],
          ['tools/call', undefined, '-32602', 0, undefined],
          ['prompts/get greet', undefined, undefined, 0, 'greet'],
          ['prompts/get', undefined, '-32602', 0, undefined],
        ],
      );
      for (const {
        name,
        kind,
        parentSpanContext,
        status,
        attributes: a,
      } of spans) {
        assert.equal(kind, SpanKind.SERVER);
        assert.equal(parentSpanContext, undefined);
        assert.equal(status.message, undefined);
        assert.equal(a['mcp.method.name'], name.split(' ')[0]);
        assert.equal(a['network.transport'], 'tcp');
        assert.equal(a['network.protocol.name'], 'http');
        assert.equal(
          a['gen_ai.operation.name'],
          name.startsWith('tools/call') ? 'execute_tool' : undefined,
        );
        assert.equal(typeof a['jsonrpc.request.id'], 'string');
        assert.equal(a['mcp.protocol.version'], LATEST_PROTOCOL_VERSION);
        assert.equal(a['mcp.session.id'], hashToken(sessionId));
        assert.equal(
          a['browserless.mcp.owner_ref'],
          hashToken(sessionPrincipal(auth)),
        );
        for (const secret of [
          sessionId,
          auth.token,
          'unknown_tool',
          'unknown_prompt',
        ]) {
          assert.ok(!JSON.stringify({ name, a, status }).includes(secret));
        }
      }

      const data = metricExporter
        .getMetrics()
        .flatMap((m) => m.scopeMetrics.flatMap((s) => s.metrics));
      const operations = data.find(
        (m) => m.descriptor.name === 'mcp.server.operation.duration',
      );
      assert.equal(operations?.dataPointType, DataPointType.HISTOGRAM);
      assert.equal(operations.descriptor.unit, 's');
      assert.equal(
        operations.dataPoints.reduce((n, p) => n + p.value.count, 0),
        spans.length,
      );
      for (const { name, attributes: spanAttributes } of spans) {
        const {
          'mcp.session.id': _session,
          'browserless.mcp.owner_ref': _owner,
          'jsonrpc.request.id': _id,
          ...attributes
        } = spanAttributes;
        const point: (typeof operations.dataPoints)[number] | undefined =
          operations.dataPoints.find(
            (p) =>
              Object.keys(p.attributes).length ===
                Object.keys(attributes).length &&
              Object.entries(attributes).every(
                ([k, v]) => p.attributes[k] === v,
              ),
          );
        assert.ok(point, name);
        assert.deepEqual(
          point.value.buckets.boundaries,
          [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
        );
      }
      const sessions = data.find(
        (m) => m.descriptor.name === 'mcp.server.session.duration',
      );
      assert.equal(sessions?.dataPointType, DataPointType.HISTOGRAM);
      assert.equal(sessions.dataPoints.length, 1);
      assert.equal(sessions.dataPoints[0].value.count, 1);
      assert.deepEqual(sessions.dataPoints[0].attributes, {
        'network.transport': 'tcp',
        'network.protocol.name': 'http',
        'mcp.protocol.version': LATEST_PROTOCOL_VERSION,
      });
      assert.equal(instrument.callCount, 1);
    } finally {
      await client.close();
      resetMcpSemconvForTests();
      resetAmplitudeAnalyticsForTests(originalConnect);
      trace.disable();
      metrics.disable();
      resetSyncInstruments();
      await tracer.shutdown();
      await meter.shutdown();
    }
    assert.equal(Server.prototype.connect, originalConnect);
    assert.equal(Server.prototype.setRequestHandler, originalSetRequestHandler);
  });
});
