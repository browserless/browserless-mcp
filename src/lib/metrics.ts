// Hosted OpenTelemetry setup for traces, metrics and logs exported over OTLP.
//
// Safety contract (see initTelemetry / index.ts):
//   - Only started on the httpStream transport. In stdio mode stdout is the
//     JSON-RPC channel, so no exporter is ever constructed there and nothing can
//     pollute the protocol. All diagnostics here go to stderr (console.error).
//   - Started best-effort inside try/catch: a telemetry failure must never crash
//     or block the server. `recordToolRequest` is always safe to call — when the
//     SDK isn't started it resolves to a no-op meter.

import {
  metrics,
  logs,
  SeverityNumber,
  type BatchObservableResult,
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import {
  installMcpSemconv,
  McpSampler,
  parseSamplerRatio,
} from './mcp-semconv.js';
import type { BrowserlessSession } from '../@types/types.js';
import {
  trackedSessionCount,
  inFlightExecCount,
  reapedSessionTotal,
} from './session-reaper.js';
import {
  activeAgentSessionCount,
  pendingSessionCount,
  inFlightCommandCount,
  sweptSessionTotal,
} from './agent-client.js';
import {
  METER_NAME,
  createSyncInstruments,
  resetSyncInstruments,
  getMcpInFlight,
  collectAccountWindow,
} from './metrics-recorders.js';

const DEFAULT_EXPORT_INTERVAL_MS = 60_000;

// Export cadence in milliseconds, overridable via OTEL_METRIC_EXPORT_INTERVAL —
// the standard OTel var the rest of the fleet sets (to 300000 = 5 min). Floored
// at 1s so a fumbled value can't hammer the collector; invalid falls back.
const resolveExportIntervalMs = (): number => {
  const parsed = Number(process.env.OTEL_METRIC_EXPORT_INTERVAL);
  return Number.isFinite(parsed) && parsed >= 1000
    ? parsed
    : DEFAULT_EXPORT_INTERVAL_MS;
};

export interface TelemetryOptions {
  /** OTLP base endpoint, e.g. http://localhost:4318 (signal paths appended). */
  endpoint: string;
  serviceName: string;
  serviceVersion: string;
  surface: 'full' | 'connector';
  ownerOf: (sessionId: string) => BrowserlessSession | undefined;
  /** Live FastMCP httpStream session count (server.sessions.length). */
  getLiveSessionCount: () => number;
}

// Mirror console.error / console.warn to OTLP logs so the server's existing
// stderr diagnostics also reach the collector, without rewriting every call
// site. Additive: the original console still writes to stderr. Only installed
// on the httpStream transport, so stdio's stdout protocol is never involved.
export const bridgeConsole = (): (() => void) => {
  // Capture the raw originals (Node's console methods are safe to call
  // detached) so restore returns console to exactly what it was.
  const original = {
    error: console.error,
    warn: console.warn,
  };
  const logger = logs.getLogger(METER_NAME);
  const toBody = (args: unknown[]): string =>
    args
      .map((a) =>
        typeof a === 'string'
          ? a
          : a instanceof Error
            ? (a.stack ?? a.message)
            : (() => {
                try {
                  return JSON.stringify(a);
                } catch {
                  return String(a);
                }
              })(),
      )
      .join(' ');
  const mirror =
    (
      severityNumber: SeverityNumber,
      severityText: string,
      write: typeof original.error,
    ) =>
    (...args: unknown[]): void => {
      write(...args);
      try {
        const isError = args.some((arg) => arg instanceof Error);
        logger.emit({
          severityNumber: isError ? SeverityNumber.ERROR : severityNumber,
          severityText: isError ? 'ERROR' : severityText,
          attributes: { 'log.iostream': 'stderr' },
          body: toBody(args),
        });
      } catch {
        // Never let a log-export failure break logging.
      }
    };
  // MCP uses stderr for informational diagnostics too; the stream is not severity.
  console.error = mirror(SeverityNumber.INFO, 'INFO', original.error);
  console.warn = mirror(SeverityNumber.WARN, 'WARN', original.warn);
  return () => {
    console.error = original.error;
    console.warn = original.warn;
  };
};

/** Strip trailing slashes so appending `/v1/...` can never double them. */
export const normalizeOtlpBase = (endpoint: string): string =>
  endpoint.replace(/\/+$/, '');

/**
 * Start traces, metrics and logs export to the OTLP collector. Hosted mode only; call
 * inside try/catch. Returns a shutdown fn that flushes the final batch.
 */
export const initTelemetry = (
  opts: TelemetryOptions,
): (() => Promise<void>) => {
  const base = normalizeOtlpBase(opts.endpoint);
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: opts.serviceName,
    [ATTR_SERVICE_VERSION]: opts.serviceVersion,
    'browserless.mcp.surface': opts.surface,
  });

  const runtime = new RuntimeNodeInstrumentation({ enabled: false });
  const reader = new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url: `${base}/v1/metrics` }),
    exportIntervalMillis: resolveExportIntervalMs(),
  });
  const sdk = new NodeSDK({
    resource,
    autoDetectResources: false,
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url: `${base}/v1/traces` }),
      }),
    ],
    sampler: new McpSampler(
      parseSamplerRatio(process.env.OTEL_TRACES_SAMPLER_ARG),
    ),
    spanLimits: { attributeValueLengthLimit: 256 },
    textMapPropagator: null,
    instrumentations: [runtime],
    metricReaders: [reader],
    logRecordProcessors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: `${base}/v1/logs` }),
      }),
    ],
  });
  sdk.start();
  registerApplicationInstruments(opts.getLiveSessionCount);
  createSyncInstruments();
  installMcpSemconv({ ownerOf: opts.ownerOf });
  const restoreConsole = bridgeConsole();

  return async () => {
    restoreConsole();
    try {
      // Flush the final batch, but never let a flush to an unreachable collector
      // block process exit (the OTLP export timeout is far longer than any
      // shutdown should wait). Race it against a short, unref'd deadline.
      await Promise.race([
        // Collect the final account-window log before NodeSDK shuts down its
        // logger and meter concurrently.
        reader.forceFlush().finally(() => sdk.shutdown()),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 2_000).unref();
        }),
      ]);
    } catch {
      // Best-effort flush — a telemetry failure must not delay shutdown.
    } finally {
      // NodeSDK shuts down providers, but does not disable instrumentations.
      runtime.disable();
      resetSyncInstruments();
    }
  };
};

