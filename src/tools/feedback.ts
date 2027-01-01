import { FastMCP, UserError } from 'fastmcp';
import { z } from 'zod';

import { accountQuery } from '../lib/account-api.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import { defineTool } from '../lib/define-tool.js';
import { structuredResult } from '../lib/tool-output.js';
import { FEEDBACK_TOOL_NAME } from '../lib/feedback-hint.js';
import { redactSecrets } from '../lib/redact.js';
import type { McpConfig } from '../@types/types.js';

const ID_PATTERN = /^[A-Za-z0-9:._-]{1,200}$/;
const CONTEXT_LIMIT = 4000;
const CREDENTIAL_KEY =
  /(?:^|[\s_-])(?:(?:proxy[-_])?authorization|(?:set[-_])?cookie|pass(?:word|wd)?|pwd|secret|api[\s_-]?key|(?:access[\s_-]?|auth(?:orization)?[\s_-]?)?token|otp|mfa|2fa)(?:[\s_-]value)?$/i;

function redactContext(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value, CONTEXT_LIMIT);
  if (Array.isArray(value)) return value.map(redactContext);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        redactSecrets(key, CONTEXT_LIMIT),
        CREDENTIAL_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, '$1 $2'))
          ? '[REDACTED]'
          : redactContext(entry),
      ]),
    );
  }
  return value;
}

export const FeedbackParamsSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe(
      'What you tried, what happened, what you expected, and any error text.',
    ),
  category: z
    .enum([
      'tool_error',
      'missing_capability',
      'confusing_output',
      'documentation',
      'other',
    ])
    .optional()
    .describe('Kind of feedback. Defaults to other.'),
  severity: z
    .enum(['high', 'medium', 'low'])
    .optional()
    .describe(
      'high: the user is blocked; medium: they found a workaround; low: minor.',
    ),
  toolName: z
    .string()
    .max(100)
    .optional()
    .describe('The Browserless tool the feedback is about.'),
  context: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Structured diagnostic details such as error text, tool arguments, or environment. Omit secrets and personal data.',
    ),
  requestId: z
    .string()
    .regex(ID_PATTERN)
    .optional()
    .describe(
      'A request id from browserless_logs, if the feedback is about one.',
    ),
  sessionId: z
    .string()
    .regex(ID_PATTERN)
    .optional()
    .describe('The sessionId from browserless_agent, if you have one.'),
});

export type FeedbackParams = z.infer<typeof FeedbackParamsSchema>;

interface FeedbackResponse {
  submitMcpFeedback: {
    issueNumber: number | null;
    refused: 'rate_limited' | 'unavailable' | null;
  };
}

const SUBMIT_MCP_FEEDBACK_MUTATION = `
  mutation SubmitMcpFeedback(
    $apiToken: String!
    $message: String!
    $category: McpFeedbackCategory
    $severity: McpFeedbackSeverity
    $toolName: String
    $context: String
    $requestId: String
    $sessionId: String
    $clientName: String
    $clientVersion: String
    $transport: String
  ) {
    submitMcpFeedback(
      apiToken: $apiToken
      message: $message
      category: $category
      severity: $severity
      toolName: $toolName
      context: $context
      requestId: $requestId
      sessionId: $sessionId
      clientName: $clientName
      clientVersion: $clientVersion
      transport: $transport
    ) {
      issueNumber
      refused
    }
  }
`;

export function registerFeedbackTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  defineTool<FeedbackParams, FeedbackResponse>(server, config, analytics, {
    name: FEEDBACK_TOOL_NAME,
    // The report itself is the user's content; don't also ask for their prompt.
    collectPrompt: false,
    description:
      'Offer to report Browserless tool errors, missing capabilities, confusing or wrong output, ' +
      'and documentation problems. Also accepts general suggestions. This files a support ' +
      'ticket on the connected account and may email the account owner. Before calling, show the user the exact ' +
      'report you will send and only call after they confirm. Never include ' +
      'credentials, API keys, passwords, or personal data, and do not paste page ' +
      'content the user has not approved. For a tool error, include the sessionId ' +
      'or request id if you have one.',
    parameters: FeedbackParamsSchema,
    outputSchema: z.object({
      issueNumber: z.number().describe('Support ticket number.'),
    }),
    annotations: {
      title: 'Send feedback to Browserless',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    // Redaction can lengthen text, so the server's limits are enforced after
    // it. The ids skip redaction: its long-hex rule would mask them.
    run: async ({ params, token, mcpSource, elicit, signal }) => {
      const redactedContext =
        params.context === undefined
          ? undefined
          : redactContext(params.context);
      const context = JSON.stringify(redactedContext);
      if (context && context.length > CONTEXT_LIMIT) {
        throw new UserError(
          'Feedback context is too long. Shorten it to 4000 characters when serialized.',
        );
      }
      const report = {
        message: redactSecrets(params.message).slice(0, 2000),
        context: redactedContext,
        category: params.category,
        severity: params.severity,
        toolName:
          params.toolName === undefined
            ? undefined
            : redactSecrets(params.toolName).slice(0, 100),
        requestId: params.requestId,
        sessionId: params.sessionId,
        clientName: mcpSource.client_name?.slice(0, 100),
        clientVersion: mcpSource.client_version?.slice(0, 100),
        transport: mcpSource.transport.slice(0, 100),
      };

      if (elicit) {
        const approval = await elicit(
          {
            mode: 'form',
            message: `Send this report to Browserless support? The account owner may receive an email.\n\n${JSON.stringify(report, null, 2)}`,
            requestedSchema: {
              type: 'object',
              properties: {
                confirm: { type: 'boolean', title: 'Send feedback' },
              },
              required: ['confirm'],
            },
          },
          { signal },
        );
        if (
          approval.action !== 'accept' ||
          approval.content?.confirm !== true
        ) {
          throw new UserError('Feedback was not sent.');
        }
      }
      signal?.throwIfAborted();

      return accountQuery<FeedbackResponse>(
        // A retried write could file the same ticket twice.
        { ...config, maxRetries: 0 },
        token,
        SUBMIT_MCP_FEEDBACK_MUTATION,
        { ...report, context },
      );
    },
    analyticsProps: (params) => ({
      category: params.category ?? 'other',
      severity: params.severity ?? null,
    }),
    format: ({ submitMcpFeedback: { issueNumber, refused } }) => {
      if (refused === 'rate_limited') {
        throw new UserError(
          'Too much feedback sent recently. Try again later.',
        );
      }
      if (refused === 'unavailable' || issueNumber === null) {
        throw new UserError(
          "Feedback couldn't be sent right now. Try again later.",
        );
      }
      return structuredResult(
        [
          {
            type: 'text' as const,
            text: `Feedback sent to Browserless (ticket #${issueNumber}). The team may follow up by email.`,
          },
        ],
        { issueNumber },
      );
    },
  });
}
