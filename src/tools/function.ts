import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { z } from 'zod';
import { defineTool } from '../lib/define-tool.js';
import { profileField } from './schemas.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import { downloadExtension } from '../lib/download-store.js';
import { inlinePdfLine } from '../lib/agent-media.js';
import { formatDownloads } from './agent.js';
import type {
  FunctionParams,
  GenericApiResult,
  McpConfig,
} from '../@types/types.js';

export const FunctionParamsSchema = z.object({
  code: z
    .string()
    .describe(
      'JavaScript (ESM) code to execute. The default export receives ' +
        '{ page, context }, and what it returns is the response: return bytes ' +
        '(the Uint8Array from page.screenshot() or page.pdf()) directly to get ' +
        'an image, audio or file back; a string comes back as text; any other ' +
        'object comes back as JSON text. A { data, type } wrapper is not unwrapped.',
    ),
  context: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Optional context object passed to the function as the second argument.',
    ),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Request timeout in milliseconds'),
  profile: profileField('before the function executes'),
  toDisk: z
    .boolean()
    .optional()
    .describe(
      'Save the result outside model context, including JSON/text. Native MCP sessions default binary results to saving; false explicitly requests inline analysis. Legacy/stdio omission preserves existing output.',
    ),
});

/**
 * Hard cap for text responses. Larger payloads are rejected with a clear
 * remediation message instead of silently torching context. ~4 chars/token →
 * 200,000 chars ≈ 50,000 tokens.
 */
export const MAX_TEXT_RESPONSE_CHARS = 200_000;

const buildMetadata = (response: GenericApiResult): string =>
  [
    '---',
    `Content-Type: ${response.contentType}`,
    `Status: ${response.statusCode}`,
    `Size: ${response.size} bytes`,
    '---',
  ].join('\n');

/**
 * Convert a /function HTTP response into MCP content blocks: image/* and
 * audio/* become vision/audio input, other binary becomes a resource blob,
 * and text becomes TextContent (throws past MAX_TEXT_RESPONSE_CHARS).
 */
export const formatFunctionContent = (
  response: GenericApiResult,
): Content[] => {
  const baseMime = response.contentType.split(';')[0].trim().toLowerCase();
  const metadata = buildMetadata(response);

  if (response.isBinary) {
    if (baseMime.startsWith('image/')) {
      return [
        { type: 'text', text: metadata },
        { type: 'image', data: response.data, mimeType: baseMime },
      ];
    }
    if (baseMime.startsWith('audio/')) {
      return [
        { type: 'text', text: metadata },
        { type: 'audio', data: response.data, mimeType: baseMime },
      ];
    }
    const ext = downloadExtension(baseMime);
    return [
      { type: 'text', text: metadata },
      {
        type: 'resource',
        resource: {
          uri: `browserless://function/result${ext}`,
          mimeType: baseMime,
          blob: response.data,
        },
      },
    ];
  }

  if (response.data.length > MAX_TEXT_RESPONSE_CHARS) {
    const approxTokens = Math.round(response.data.length / 4);
    const capTokens = Math.round(MAX_TEXT_RESPONSE_CHARS / 4);
    // The code tags analytics; the message still reaches the caller.
    throw Object.assign(
      new UserError(
        `Function returned ${response.data.length} chars (~${approxTokens} tokens), ` +
          `exceeding the ${MAX_TEXT_RESPONSE_CHARS}-char (~${capTokens}-token) limit. ` +
          `Either filter/summarize inside your function, pass toDisk: true to save large text/JSON outside model context, or — for binary outputs such as ` +
          `image/jpeg, image/png, audio/mpeg or application/pdf — return the bytes directly ` +
          `(for example return await page.screenshot({ type: "png" })) instead of wrapping ` +
          `them in an object or a base64 string, so they come back as a proper content block.`,
      ),
      { code: 'RESPONSE_TOO_LARGE' },
    );
  }

  return [
    { type: 'text', text: response.data },
    { type: 'text', text: metadata },
  ];
};

