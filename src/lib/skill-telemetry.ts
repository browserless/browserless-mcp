import { z } from 'zod';
import { exportLogRecord } from './otlp-log.js';

const common = {
  domain: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[a-z0-9.\-:[\]]+$/)
    .catch('invalid'),
  request_id: z.uuid(),
  run_id: z.uuid().optional(),
  attempt: z.number().int().min(1).max(100),
  duration_ms: z.number().int().nonnegative(),
  http_status: z.number().int().min(100).max(599).optional(),
  stage: z.enum(['fetch', 'decode', 'validate']),
};

// Strip unknown properties before either transport; the queue's token is
// added separately for its existing server-side identity enrichment.
export const retrievalSchema = z.discriminatedUnion('result', [
  z.object({
    ...common,
    result: z.literal('hit'),
    skill_count: z.number().int().positive(),
  }),
  z.object({ ...common, result: z.literal('miss'), skill_count: z.literal(0) }),
  z.object({
    ...common,
    result: z.literal('error'),
    error_category: z.enum([
      'timeout',
      'network_error',
      'http_error',
      'invalid_json',
      'invalid_shape',
    ]),
  }),
]);

export const skillSource = (source: string): string =>
  [
    'cli_agent',
    'script_builder',
    'autologin',
    'agent_run',
    'mcp_client',
    'claude-plugin',
    'cursor-plugin',
    'gemini-extension',
    'dify-plugin',
  ].includes(source)
    ? source
    : 'unknown';

let nextDiagnosticAt = 0;

/** OTLP/HTTP JSON to the operator's collector. Disabled unless configured. */
export const logSkillEvent = async (
  event: 'skill.retrieval.failed' | 'skill.telemetry.delivery_failed',
  fields: Record<string, string | number>,
): Promise<void> => {
  await exportLogRecord({
    scope: 'skill-catalog',
    event,
    severity: 'WARN',
    attributes: fields,
  });
};

export const skillDeliveryFailed = (event: string): void => {
  if (
    !['Skill Retrieval Completed', 'Skill Lookup', 'MCP Skill'].includes(event)
  )
    return;
  const now = Date.now();
  if (now < nextDiagnosticAt && nextDiagnosticAt - now <= 60_000) return;
  nextDiagnosticAt = now + 60_000;
  void logSkillEvent('skill.telemetry.delivery_failed', {
    originating_event: event,
    error_category: 'delivery_error',
  });
};
