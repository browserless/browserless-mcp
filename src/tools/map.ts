import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { z } from 'zod';
import { defineTool, assertHttpScheme } from '../lib/define-tool.js';
import { structuredResult } from '../lib/tool-output.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import { isCompliant, COMPLIANT_MAP_DESCRIPTION } from './compliance.js';
import type { MapParams, MapResponse, McpConfig } from '../@types/types.js';

export const SitemapModeSchema = z.enum(['include', 'skip', 'only']);

export const MapParamsSchema = z.object({
  url: z
    .url()
    .describe('The base URL to start mapping from (must be http or https)'),
  search: z
    .string()
    .optional()
    .describe('Search query to order results by relevance'),
  limit: z
    .number()
    .int()
    .positive()
    .max(5000)
    .optional()
    .default(100)
    .describe('Maximum number of links to return (default: 100, max: 5000)'),
  sitemap: SitemapModeSchema.optional()
    .default('include')
    .describe('Sitemap handling: "include" (default), "skip", "only"'),
  includeSubdomains: z
    .boolean()
    .optional()
    .default(true)
    .describe('Include URLs from subdomains (default: true)'),
  ignoreQueryParameters: z
    .boolean()
    .optional()
    .default(true)
    .describe('Exclude URLs with query parameters (default: true)'),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Request timeout in milliseconds'),
});

const CompliantMapParamsSchema = MapParamsSchema.extend({
  limit: z
    .number()
    .int()
    .positive()
    .max(500)
    .optional()
    .default(100)
    .describe('Maximum number of URLs to return (default: 100, max: 500)'),
}).strict();

export function formatCoverageLines(
  response: MapResponse,
  params: MapParams,
): string[] {
  const coverage = response.coverage;
  if (!coverage) {
    return [
      'Coverage: may be partial. The API did not report which sources were read; linked pages are not visited.',
    ];
  }

  const { sitemapUrls, pagesScanned, timedOut } = coverage;
  const limit = params.limit ?? 100;
  const mode = params.sitemap ?? 'include';

  const sitemap =
    sitemapUrls === null
      ? 'Sitemap: not checked (sitemap mode "skip")'
      : `Sitemap: ${sitemapUrls} of the returned URLs came from a sitemap`;

  const count = pagesScanned.length;
  let pages = 'Page links: none read';
  if (count > 0) {
    pages = `Links read from ${count} page${count === 1 ? '' : 's'}: ${pagesScanned.join(', ')}. Linked pages were not visited.`;
  } else if (mode === 'only') {
    pages = 'Page links: not read (sitemap mode "only")';
  }

  const returned = response.links?.length ?? 0;
  let verdict =
    'Coverage: may be partial. Pages that are neither in the sitemap nor linked from the start page are not listed.';
  if (timedOut) {
    verdict =
      'Coverage: may be partial. The request timed out before mapping finished.';
  } else if (returned === limit) {
    verdict = `Coverage: may be partial. ${returned} URLs returned, which is the limit of ${limit}.`;
  }

  return [sitemap, pages, verdict];
}

export function registerMapTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  const compliant = isCompliant(config);
  defineTool<MapParams, MapResponse>(server, config, analytics, {
    name: 'browserless_map',
    description: compliant
      ? COMPLIANT_MAP_DESCRIPTION
      : 'List the URLs of a website using Browserless. ' +
        "Reads the site's sitemap and the links on the start page only; linked pages are not visited, so the result is often a partial list of the site. " +
        "Returns URLs with optional titles and descriptions, followed by a coverage summary that says how many URLs came from the sitemap and which page's links were read. " +
        'Use the search parameter to order results by relevance to a query. ' +
        'Useful for site audits and content discovery.',
    parameters: compliant ? CompliantMapParamsSchema : MapParamsSchema,
    outputSchema: z
      .object({
        links: z
          .array(z.unknown())
          .optional()
          .describe('Discovered page URLs.'),
      })
      .passthrough(),
    annotations: {
      title: 'Browserless Map',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    validateUrl: (p) => assertHttpScheme(p.url),
    run: async ({ client, params, log }) => {
      if (compliant && (params.limit ?? 100) > 500) {
        throw new UserError('limit can be at most 500 on this endpoint.');
      }
      const response = await client.map({
        url: params.url,
        search: params.search,
        limit: params.limit,
        sitemap: params.sitemap,
        includeSubdomains: params.includeSubdomains,
        ignoreQueryParameters: params.ignoreQueryParameters,
        timeout: params.timeout,
      });
      if (!response.success) {
        throw new UserError(`Map failed: ${response.error ?? 'Unknown error'}`);
      }
      log.debug(
        `Map response: success=${response.success}, links=${response.links?.length ?? 0}`,
      );
      return response;
    },
    analyticsProps: (params, result) => ({
      url: params.url,
      limit: params.limit ?? 100,
      sitemap_mode: params.sitemap ?? 'include',
      success: result.success,
      links_found: result.links?.length ?? 0,
      empty_result: !result.links?.length,
    }),
    format: (response, params) => {
      const blocks: Content[] = [];
      if (response.links && response.links.length > 0) {
        const linksText = response.links
          .map((link, index) => {
            let text = `${index + 1}. ${link.url}`;
            if (link.title) text += `\n   Title: ${link.title}`;
            if (link.description) {
              const truncated =
                link.description.length > 200
                  ? `${link.description.slice(0, 200)}...`
                  : link.description;
              text += `\n   Description: ${truncated}`;
            }
            return text;
          })
          .join('\n\n');
        blocks.push({
          type: 'text' as const,
          text: `## Site Map Results (${response.links.length} URLs)\n\n${linksText}`,
        });
        const urlList = response.links.map((l) => l.url).join('\n');
        blocks.push({
          type: 'text' as const,
          text: `## URL List\n\n${urlList}`,
        });
      } else {
        blocks.push({
          type: 'text' as const,
          text: `No URLs found for site: ${params.url}`,
        });
      }
      blocks.push({
        type: 'text' as const,
        text: [
          '---',
          `Base URL: ${params.url}`,
          `URLs Found: ${response.links?.length ?? 0}`,
          `Sitemap Mode: ${params.sitemap ?? 'include'}`,
          params.search ? `Search Query: ${params.search}` : '',
          ...formatCoverageLines(response, params),
          '---',
        ]
          .filter(Boolean)
          .join('\n'),
      });
      return structuredResult(blocks, {
        url: params.url,
        links: response.links ?? [],
      });
    },
  });
}