// Application state and process totals not supplied by runtime instrumentation.
export const registerApplicationInstruments = (
  getLiveSessionCount: () => number,
): void => {
  const meter = metrics.getMeter(METER_NAME);

  const memGauge = meter.createObservableGauge(
    'browserless.mcp.process.memory_bytes',
    {
      description: 'Process memory usage',
      unit: 'By',
    },
  );
  const uptimeGauge = meter.createObservableGauge(
    'browserless.mcp.process.uptime_seconds',
    {
      description: 'Process uptime; a reset toward 0 marks a restart',
      unit: 's',
    },
  );
  const mcpInFlightGauge = meter.createObservableGauge(
    'browserless.mcp.auth.in_flight',
    {
      description: 'Inbound MCP requests (POST /mcp) currently authenticating',
      unit: '{request}',
    },
  );
  // Keep account hashes out of metric labels: cumulative gauges retain old
  // series. Export the bounded top-account list as one structured log per window.
  const logger = logs.getLogger(METER_NAME);
  const activeAccounts = meter.createObservableGauge(
    'browserless.mcp.accounts.active',
    {
      description:
        'Distinct accounts (hashed token) that drove load in the window',
    },
  );

  // "What the server is currently holding" — the session pools the idle reaper
  // and sweep keep bounded. A flat `sessions.tracked` confirms they stay
  // bounded; a steady climb is the regression signal.
  const liveSessions = meter.createObservableGauge(
    'browserless.mcp.sessions.live',
    {
      description: 'Live FastMCP httpStream sessions',
    },
  );
  const trackedSessions = meter.createObservableGauge(
    'browserless.mcp.sessions.tracked',
    {
      description: 'Session ids tracked by the idle reaper',
    },
  );
  const inFlightExec = meter.createObservableGauge(
    'browserless.mcp.sessions.in_flight_exec',
    { description: 'Sessions with a tool execution in flight' },
  );
  const agentSessions = meter.createObservableGauge(
    'browserless.mcp.agent.sessions.active',
    { description: 'Agent browser sessions held in the pool' },
  );
  const pendingSessions = meter.createObservableGauge(
    'browserless.mcp.agent.sessions.pending',
    {
      description: 'Agent sessions mid-creation (in-flight getOrCreateSession)',
    },
  );
  const agentCommands = meter.createObservableGauge(
    'browserless.mcp.agent.commands.in_flight',
    { description: 'Pooled agent sessions with a command in flight' },
  );
  const reaped = meter.createObservableCounter(
    'browserless.mcp.sessions.reaped',
    {
      description: 'Idle MCP sessions closed by the reaper (cumulative)',
    },
  );
  const swept = meter.createObservableCounter(
    'browserless.mcp.agent.sessions.swept',
    {
      description:
        'Idle agent sessions proper-closed by the sweep (cumulative)',
    },
  );

  meter.addBatchObservableCallback(
    (obs: BatchObservableResult) => {
      const mem = process.memoryUsage();
      obs.observe(memGauge, mem.rss, { type: 'rss' });
      obs.observe(memGauge, mem.heapUsed, { type: 'heap_used' });
      obs.observe(memGauge, mem.heapTotal, { type: 'heap_total' });
      obs.observe(memGauge, mem.external, { type: 'external' });
      obs.observe(uptimeGauge, process.uptime());
      obs.observe(mcpInFlightGauge, getMcpInFlight());

      obs.observe(liveSessions, getLiveSessionCount());
      obs.observe(trackedSessions, trackedSessionCount());
      obs.observe(inFlightExec, inFlightExecCount());
      obs.observe(agentSessions, activeAgentSessionCount());
      obs.observe(pendingSessions, pendingSessionCount());
      obs.observe(agentCommands, inFlightCommandCount());
      obs.observe(reaped, reapedSessionTotal());
      obs.observe(swept, sweptSessionTotal());

      const accounts = collectAccountWindow();
      obs.observe(activeAccounts, accounts.active);
      if (accounts.active > 0)
        logger.emit({
          severityNumber: SeverityNumber.INFO,
          severityText: 'INFO',
          body: {
            event: 'browserless.mcp.account.window',
            active_accounts: accounts.active,
            top_accounts: accounts.top,
          },
        });
    },
    [
      memGauge,
      uptimeGauge,
      mcpInFlightGauge,
      activeAccounts,
      liveSessions,
      trackedSessions,
      inFlightExec,
      agentSessions,
      pendingSessions,
      agentCommands,
      reaped,
      swept,
    ],
  );
};
