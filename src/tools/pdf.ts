import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { z } from 'zod';
import type { McpConfig } from '../@types/types.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import { assertHttpScheme, defineTool } from '../lib/define-tool.js';
import { fileLinkUrl, mediaOrigin } from '../lib/agent-media.js';
import {
  downloadOwner,
  FILE_TRANSFER_MAX_BYTES,
  storeDownload,
} from '../lib/download-store.js';
import { fileLinks } from '../lib/view-store.js';
import { isBasicAgentTarget } from '../lib/agent-capabilities.js';

/** Largest PDF attached to the reply; larger files are sent as a link only. */
export const PDF_ATTACH_MAX_BYTES = 1_000_000;

export const PDF_DESCRIPTION =
  'Turn a public web page into a PDF. The reply links to the file for one hour (or gives a file path when the server runs on your own machine) and attaches the PDF itself when it is small enough for the chat to read. Takes an http or https URL, a paper size (letter or a4, default letter) and an orientation (portrait or landscape, default portrait). Cookie banners are hidden and page backgrounds are not printed. Each call opens a fresh browser.';

export const PdfParamsSchema = z
  .object({
    url: z.string().describe('Public http or https address of the page.'),
    paperSize: z
      .enum(['letter', 'a4'])
      .default('letter')
      .describe('Paper size.'),
    orientation: z
      .enum(['portrait', 'landscape'])
      .default('portrait')
      .describe('Page orientation.'),
  })
  .strict();

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);

export function registerPdfTool(
  server: FastMCP,
  config: McpConfig,
  analytics: AnalyticsHelper | undefined,
): void {
  defineTool(server, config, analytics, {
    name: 'browserless_pdf',
    description: PDF_DESCRIPTION,
    describeForSession: async (session) =>
      (await isBasicAgentTarget(config, session))
        ? PDF_DESCRIPTION.replace(
            'Cookie banners are hidden and page backgrounds are not printed.',
            'Page backgrounds are not printed.',
          )
        : PDF_DESCRIPTION,
    parameters: PdfParamsSchema,
    annotations: {
      title: 'Save page as PDF',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    validateUrl: (params) => assertHttpScheme(params.url),
    connectorAttachments: true,
    analyticsProps: (params) => ({ url: params.url }),
    analyticsErrorProps: (params) => ({ url: params.url }),
    run: async ({ client, params, apiUrl, token }) =>
      client.pdf({
        url: params.url,
        format: params.paperSize,
        landscape: params.orientation === 'landscape',
        blockConsentModals: !(await isBasicAgentTarget(config, {
          apiUrl,
          token,
        })),
      }),
    async format(result, params, context) {
      if (!result.ok)
        throw new UserError(
          `PDF failed (status ${result.statusCode}): ${result.data}`,
        );
      if (!result.contentType.startsWith('application/pdf'))
        throw new UserError(
          `PDF failed: the server returned ${result.contentType}, not a PDF.`,
        );
      const body = Buffer.from(result.data, 'base64');
      if (body.length > FILE_TRANSFER_MAX_BYTES)
        throw new UserError(
          `The PDF is ${megabytes(body.length)} MB, over the 50 MB limit.`,
        );
      const filename =
        new URL(params.url).hostname.replace(/[^A-Za-z0-9._-]/g, '_') + '.pdf';
      const attach = body.length <= PDF_ATTACH_MAX_BYTES;
      const lines = [
        `PDF of ${params.url} (${body.length} bytes, ${params.paperSize}, ${params.orientation}).`,
      ];
      let pointer: string | undefined;
      if (config.transport === 'stdio') {
        const record = await storeDownload(
          filename,
          'application/pdf',
          body,
          downloadOwner(context.token ?? ''),
          context.sessionId,
        );
        lines.push(`Saved to ${record.path}; it is deleted after 15 minutes.`);
        pointer = ' Use the saved file above.';
      } else if (mediaOrigin(config)) {
        const stored = await fileLinks.put(context.viewOwner, {
          mimeType: 'application/pdf',
          filename,
          body,
        });
        if (stored) {
          lines.push(
            `Open or save it here (the link works for 1 hour, until ${new Date(stored.expires).toISOString()}): ${fileLinkUrl(config, stored.capability)}`,
          );
          pointer = ' Use the link above.';
        } else if (!attach) {
          // No link and no attachment would be a successful reply with no PDF.
          throw new UserError(
            `The PDF is ${megabytes(body.length)} MB, too large to attach, and the server couldn't store it for a link right now. Try again later.`,
          );
        } else {
          lines.push(
            "The server couldn't store the PDF for a link right now, so it is only attached to this reply.",
          );
        }
      }
      // No link and no attachment would be a successful reply with no PDF.
      if (!attach && !pointer)
        throw new UserError(
          `The PDF is ${megabytes(body.length)} MB, too large to attach, and this server has no public address for file links. Set MCP_BASE_URL to the server's https address.`,
        );
      if (!attach)
        lines.push(
          `The file is ${megabytes(body.length)} MB, too large to attach to this reply.${pointer ?? ''}`,
        );
      const content: Content[] = [{ type: 'text', text: lines.join('\n') }];
      if (attach)
        content.push({
          type: 'resource',
          resource: {
            uri: `browserless://pdf/${filename}`,
            mimeType: 'application/pdf',
            blob: result.data,
          },
        });
      return content;
    },
  });
}
