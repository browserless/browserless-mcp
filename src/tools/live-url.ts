import { FastMCP, UserError } from 'fastmcp';
import type { ContentResult } from 'fastmcp';
import { z } from 'zod';
import { defineTool, type ToolRunContext } from '../lib/define-tool.js';
import { LIVE_URL_URI, liveURLView } from '../lib/live-url-view.js';
import {
  getActiveSessionByHandle,
  markCallerSessionsSignedIn,
} from '../lib/agent-client.js';
import {
  agentCapabilities,
  isBasicAgentTarget,
} from '../lib/agent-capabilities.js';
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
  action: z.enum([
    'create',
    'status',
    'close',
    'pages',
    'handoff',
    'handoff_status',
  ]),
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
  interactable: z.boolean().optional(),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Link lifetime in ms; server caps it at your plan's maximum session time, remaining browser time, and 15 minutes.",
    ),
  quality: z.number().int().min(1).max(100).optional(),
  type: z.enum(['jpeg', 'png']).optional(),
  resizable: z.boolean().optional(),
  showBrowserInterface: z.boolean().optional(),
  instructions: LiveURLInstructionsSchema.optional().describe(
    'Tell the person what to do, for example: Sign in, then click Done. Interactive creates and handoffs default to a generic instruction when omitted. An empty string disables the card for create; inline handoff requires nonblank plain text.',
  ),
  instructionsTitle: z.string().trim().max(80).optional(),
  steps: stepsSchema.optional(),
  currentStep: currentStepSchema.optional(),
  doneLabel: z.string().trim().max(40).optional(),
  failLabel: z.string().trim().max(40).optional(),
  requesterName: z.string().trim().max(60).optional(),
  instructionsFormat: instructionsFormatSchema.optional(),
});

/** What the tool offers for open source Browserless. */
export const basicLiveURLInputSchema = z.toJSONSchema(
  LiveURLParamsSchema.pick({
    liveURLId: true,
    interactable: true,
    quality: true,
    type: true,
  })
    .extend({
      action: z.enum(['create', 'status', 'close', 'pages']),
      browserId: z
        .string()
        .min(1)
        .describe(
          'Browser ID returned by the browserless_agent liveURL command.',
        ),
      targetId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'For create: the tab to show, a targetId from action pages. The link stays on that tab.',
        ),
      timeout: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Link lifetime in ms. 900000 is the default and the maximum.',
        ),
      instructions: z
        .string()
        .optional()
        .describe(
          'Plain text that tells the person what to do, for example: Sign in, then click Done.',
        ),
    })
    .strict(),
  { target: 'draft-7', io: 'input' },
);

const BASIC_DESCRIPTION =
  'Create, check or close a live URL: a link that shows a running browser to a person and, with interactable: true, lets them click and type in it. ' +
  'Use the browserId and liveURLId that the browserless_agent liveURL command returned. ' +
  'Status returns status, reason, interactable, viewerCount and expiresAt (epoch ms). Reason is userDone only after the person clicked Done. ' +
  'Create makes a view-only link by default, and closes the open link of the same browser. The Done button needs interactable: true and instructions. ' +
  'Pages lists the open tabs with targetId, url, title, active and browserContextId; pass a targetId to create to show that tab. ' +
  'A link does not keep the browser alive. Anyone who has the link can use it.';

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
  const unavailable = async (apiUrl: string, token?: string) => {
    const available = (await agentCapabilities(config, apiUrl, token))
      ?.capabilities['rest-live-viewer']?.available;
    // Open source reports the viewer as available only when it is turned on.
    return (await isBasicAgentTarget(config, { apiUrl, token }))
      ? available !== true
      : available === false;
  };
  const surfaceForSession = async (session?: BrowserlessSession) => {
    const hidden = await unavailable(
      session?.apiUrl ?? config.browserlessApiUrl,
      session?.token ?? config.browserlessToken,
    );
    if (hidden) return false as const;
    return (await isBasicAgentTarget(config, session))
      ? { inputSchema: basicLiveURLInputSchema }
      : undefined;
  };
  const checkAvailability = async ({
    apiUrl,
    token,
  }: Pick<ToolRunContext<unknown>, 'apiUrl' | 'token'>) => {
    if (await unavailable(apiUrl, token))
      throw new UserError('Live viewer is not available on this endpoint.');
  };
  const description =
    'Create, inspect, or close a live viewer link for an existing browser through REST, without an agent connection. ' +
    'Returns JSON without opening a widget. Direct create does not pause automation. ' +
    (inline
      ? 'To create a direct inline viewer in MCP Apps clients, use browserless_create_live_url instead. '
      : '') +
    'Use pages to list browser tabs; mint=true adds per-tab live links. Reused links may be interactive, while new bulk links are view-only and pinned to their tabs. ' +
    'Pages returns targetId, url, title, active, and browserContextId. Create accepts targetId to stream a specific tab; mode follow jumps to new tabs, while tab stays on one tab. ' +
    'Create options default on the server: view-only, jpeg, quality 70, not resizable, browser interface shown (hidden with targetId). ' +
    "Link lifetime defaults to 15 minutes, capped by your plan's maximum session time and remaining browser time; creating a link does not keep the browser alive. " +
    'For a human handoff, pass instructions explaining what to do and when to click Done. ' +
    'Interactive creates and handoffs supply a generic instruction when omitted. For create, an empty string disables the card and Done button; view-only creates have no default instructions. ' +
    'Instructions accept a string or an object with layout, format, title, summary, steps, and currentStep. ' +
    'For string instructions use instructionsTitle, steps, currentStep, and instructionsFormat beside instructions. ' +
    'doneLabel, failLabel, and requesterName are always top-level options. ' +
    'Status returns status, reason, interactable, viewerCount, and expiresAt (epoch ms). ' +
    'Ended links remain inspectable until their browser closes; closing an ended link returns not found. ' +
    (!isCompliant(config) && config.transport === 'httpStream'
      ? 'Action handoff is the inline human handoff and works only when your client renders MCP Apps widgets (inline viewers in the conversation); in any other client it returns an error. If your client does not render MCP Apps widgets, or you cannot tell, do not call handoff: run the browserless_agent liveURL command with interactable: true and instructions as the last command of its call, keep that session open, give the person the returned link, and wait for them. In MCP Apps clients, call handoff with the existing agent sessionId and plain-text instructions. Keep the browser open first. This pauses automation and returns a viewRef: display it with browserless_show. Wait for the person, then use handoff_status with that viewRef; continue with a fresh snapshot in the same session only when reason is userDone. Never open a replacement browser.'
      : '');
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
    description,
    describeForSession: async (session) =>
      (await isBasicAgentTarget(config, session))
        ? BASIC_DESCRIPTION
        : description,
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
      if (
        (params.action === 'handoff' || params.action === 'handoff_status') &&
        (await isBasicAgentTarget(config, { apiUrl, token }))
      )
        throw new UserError(
          `Action "${params.action}" is not available on this endpoint. Run the browserless_agent liveURL command and give the person its link.`,
        );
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
