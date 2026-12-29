import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { z } from 'zod';
import { defineTool, assertHttpScheme } from '../lib/define-tool.js';
import { profileField } from './schemas.js';
import { isCompliant, COMPLIANT_EXPORT_DESCRIPTION } from './compliance.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import { downloadExtension } from '../lib/download-store.js';
import { fileLinkFor, formatDownloads } from './agent.js';
import type {
  ExportParams,
  GenericApiResult,
  McpConfig,
} from '../@types/types.js';

export const ExportParamsSchema = z.object({
  url: z.url().describe('The URL to export (must be http or https)'),
  gotoOptions: z
    .object({
      waitUntil: z
        .union([
          z.enum(['load', 'domcontentloaded', 'networkidle0', 'networkidle2']),
          z.array(
            z.enum([
              'load',
              'domcontentloaded',
              'networkidle0',
              'networkidle2',
            ]),
          ),
        ])
        .optional()
        .describe('When to consider navigation complete'),
      timeout: z
        .number()
        .optional()
        .describe('Navigation timeout in milliseconds'),
      referer: z.string().optional().describe('Referer header value'),
    })
    .optional()
    .describe('Puppeteer Page.goto() options for navigation'),
  bestAttempt: z
    .boolean()
    .optional()
    .describe(
      'When true, proceed even if awaited events fail or timeout. Useful for slow or SPA pages that time out waiting for load/networkidle.',
    ),
  includeResources: z
    .boolean()
    .optional()
    .describe(
      'When true, bundle all linked resources (CSS, JS, images) into a ZIP file.',
    ),
  waitForTimeout: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Milliseconds to wait after page load before exporting'),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Request timeout in milliseconds'),
  profile: profileField('before the page is exported'),
  toDisk: z
    .boolean()
    .optional()
    .describe(
      'Save the result outside model context. Native MCP sessions default binary results to saving; false explicitly requests inline output. Legacy/stdio omission preserves existing output.',
    ),
});

// Fail-closed param allowlist (.pick, not .omit) — a new full-schema field stays
// off until allowed. Drops includeResources (bulk ZIP) + profile (auth); .strict() rejects extras.
const CompliantExportParamsSchema = ExportParamsSchema.pick({
  url: true,
  bestAttempt: true,
  waitForTimeout: true,
  timeout: true,
})
  .extend({
    gotoOptions: ExportParamsSchema.shape.gotoOptions
      .unwrap()
      .pick({ waitUntil: true, timeout: true })
      .strict()
      .optional()
      .describe(
        'Navigation options: when to treat the page as loaded (waitUntil) and the navigation timeout in milliseconds.',
      ),
  })
  .strict();

export function registerExportTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  const compliant = isCompliant(config);

  defineTool<ExportParams, GenericApiResult>(server, config, analytics, {
    name: 'browserless_export',
    failureStatus: { origin: 'api' },
    description: compliant
      ? COMPLIANT_EXPORT_DESCRIPTION
      : 'Export a webpage from a URL via the Browserless /export API. ' +
        'Fetches the URL and returns its content in the native format ' +
        '(HTML, PDF, image, etc.). Automatically detects the content type. ' +
        'Set includeResources=true to bundle all page assets (CSS, JS, images) ' +
        'into a ZIP archive for offline use.',
    // Cast: Zod's generic is invariant, so the ternary needs it. The compliant .pick
    // schema is a structural subtype; FastMCP's runtime schema + compliance spec are the real guards.
    parameters: (compliant
      ? CompliantExportParamsSchema
      : ExportParamsSchema) as z.ZodType<ExportParams>,
    annotations: {
      title: 'Browserless Export',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    validateUrl: (p) => assertHttpScheme(p.url),
    profileNotFoundMessage: (profile) =>
      `Profile "${profile}" was not found for the configured API ` +
      `token. Create the profile with Browserless.saveProfile in a ` +
      `live session first, or omit the profile parameter to export ` +
      `the page anonymously.`,
    run: async ({ client, params, log, signal }) => {
      // Defense-in-depth (parity with the agent allowlist): the `.pick().strict()`
      // schema already rejects `includeResources`, but guard run() too so a future
      // schema regression can't forward bulk asset capture to the backend.
      if (compliant && params.includeResources !== undefined) {
        throw new UserError(
          'includeResources is not available on this endpoint.',
        );
      }
      if (compliant && params.profile !== undefined) {
        throw new UserError(
          'Authentication profiles are not available on this endpoint.',
        );
      }
      if (compliant && params.gotoOptions?.referer !== undefined) {
        throw new UserError(
          'gotoOptions.referer is not available on this endpoint.',
        );
      }
      const response = await client.exportPage(
        {
          url: params.url,
          gotoOptions: params.gotoOptions,
          bestAttempt: params.bestAttempt,
          includeResources: params.includeResources,
          waitForTimeout: params.waitForTimeout,
          timeout: params.timeout,
          profile: params.profile,
        },
        signal,
      );
      log.debug(
        `Export response: ok=${response.ok}, status=${response.statusCode}, ` +
          `contentType=${response.contentType}, size=${response.size}`,
      );
      return response;
    },
    analyticsProps: (params, result) => ({
      url: params.url,
      ok: result.ok,
      status_code: result.statusCode,
      content_type: result.contentType,
      size: result.size,
      include_resources: params.includeResources ?? false,
      profile_used: !!params.profile,
    }),
    format: async (
      response,
      params,
      { token, sessionId, artifactDelivery, viewOwner },
    ) => {
      if (!response.ok) {
        throw new UserError(
          `Export failed (status ${response.statusCode}): ${response.data.slice(0, 500)}`,
        );
      }
      const filenameMatch = response.contentDisposition?.match(
        /filename[^;=\n]*=["']?([^"';\n]*)["']?/,
      );
      const filename = filenameMatch?.[1] ?? new URL(params.url).hostname;
      if (
        !compliant &&
        (params.toDisk === true ||
          (params.toDisk === undefined &&
            artifactDelivery === 'mcp-resource' &&
            response.isBinary))
      ) {
        return formatDownloads(
          [
            {
              filename:
                filenameMatch?.[1] ??
                `${filename}${downloadExtension(response.contentType)}`,
              mimeType: response.contentType,
              data: response.isBinary
                ? response.data
                : Buffer.from(response.data).toString('base64'),
            },
          ],
          '',
          '',
          {
            transport: config.transport,
            mcpBaseUrl: config.mcpBaseUrl,
            token,
            sessionId,
            artifactDelivery,
            link: fileLinkFor(config, viewOwner, !!params.profile),
          },
        );
      }
      const blocks: Content[] = [];
      if (response.isBinary) {
        blocks.push({
          type: 'text' as const,
          text: compliant
            ? `This address returned a ${response.contentType} file (${response.size} bytes), not a web page, so its content isn't included. Export works for HTML, plain text, JSON and XML.`
            : `[Exported "${filename}" – ${response.contentType}, ` +
              `${response.size} bytes, base64-encoded]\n${response.data}`,
        });
      } else {
        blocks.push({ type: 'text' as const, text: response.data });
      }
      blocks.push({
        type: 'text' as const,
        text: [
          '---',
          `URL: ${params.url}`,
          compliant ? '' : `Filename: ${filename}`,
          `Content-Type: ${response.contentType}`,
          compliant ? '' : `Status: ${response.statusCode}`,
          compliant ? '' : `Size: ${response.size} bytes`,
          params.includeResources ? 'Resources: included (ZIP)' : '',
          '---',
        ]
          .filter(Boolean)
          .join('\n'),
      });
      return blocks;
    },
  });
}
