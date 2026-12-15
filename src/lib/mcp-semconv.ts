import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
} from '@opentelemetry/api';
import {
  SamplingDecision,
  TraceIdRatioBasedSampler,
  type Sampler,
} from '@opentelemetry/sdk-trace';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { BrowserlessSession } from '../@types/types.js';
import {
  METER_NAME,
  recordMcpOperation,
  recordMcpSession,
} from './metrics-recorders.js';
import { sessionPrincipal } from './session-binding.js';
import { hashToken } from './utils.js';

const DEFAULT_TRACE_RATIO = 0.01;
const NOT_ERRORS = new Set([-32700, -32600, -32601, -32602, -32002]);
const NETWORK = { 'network.transport': 'tcp', 'network.protocol.name': 'http' };

export const parseSamplerRatio = (raw: string | undefined): number => {
  if (!raw?.trim()) return DEFAULT_TRACE_RATIO;
  const ratio = Number(raw);
  if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) return ratio;
  console.warn('[browserless-mcp] invalid OTEL_TRACES_SAMPLER_ARG, using 0.01');
  return DEFAULT_TRACE_RATIO;
};

export class McpSampler implements Sampler {
  private readonly fallback: TraceIdRatioBasedSampler;

  constructor(private readonly ratio: number) {
    this.fallback = new TraceIdRatioBasedSampler(ratio);
  }

  shouldSample: Sampler['shouldSample'] = (
    context,
    traceId,
    _name,
    _kind,
    attributes,
  ) =>
    attributes['mcp.method.name'] === 'tools/call'
      ? { decision: SamplingDecision.RECORD_AND_SAMPLED }
      : this.fallback.shouldSample(context, traceId);

  toString(): string {
    return `McpSampler{tools/call=always, other=${this.ratio}}`;
  }
}

type Outcome = { result: unknown } | { error: unknown };

export const classifyMcpOutcome = (
  outcome: Outcome,
): {
  errorType?: string;
  rpcStatusCode?: string;
} => {
  if ('result' in outcome) {
    const result = outcome.result as { isError?: unknown } | null | undefined;
    return result && typeof result === 'object' && result.isError === true
      ? { errorType: '_OTHER' }
      : {};
  }
  const error = outcome.error;
  const raw =
    error && typeof error === 'object' && 'code' in error
      ? error.code
      : undefined;
  const code =
    typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : -32603;
  return {
    rpcStatusCode: String(code),
    ...(NOT_ERRORS.has(code) ? {} : { errorType: String(code) }),
  };
};

let restore: (() => void) | undefined;

export const installMcpSemconv = ({
  ownerOf,
}: {
  ownerOf: (sessionId: string) => BrowserlessSession | undefined;
}): void => {
  if (restore) return;
  const originalSetRequestHandler = Server.prototype.setRequestHandler;
  const originalConnect = Server.prototype.connect;
  const protocolVersions = new WeakMap<Server, string>();
  const connected = new WeakSet<Server>();

  Server.prototype.setRequestHandler = function (schema, handler) {
    originalSetRequestHandler.call(this, schema, async (request, extra) => {
      const method = request.method;
      const attributes: Record<string, string> = {
        ...NETWORK,
        'mcp.method.name': method,
      };
      const version = protocolVersions.get(this);
      if (version) attributes['mcp.protocol.version'] = version;
      if (method === 'tools/call')
        attributes['gen_ai.operation.name'] = 'execute_tool';
      const id = extra.requestId;
      let span: Span | undefined;
      try {
        span = trace.getTracer(METER_NAME).startSpan(
          method,
          {
            kind: SpanKind.SERVER,
            attributes: {
              ...attributes,
              ...(typeof id === 'string' || typeof id === 'number'
                ? { 'jsonrpc.request.id': String(id) }
                : {}),
            },
          },
          ROOT_CONTEXT,
        );
      } catch {
        // Telemetry must not prevent dispatch.
      }

      const start = performance.now();
      let outcome: Outcome = { result: undefined };
      try {
        const result = await handler(
          request as Parameters<typeof handler>[0],
          extra,
        );
        outcome = { result };
        return result;
      } catch (error) {
        outcome = { error };
        throw error;
      } finally {
        const seconds = (performance.now() - start) / 1000;
        try {
          if ('result' in outcome) {
            if (method === 'initialize') {
              const negotiated = (
                outcome.result as { protocolVersion?: unknown } | undefined
              )?.protocolVersion;
              if (typeof negotiated === 'string') {
                protocolVersions.set(this, negotiated);
                attributes['mcp.protocol.version'] = negotiated;
              }
            }
            const name = request.params?.name;
            if (
              typeof name === 'string' &&
              (method === 'tools/call' || method === 'prompts/get')
            ) {
              attributes[
                method === 'tools/call'
                  ? 'gen_ai.tool.name'
                  : 'gen_ai.prompt.name'
              ] = name;
              span?.updateName(`${method} ${name}`);
            }
          }
          const { errorType, rpcStatusCode } = classifyMcpOutcome(outcome);
          if (rpcStatusCode) attributes['rpc.status_code'] = rpcStatusCode;
          if (errorType) attributes['error.type'] = errorType;
          span?.setAttributes(attributes);
          if (errorType) span?.setStatus({ code: SpanStatusCode.ERROR });
          if (span?.isRecording() && typeof extra.sessionId === 'string') {
            span.setAttribute('mcp.session.id', hashToken(extra.sessionId));
            const auth = ownerOf(extra.sessionId);
            if (auth)
              span.setAttribute(
                'browserless.mcp.owner_ref',
                hashToken(sessionPrincipal(auth)),
              );
          }
        } catch {
          // Keep the handler's original result or error.
        } finally {
          recordMcpOperation(seconds, attributes);
          try {
            span?.end();
          } catch {
            /* best effort */
          }
        }
      }
    });
  };

  Server.prototype.connect = async function (transport) {
    await originalConnect.call(this, transport);
    // Amplitude can re-enter connect on the same Server.
    if (connected.has(this)) return;
    connected.add(this);
    const start = performance.now();
    const previous = transport.onclose;
    let closed = false;
    transport.onclose = () => {
      if (!closed) {
        closed = true;
        const version = protocolVersions.get(this);
        recordMcpSession((performance.now() - start) / 1000, {
          ...NETWORK,
          ...(version ? { 'mcp.protocol.version': version } : {}),
        });
      }
      previous?.();
    };
  };

  restore = () => {
    Server.prototype.setRequestHandler = originalSetRequestHandler;
    Server.prototype.connect = originalConnect;
    restore = undefined;
  };
};

export const resetMcpSemconvForTests = (): void => restore?.();
