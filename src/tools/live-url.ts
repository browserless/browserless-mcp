import { FastMCP, UserError } from 'fastmcp';
import type { ContentResult } from 'fastmcp';
import { z } from 'zod';
import { defineTool, type ToolRunContext } from '../lib/define-tool.js';
import { LIVE_URL_URI, liveURLView } from '../lib/live-url-view.js';
import {
  getActiveSessionByHandle,
  markCallerSessionsSignedIn,
} from '../lib/agent-client.js';
import { agentCapabilities } from '../lib/agent-capabilities.js';
import { prepareHandoff, findHandoff, readHandoff } from '../lib/handoff.js';
import { VIEW_UNAVAILABLE } from '../lib/view-store.js';
import { isCompliant } from './compliance.js';
import type { PreparedView } from '../lib/view-schemas.js';
import {
  DEFAULT_LIVE_URL_INSTRUCTIONS,
  LiveURLInstructionsSchema,
} from './schemas.js';
import type { AnalyticsHelper } from '../lib/analytics.js';
import type {
  BrowserPages,
  BrowserlessSession,
  LiveURLCreated,
  LiveURLState,
  McpConfig,
} from '../@types/types.js';

const stepsSchema = z.array(z.string().trim().min(1).max(300)).max(10);
const currentStepSchema = z.number().int().min(1).max(10);
const instructionsFormatSchema = z.enum(['text', 'markdown']);

export const LiveURLParamsSchema = z.object({
  action: z
    .enum(['create', 'status', 'close', 'pages', 'handoff', 'handoff_status'])
    .describe(
      'pages lists tabs; create mints a link; status and close use liveURLId; handoff and handoff_status run an inline human handoff.',
    ),
  browserId: z
    .string()
    .trim()
    .min(1)
    .describe(
      'Running browser ID from browserless_sessions action active, not an agent sessionId.',
    )
    .optional(),
  sessionId: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'Existing browserless_agent session handle, required for handoff. Keep that browser open first.',
    ),
  viewRef: z
    .string()
    .max(128)
    .optional()
    .describe('Reference returned by handoff, required for handoff_status.'),
  liveURLId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Required for status and close.'),
  targetId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'For create: a targetId from action pages; the link stays on that tab unless mode is follow.',
    ),
  mode: z
    .enum(['follow', 'tab'])
    .optional()
    .describe(
      'For create: tab stays on one tab (default with targetId); follow jumps to new tabs (default without targetId).',
    ),
  mint: z
    .boolean()
    .optional()
    .describe(
      'For pages: return a liveURL per tab. New links are view-only; existing links keep their permissions and may be interactive. Check interactable before sharing.',
    ),
  interactable: z
    .boolean()
    .optional()
    .describe(
      'For create: true lets the person click and type. Default false (view-only).',
    ),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Link lifetime in ms; server caps it at your plan's maximum session time, remaining browser time, and 15 minutes.",
    ),
  quality: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('For create: JPEG quality from 1 to 100. Default 70.'),
  type: z
    .enum(['jpeg', 'png'])
    .optional()
    .describe('For create: stream image format. Default jpeg.'),
  resizable: z
    .boolean()
    .optional()
    .describe('For create: allow the viewer to resize the browser viewport.'),
  showBrowserInterface: z
    .boolean()
    .optional()
    .describe(
      'For create: show the browser chrome. Default true, or false when targetId is set.',
    ),
  instructions: LiveURLInstructionsSchema.optional().describe(
    'Tell the person what to do, for example: Sign in, then click Done. Interactive creates and handoffs default to a generic instruction when omitted. An empty string disables the card for create; inline handoff requires nonblank plain text.',
  ),
  instructionsTitle: z
    .string()
    .trim()
    .max(80)
    .optional()
    .describe('Short title shown with string instructions.'),
  steps: stepsSchema
    .optional()
    .describe('Up to 10 instruction steps, each at most 300 characters.'),
  currentStep: currentStepSchema
    .optional()
    .describe('1-based index of the current instruction step.'),
  doneLabel: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe('Label for the Done button.'),
  failLabel: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe('Label for the failure button.'),
  requesterName: z
    .string()
    .trim()
    .max(60)
    .optional()
    .describe('Name shown as the person who requested the handoff.'),
  instructionsFormat: instructionsFormatSchema
    .optional()
    .describe('Format for string instructions: text or markdown.'),
});

