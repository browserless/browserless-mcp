import { FastMCP, UserError, type Content } from 'fastmcp';
import { z } from 'zod';
import type { GenericApiResult, McpConfig } from '../@types/types.js';
import type { AnalyticsHelper } from '../lib/analytics.js';
import { assertHttpScheme, defineTool } from '../lib/define-tool.js';
import {
  fileLinkUrl,
  matchesMediaType,
  mediaOrigin,
} from '../lib/agent-media.js';
import {
  downloadOwner,
  FILE_TRANSFER_MAX_BYTES,
  storeDownload,
} from '../lib/download-store.js';
import { LighthouseDeviceSchema } from '../lib/performance-summary.js';
import { fileLinks } from '../lib/view-store.js';

export const SCREENSHOT_ATTACH_MAX_BYTES = 3_900_000;
export const SCREENSHOT_MAX_SIDE_PX = 8000;
export const SCREENSHOT_DESCRIPTION =
  'Take a screenshot of a public web page. The reply links to the image for one hour (or gives a file path when the server runs on your own machine) and attaches the image itself when it is small enough for the chat to read. Takes an http or https URL, a device (desktop or mobile, default desktop) and whether to capture the full page (default false: only the visible area). The visible area is a PNG; a full page is a JPEG. Cookie banners are hidden. Each call opens a fresh browser.';

const ScreenshotParamsSchema = z
  .object({
    url: z.string().describe('Public http or https address of the page.'),
    device: LighthouseDeviceSchema.default('desktop').describe(
      'Window size: desktop (1350x940) or mobile (412x823 at 1.75x).',
    ),
    fullPage: z
      .boolean()
      .default(false)
      .describe('Capture the whole page instead of only the visible area.'),
  })
  .strict();

type ScreenshotMime = 'image/png' | 'image/jpeg';

export function imageSize(
  body: Buffer,
  mimeType: ScreenshotMime,
): { width: number; height: number } | undefined {
  if (!matchesMediaType(body, mimeType)) return;
  if (mimeType === 'image/png') {
    if (!body.subarray(12, 16).equals(Buffer.from('IHDR'))) return;
    const width = body.readUInt32BE(16);
    const height = body.readUInt32BE(20);
    return width && height ? { width, height } : undefined;
  }

  // JPEG dimensions are in a start-of-frame segment before the scan data.
  let offset = 2;
  while (body[offset++] === 0xff) {
    while (body[offset] === 0xff) offset++;
    const marker = body[offset++];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (
      marker === 0xda ||
      marker === 0xd9 ||
      marker === 0 ||
      offset + 2 > body.length
    )
      return;
    const length = body.readUInt16BE(offset);
    if (length < 2 || offset + length > body.length) return;
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      if (length < 8) return;
      const height = body.readUInt16BE(offset + 3);
      const width = body.readUInt16BE(offset + 5);
      return width && height ? { width, height } : undefined;
    }
    offset += length;
  }
  return undefined;
}

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);

export function registerScreenshotTool(
  server: FastMCP,
  config: McpConfig,
  analytics: AnalyticsHelper | undefined,
): void {
  defineTool(server, config, analytics, {
    name: 'browserless_screenshot',
    description: SCREENSHOT_DESCRIPTION,
    parameters: ScreenshotParamsSchema,
    annotations: {
      title: 'Take a screenshot',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    validateUrl: (params) => assertHttpScheme(params.url),
    connectorAttachments: true,
    failureStatus: { origin: 'api' },
    analyticsProps: (params, result: GenericApiResult) => ({
      url: params.url,
      ok: result.ok,
      status_code: result.statusCode,
    }),
    analyticsErrorProps: (params) => ({ url: params.url }),
    run: ({ client, params }) => client.screenshot(params),
    async format(result, params, context) {
      if (!result.ok)
        throw new UserError(
          `Screenshot failed (status ${result.statusCode}): ${result.data}`,
        );
      const mimeType = params.fullPage ? 'image/jpeg' : 'image/png';
      const imageError = () =>
        Object.assign(
          new UserError(
            `Screenshot failed: the server returned ${result.contentType}, not a readable image.`,
          ),
          { code: 'INVALID_RESPONSE' },
        );
      if (result.contentType.split(';', 1)[0].trim().toLowerCase() !== mimeType)
        throw imageError();
      const body = Buffer.from(result.data, 'base64');
      if (body.length > FILE_TRANSFER_MAX_BYTES)
        throw Object.assign(
          new UserError(
            `The screenshot is ${megabytes(body.length)} MB, over the 50 MB limit.`,
          ),
          { code: 'RESPONSE_TOO_LARGE' },
        );
      const size = imageSize(body, mimeType);
      if (!size) throw imageError();
      const filename =
        new URL(params.url).hostname.replace(/[^A-Za-z0-9._-]/g, '_') +
        (params.fullPage ? '.jpg' : '.png');
      const attach =
        body.length <= SCREENSHOT_ATTACH_MAX_BYTES &&
        size.width <= SCREENSHOT_MAX_SIDE_PX &&
        size.height <= SCREENSHOT_MAX_SIDE_PX;
      const dims = `${size.width}x${size.height} px`;
      const lines = [
        `Screenshot of ${params.url} (${body.length} bytes, ${params.device}, ${params.fullPage ? 'full page' : 'visible area'}, ${dims}).`,
      ];
      let pointer: string | undefined;
      if (config.transport === 'stdio') {
        const record = await storeDownload(
          filename,
          mimeType,
          body,
          downloadOwner(context.token ?? ''),
          context.sessionId,
        );
        lines.push(`Saved to ${record.path}; it is deleted after 15 minutes.`);
        pointer = ' Use the saved file above.';
      } else if (mediaOrigin(config)) {
        const stored = await fileLinks.put(context.viewOwner, {
          mimeType,
          filename,
          body,
        });
        if (stored) {
          lines.push(
            `Open or save it here (the link works for 1 hour, until ${new Date(stored.expires).toISOString()}): ${fileLinkUrl(config, stored.capability)}`,
          );
          pointer = ' Use the link above.';
        } else if (!attach) {
          throw Object.assign(
            new UserError(
              `The screenshot is too large to attach (${megabytes(body.length)} MB, ${dims}), and the server couldn't store it for a link right now. Try again later.`,
            ),
            { code: 'SERVER_ERROR' },
          );
        } else {
          lines.push(
            "The server couldn't store the screenshot for a link right now, so it is only attached to this reply.",
          );
        }
      }
      if (!attach && !pointer)
        throw Object.assign(
          new UserError(
            `The screenshot is too large to attach (${megabytes(body.length)} MB, ${dims}), and this server has no public address for file links. Set MCP_BASE_URL to the server's https address.`,
          ),
          { code: 'RESPONSE_TOO_LARGE' },
        );
      if (!attach)
        lines.push(
          `The image is too large to attach to this reply (${megabytes(body.length)} MB, ${dims}; the limit is 3.9 MB and 8000 px per side).${pointer}`,
        );
      const content: Content[] = [{ type: 'text', text: lines.join('\n') }];
      if (attach)
        content.push({
          type: 'resource',
          resource: {
            uri: `browserless://screenshot/${filename}`,
            mimeType,
            blob: result.data,
          },
        });
      return content;
    },
  });
}