export function registerFunctionTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  defineTool<FunctionParams, GenericApiResult>(server, config, analytics, {
    name: 'browserless_function',
    failureStatus: { origin: 'api', badRequest: 'SCRIPT_ERROR' },
    description:
      'Execute custom Puppeteer JavaScript code on the Browserless cloud. ' +
      'Your function receives a Puppeteer `page` object and optional `context` data. ' +
      '\n\n' +
      'Set toDisk=true to save any result, including JSON/text, outside the conversation. ' +
      'Native MCP sessions save binary results by default; toDisk=false explicitly requests inline analysis. ' +
      'Saving follows the returned delivery instructions and requires a verified client path. ' +
      '\n\nFor inline analysis:\n' +
      'What the function returns decides the response:\n' +
      '  - Bytes (a Uint8Array), e.g. `return await page.screenshot({ type: "png" })` or ' +
      '`return await page.pdf()`: the file type is detected from the bytes. PNG/JPEG/WebP → ' +
      'vision content block (~1.5K tokens); MP3/WAV → audio content block; PDFs are attached ' +
      'with an HTTP link that works for one hour or a stdio file path that lasts up to 15 minutes, ' +
      'unless you use a saved `profile`. Other files are attached without a link. ' +
      'To turn a public page into a PDF, use browserless_pdf.\n' +
      '  - A string → text\n' +
      '  - Any other object or array → JSON text. A `{ data, type }` wrapper is NOT unwrapped, ' +
      'so wrapped bytes come back as a huge JSON text that fails the limit below\n' +
      '\n' +
      'For a JPEG screenshot pass `quality: 90` or higher: below 90 Chrome writes a JPEG ' +
      'layout that some chat clients display covered in coloured stripes.\n' +
      '\n' +
      'Return the Uint8Array as-is: `Buffer` is not available inside the function, and a ' +
      'base64 string comes back as text, not an image.\n' +
      '\n' +
      'Text responses are capped at 200,000 characters (~50K tokens). Larger text payloads ' +
      'will be rejected — filter or summarize inside your function, or return the raw bytes ' +
      'if you actually meant to return a file.\n' +
      '\n' +
      'Useful for complex scraping, form filling, or any browser automation that requires custom code.',
    parameters: FunctionParamsSchema,
    annotations: {
      title: 'Browserless Function',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    profileNotFoundMessage: (profile) =>
      `Profile "${profile}" was not found for the configured API ` +
      `token. Create the profile with Browserless.saveProfile in a ` +
      `live session first, or omit the profile parameter to run the ` +
      `function anonymously.`,
    run: async ({ client, params, log }) => {
      const response = await client.runFunction({
        code: params.code,
        context: params.context,
        timeout: params.timeout,
        profile: params.profile,
      });
      log.debug(
        `Function response: ok=${response.ok}, status=${response.statusCode}, ` +
          `contentType=${response.contentType}, size=${response.size}`,
      );
      return response;
    },
    analyticsProps: (params, result) => ({
      ok: result.ok,
      status_code: result.statusCode,
      content_type: result.contentType,
      size: result.size,
      profile_used: !!params.profile,
    }),
    format: async (
      response,
      params,
      { token, sessionId, artifactDelivery, viewOwner },
    ) => {
      if (!response.ok) {
        throw new UserError(
          `Function execution failed (status ${response.statusCode}): ${response.data.slice(0, 500)}`,
        );
      }
      if (
        params.toDisk === true ||
        (params.toDisk === undefined &&
          artifactDelivery === 'mcp-resource' &&
          response.isBinary)
      ) {
        return formatDownloads(
          [
            {
              filename: `function-result${downloadExtension(response.contentType)}`,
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
          },
        );
      }
      const content = formatFunctionContent(response);
      const [metadata, file] = content;
      if (metadata.type === 'text' && file.type === 'resource') {
        const line =
          file.resource.mimeType === 'application/pdf'
            ? await inlinePdfLine(
                config,
                { token, sessionId, viewOwner },
                {
                  filename: 'function-result.pdf',
                  data: response.data,
                  profile: params.profile,
                },
              )
            : 'This file is only attached to this reply; there is no link for it.';
        metadata.text += `\n${line}`;
      }
      return content;
    },
  });
}
