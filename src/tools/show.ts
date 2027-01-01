import type { FastMCP } from 'fastmcp';
import { UserError } from 'fastmcp';
import { z } from 'zod';
import type { McpConfig } from '../@types/types.js';
import type { AnalyticsHelper } from '../lib/analytics.js';
import { defineTool, type ToolRunContext } from '../lib/define-tool.js';
import { accountQuery } from '../lib/account-api.js';
import { replayViews, VIEW_UNAVAILABLE } from '../lib/view-store.js';
import { ShowOutputSchema, VIEW_URI } from '../lib/view-schemas.js';
import { findHandoff, readHandoff } from '../lib/handoff.js';
import { HandoffStateSchema } from '../lib/view-schemas.js';
import { mediaOrigin } from '../lib/agent-media.js';
import { AgentRunSummarySchema } from '../lib/agent-run-view.js';
import { isBasicAgentTarget } from '../lib/agent-capabilities.js';

const ViewParams = z.object({
  viewRef: z
    .string()
    .max(128)
    .describe('Exact viewRef returned by the producer tool.'),
});
const showDescription =
  'Display a prepared Browserless replay, screenshot gallery, video, human handoff, account usage, active sessions, request-log explorer, or hosted agent run timeline inline. Pass the exact viewRef returned by its producer tool. Never repeats browser actions, downloads, or creates another handoff.';

// Recheck the source under the current API credential: revoked access/deleted
// recordings must not remain readable through a previously prepared reference.
async function authorize(
  config: McpConfig,
  ctx: ToolRunContext<{ viewRef: string }>,
) {
  const view = replayViews.require(ctx.params.viewRef, ctx.viewOwner);
  // Captured media is an owned snapshot, independent of the live browser/replay API.
  if (view.prepared.kind === 'agent-media') return;
  if (await isBasicAgentTarget(config, ctx))
    throw new UserError(VIEW_UNAVAILABLE);
  if (view.prepared.kind === 'agent-run') {
    try {
      await ctx.client.getAgentRun(
        AgentRunSummarySchema.parse(view.prepared.data).runId,
      );
    } catch {
      throw new UserError(VIEW_UNAVAILABLE);
    }
    return;
  }
  if (view.prepared.kind === 'request-logs') {
    try {
      const result = await accountQuery<{
        requestLogs: { nextCursor: string | null } | null;
      }>(
        config,
        ctx.token,
        'query LogViewAccess($apiToken: String!) { requestLogs(apiToken: $apiToken, limit: 1) { nextCursor } }',
      );
      if (!result.requestLogs) throw new Error('Unavailable');
    } catch {
      throw new UserError(VIEW_UNAVAILABLE);
    }
    return;
  }
  if (['usage', 'active-sessions'].includes(view.prepared.kind)) {
    try {
      const result = await accountQuery<{
        accountSummary: { accountId: string | null } | null;
      }>(
        config,
        ctx.token,
        'query AccountViewAccess($apiToken: String!) { accountSummary(apiToken: $apiToken) { accountId } }',
      );
      if (!result.accountSummary) throw new Error('Unavailable');
    } catch {
      throw new UserError(VIEW_UNAVAILABLE);
    }
    return;
  }
  try {
    const result = await accountQuery<{
      sessionReplayBySessionId: { sessionId: string } | null;
    }>(
      config,
      ctx.token,
      `query ReplayViewAccess($apiToken: String!, $sessionId: String!) {
        sessionReplayBySessionId(apiToken: $apiToken, sessionId: $sessionId) { sessionId }
      }`,
      { sessionId: view.sessionId },
    );
    if (result.sessionReplayBySessionId?.sessionId !== view.sessionId)
      throw new Error('Unavailable');
  } catch {
    throw new UserError(VIEW_UNAVAILABLE);
  }
}

export function registerShowTools(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  defineTool(server, config, analytics, {
    name: 'browserless_show',
    description: showDescription,
    describeForSession: async (session) =>
      (await isBasicAgentTarget(config, session))
        ? 'Display captured screenshots inline. Pass the exact viewRef returned by browserless_agent. Never repeats browser actions.'
        : showDescription,
    collectPrompt: false,
    parameters: ViewParams,
    outputSchema: ShowOutputSchema,
    annotations: {
      title: 'Show Browserless View',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { ui: { resourceUri: VIEW_URI }, 'openai/outputTemplate': VIEW_URI },
    run: async (ctx) => {
      const handoff = findHandoff(ctx.params.viewRef, ctx.viewOwner);
      if (handoff) {
        if (await isBasicAgentTarget(config, ctx))
          throw new UserError(VIEW_UNAVAILABLE);
        const state = await readHandoff(handoff, ctx.client);
        return {
          content: [{ type: 'text' as const, text: handoff.prepared.summary }],
          structuredContent: structuredClone(handoff.prepared),
          _meta: {
            payload: {
              state,
              ...(state.status === 'open' ? { liveURL: handoff.liveURL } : {}),
            },
          },
        };
      }
      await authorize(config, ctx);
      return replayViews.show(
        ctx.params.viewRef,
        ctx.viewOwner,
        mediaOrigin(config),
      );
    },
    format: (result) => result,
  });
  if (config.transport === 'httpStream')
    defineTool(server, config, analytics, {
      name: 'browserless_handoff_state',
      description:
        'Widget-only status reader for an existing human handoff. Never creates, completes, or renews a live viewer.',
      parameters: ViewParams,
      outputSchema: HandoffStateSchema.extend({ sessionId: z.string() }),
      annotations: {
        title: 'Read Handoff State',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { visibility: ['app'] } },
      run: async (ctx) => {
        const view = findHandoff(ctx.params.viewRef, ctx.viewOwner);
        if (!view) throw new UserError(VIEW_UNAVAILABLE);
        return readHandoff(view, ctx.client);
      },
      format: (state) => ({
        content: [{ type: 'text', text: JSON.stringify(state) }],
        structuredContent: state,
      }),
    });
  defineTool(server, config, analytics, {
    name: 'browserless_view_data',
    description:
      'Widget-only reader for a prepared replay. Not a rendering tool. Use the original viewRef and opaque cursor; never fetch replay data into the conversation.',
    parameters: ViewParams.extend({
      cursor: z
        .string()
        .max(128)
        .optional()
        .describe('Opaque cursor from the previous view-data page.'),
      encoding: z
        .enum(['identity', 'gzip'])
        .default('identity')
        .describe('Payload encoding requested by the widget.'),
    }),
    outputSchema: z.object({
      complete: z.boolean(),
      nextCursor: z.string().optional(),
    }),
    annotations: {
      title: 'Read View Data',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { ui: { visibility: ['app'] } },
    run: async (ctx) => {
      await authorize(config, ctx);
      return replayViews.read(
        ctx.params.viewRef,
        ctx.viewOwner,
        ctx.params.encoding,
        ctx.params.cursor,
      );
    },
    format: (result) => result,
  });
}