const CreateLiveURLParamsSchema = LiveURLParamsSchema.omit({
  action: true,
  sessionId: true,
  viewRef: true,
  liveURLId: true,
  mint: true,
}).extend({ browserId: LiveURLParamsSchema.shape.browserId.unwrap() });

async function createLiveURL(
  {
    client,
    params,
    apiUrl,
    token,
    userId,
  }: ToolRunContext<z.infer<typeof CreateLiveURLParamsSchema>>,
  config: McpConfig,
  inline: boolean,
): Promise<LiveURLCreated | ContentResult> {
  const { browserId, ...options } = CreateLiveURLParamsSchema.parse(params);
  if (options.interactable === true && options.instructions === undefined) {
    options.instructions = DEFAULT_LIVE_URL_INSTRUCTIONS;
  }
  if (
    options.type === 'png' &&
    options.quality !== undefined &&
    options.quality !== 100
  ) {
    throw new UserError('PNG only supports explicit quality 100.');
  }
  // A person may sign in through an interactive link, so set this before it exists.
  if (options.interactable !== false && token)
    markCallerSessionsSignedIn(apiUrl, token, userId);
  const started = Date.now();
  const result = await client.createLiveURL(browserId, options);
  // Hosts may mount the advertised widget without declaring the MCP Apps
  // extension, so its data cannot depend on uiEnabled.
  return inline
    ? liveURLView(
        result,
        browserId,
        apiUrl,
        started,
        apiUrl === config.browserlessApiUrl
          ? config.publicBrowserlessUrl
          : undefined,
      )
    : result;
}

