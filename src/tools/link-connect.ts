import { FastMCP, UserError } from 'fastmcp';
import { z } from 'zod';
import { defineTool } from '../lib/define-tool.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import type {
  McpConfig,
  StripeLinkAction,
  StripeLinkConnectionResponse,
} from '../@types/types.js';
import { structuredResult } from '../lib/tool-output.js';

export const StripeLinkConnectParamsSchema = z
  .object({
    action: z
      .enum(['status', 'connect', 'disconnect'])
      .describe(
        'Check Stripe Link status, start the connection flow, or disconnect the wallet.',
      ),
  })
  .strict();

type StripeLinkConnectParams = { action: StripeLinkAction };

export function registerStripeLinkConnectTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  defineTool<StripeLinkConnectParams, StripeLinkConnectionResponse>(
    server,
    config,
    analytics,
    {
      name: 'browserless_link_connect',
      description:
        'Manage the Browserless Stripe Link wallet. Use action "status" to ' +
        'check availability; it never returns a URL. Use "connect" to mint a ' +
        'Stripe-owned authorization URL to give the user, or "disconnect" to ' +
        'remove the connection. When "status" is not_connected, call "connect" ' +
        'to obtain that URL — the status instruction alone has no link. Never ' +
        'ask the user for raw card details.',
      parameters: StripeLinkConnectParamsSchema,
      outputSchema: z.object({
        status: z
          .enum(['connected', 'not_connected'])
          .describe('Whether Stripe Link is connected.'),
        authorization_url: z
          .string()
          .optional()
          .describe('Stripe authorization URL from the connect action.'),
        instruction: z.string().describe('What the user should do next.'),
      }),
      annotations: {
        title: 'Browserless Stripe Link Connection',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      run: async ({ client, params, log, userRole, identityToken }) => {
        if (params.action !== 'status') {
          if (userRole === undefined) {
            throw new UserError(
              'Connecting or disconnecting Stripe Link requires an OAuth-authenticated session. Sign in with your Browserless account instead of using an API token.',
            );
          }
          if (userRole !== 'owner' && userRole !== 'admin') {
            throw new UserError(
              'Only account owners and admins can connect or disconnect Stripe Link.',
            );
          }
        }
        const response = await client.stripeLinkConnection(
          params.action,
          identityToken,
        );
        log.debug(`Stripe Link ${params.action}: status=${response.status}`);
        return response;
      },
      analyticsProps: (params, result) => ({
        action: params.action,
        status: result.status,
      }),
      format: (result) =>
        structuredResult(
          [
            {
              type: 'text' as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
          result,
        ),
    },
  );
}