export function registerLiveURLTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  const inline = !isCompliant(config) && config.transport === 'httpStream';
  const unavailable = async (apiUrl: string, token?: string) =>
    (await agentCapabilities(config, apiUrl, token))?.capabilities[
      'rest-live-viewer'
    ]?.available === false;
  const surfaceForSession = async (session?: BrowserlessSession) =>
    (await unavailable(
      session?.apiUrl ?? config.browserlessApiUrl,
      session?.token ?? config.browserlessToken,
    ))
      ? (false as const)
      : undefined;
  const checkAvailability = async ({
    apiUrl,
    token,
  }: Pick<ToolRunContext<unknown>, 'apiUrl' | 'token'>) => {
    if (await unavailable(apiUrl, token))
      throw new UserError('Live viewer is not available on this endpoint.');
  };
  defineTool<
    z.infer<typeof LiveURLParamsSchema>,
    | LiveURLCreated
    | LiveURLState
    | BrowserPages
    | PreparedView
    | { closed: true }
    | ContentResult
  >(server, config, analytics, {
    name: 'browserless_live_url',
    surfaceForSession,
    description:
      'Create, inspect, list tabs for, or close a live viewer on an existing browser. Returns JSON and does not open a widget. Use browserId from browserless_sessions, not an agent sessionId. ' +
      (inline
        ? 'For an inline viewer, use browserless_create_live_url. '
        : '') +
      'Actions: pages, create, status, close' +
      (!isCompliant(config) && config.transport === 'httpStream'
        ? ', handoff, handoff_status. Handoff works only in MCP Apps clients: pass the agent sessionId and plain-text instructions, show the viewRef with browserless_show, and continue only after handoff_status reports userDone. If the client does not render widgets, or you cannot tell, do not call handoff: run the browserless_agent liveURL command with interactable: true and instructions as the last command of its call, keep that session open, give the person the returned link, and wait for them.'
        : '.') +
      ' Create defaults to a view-only link. Creating a link does not keep the browser alive.',
    parameters: LiveURLParamsSchema,
    annotations: {
      title: 'Browserless Live URL',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    run: async (ctx) => {
      await checkAvailability(ctx);
      const { client, params, token, apiUrl, userId, viewOwner, uiEnabled } =
        ctx;
      if (params.action === 'handoff') {
        const instructions =
          params.instructions ?? DEFAULT_LIVE_URL_INSTRUCTIONS;
        if (
          isCompliant(config) ||
          config.transport !== 'httpStream' ||
          !uiEnabled
        )
          throw new UserError(
            'Inline handoff requires the full HTTP surface and MCP Apps support. Use the agent liveURL command for an external viewer.',
          );
        if (
          !params.sessionId ||
          typeof instructions !== 'string' ||
          !instructions.trim() ||
          instructions.length > 2000
        )
          throw new UserError(
            'Handoff requires an existing agent sessionId and plain-text instructions.',
          );
        const session = getActiveSessionByHandle(
          params.sessionId,
          apiUrl,
          token,
          userId,
          false,
        );
        return prepareHandoff(
          session,
          viewOwner,
          client,
          instructions.trim().slice(0, 2000),
          params.timeout,
          session.apiUrl === config.browserlessApiUrl
            ? config.publicBrowserlessUrl
            : undefined,
        );
      }
      if (params.action === 'handoff_status') {
        const view = params.viewRef && findHandoff(params.viewRef, viewOwner);
        if (!view) throw new UserError(VIEW_UNAVAILABLE);
        return readHandoff(view, client);
      }
      const { action, browserId, liveURLId, mint } =
        LiveURLParamsSchema.parse(params);
      if (!browserId)
        throw new UserError(
          'browserId is required for create, status, close, and pages.',
        );
      if (action === 'pages') return client.listPages(browserId, mint);
      if (action === 'create') {
        return createLiveURL(
          { ...ctx, params: { ...params, browserId } },
          config,
          false,
        );
      }
      if (!liveURLId)
        throw new UserError('liveURLId is required for status and close.');
      if (action === 'status') return client.getLiveURL(browserId, liveURLId);
      await client.closeLiveURL(browserId, liveURLId);
      return { closed: true };
    },
    analyticsProps: (params) => ({ action: params.action }),
    analyticsErrorProps: (params) => {
      const action = LiveURLParamsSchema.shape.action.safeParse(
        (params as { action?: unknown } | undefined)?.action,
      );
      return action.success ? { action: action.data } : {};
    },
    format: (result, params, { uiEnabled }) => {
      if ('content' in result) return result;
      const content = [{ type: 'text' as const, text: JSON.stringify(result) }];
      return inline && uiEnabled
        ? {
            content,
            structuredContent: { kind: 'live-url', action: params.action },
          }
        : content;
    },
  });
  if (inline)
    defineTool(server, config, analytics, {
      name: 'browserless_create_live_url',
      surfaceForSession,
      description:
        'Create a live viewer for an existing browser and display it inline in MCP Apps clients. Other clients receive the viewer URL as JSON. ' +
        'Use a running browserId, not an agent sessionId. Defaults: view-only, jpeg, quality 70, not resizable, browser interface shown (hidden with targetId). ' +
        'Use browserless_live_url action pages to find targetId; mode tab stays on that tab and follow jumps to new tabs. ' +
        'Creating a viewer does not keep the browser alive or pause automation. For a human handoff, use browserless_live_url action handoff, then browserless_show with its viewRef instead. ' +
        'Use browserless_live_url for status and close. Do not also call its create action or browserless_show for this direct viewer.',
      parameters: CreateLiveURLParamsSchema,
      outputSchema: z
        .object({
          kind: z.literal('live-url').describe('Inline live viewer result.'),
          action: z
            .string()
            .describe(
              'create, or a fallback status if the widget cannot render.',
            ),
        })
        .passthrough(),
      _meta: {
        ui: { resourceUri: LIVE_URL_URI },
        'openai/outputTemplate': LIVE_URL_URI,
      },
      annotations: {
        title: 'Create Browserless Live Viewer',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      run: async (ctx) => {
        await checkAvailability(ctx);
        return createLiveURL(ctx, config, true);
      },
      format: (result) =>
        'content' in result
          ? result
          : [{ type: 'text' as const, text: JSON.stringify(result) }],
    });
}
