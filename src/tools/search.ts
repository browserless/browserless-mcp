import { FastMCP, UserError } from 'fastmcp';
import type { Content } from 'fastmcp';
import { z } from 'zod';
import { defineTool } from '../lib/define-tool.js';
import { structuredResult } from '../lib/tool-output.js';
import { isCompliant, COMPLIANT_SEARCH_DESCRIPTION } from './compliance.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import {
  failureDetails,
  type FailureCategory,
} from '../lib/failure-details.js';
import type {
  McpConfig,
  SearchParams,
  SearchResponse,
} from '../@types/types.js';

// The backend reports search failures as HTTP 200 with a fixed `errorCode`.
const errorCodeCategories = {
  upstream_timeout: 'TIMEOUT',
  upstream_unavailable: 'SERVER_ERROR',
  no_results: 'NO_RESULTS',
} satisfies Record<NonNullable<SearchResponse['errorCode']>, FailureCategory>;

export const SearchSourceSchema = z.enum(['web', 'news', 'images']);

export const SearchCategorySchema = z.enum(['github', 'research', 'pdf']);

export const TimeBasedOptionsSchema = z.enum(['day', 'week', 'month', 'year']);

export const SearchScrapeOptionsSchema = z.object({
  formats: z
    .array(z.enum(['markdown', 'html', 'links', 'screenshot']))
    .optional()
    .describe('Output formats for scraped content'),
  onlyMainContent: z
    .boolean()
    .optional()
    .describe(
      "Extract only the main article using Readability. Strips headers, navigation, footers, sidebars and menus, and on listing pages also pagination, login links, and each item's tags and metadata. Set false to keep whole-page content.",
    ),
  includeTags: z
    .array(z.string())
    .optional()
    .describe('Only include content from these HTML tags'),
  excludeTags: z
    .array(z.string())
    .optional()
    .describe('Exclude content from these HTML tags'),
});

export const SearchParamsSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .describe('The search query string (non-empty)'),
  limit: z
    .number()
    .int()
    .positive()
    .max(100)
    .optional()
    .describe(
      "Maximum number of results to return. Omit to use the default: 10, or your plan's maximum when that is lower. A value above your plan's maximum is rejected.",
    ),
  lang: z
    .string()
    .optional()
    .default('en')
    .describe(
      'ISO 639-1 language code for search results (e.g. "en", "es", "fr"; default: "en")',
    ),
  country: z
    .string()
    .optional()
    .describe(
      'Two-letter ISO 3166-1 alpha-2 country code for geo-targeted results (e.g. "US", "GB")',
    ),
  location: z
    .string()
    .optional()
    .describe('Location string for geo-targeted results'),
  tbs: TimeBasedOptionsSchema.optional().describe(
    'Time-based filter: "day", "week", "month", "year"',
  ),
  sources: z
    .array(SearchSourceSchema)
    .optional()
    .default(['web'])
    .describe('Search sources: "web", "news", "images" (default: ["web"])'),
  categories: z
    .array(SearchCategorySchema)
    .optional()
    .describe('Filter by categories: "github", "research", "pdf"'),
  scrapeOptions: SearchScrapeOptionsSchema.optional().describe(
    'Options for scraping each search result',
  ),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Request timeout in milliseconds'),
});

// Fail-closed param allowlist (.pick, not .omit) — a new full-schema field stays
// off until allowed. Drops scrapeOptions (per-result bulk scrape); .strict() rejects extras.
const CompliantSearchParamsSchema = SearchParamsSchema.pick({
  query: true,
  limit: true,
  lang: true,
  country: true,
  location: true,
  tbs: true,
  sources: true,
  categories: true,
  timeout: true,
})
  .extend({
    limit: SearchParamsSchema.shape.limit.describe(
      "Maximum number of results to return. Omit to use the default: 10, or your account's maximum when that is lower. A value above your account's maximum is rejected.",
    ),
  })
  .strict();

export function registerSearchTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  const compliant = isCompliant(config);

  defineTool<SearchParams, SearchResponse>(server, config, analytics, {
    name: 'browserless_search',
    description: compliant
      ? COMPLIANT_SEARCH_DESCRIPTION
      : 'Search the web using Browserless and optionally scrape each result. ' +
        'Performs web searches via SearXNG and can return results from web, news, or images. ' +
        'Optionally scrape each result URL to get markdown, HTML, links, or screenshots. ' +
        'Useful for research, gathering information, and finding relevant web pages.',
    // Cast: Zod's generic is invariant, so the ternary needs it. The compliant .pick
    // schema is a structural subtype; FastMCP's runtime schema + compliance spec are the real guards.
    parameters: (compliant
      ? CompliantSearchParamsSchema
      : SearchParamsSchema) as z.ZodType<SearchParams>,
    outputSchema: z
      .object({
        success: z.boolean().describe('Whether the search succeeded.'),
        data: z.unknown().optional().describe('Search hits grouped by source.'),
      })
      .passthrough(),
    annotations: {
      title: 'Browserless Search',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: async ({ client, params, log, signal }) => {
      // Defense-in-depth (parity with the agent allowlist): the `.pick().strict()`
      // schema already rejects `scrapeOptions`, but guard run() too so a future
      // schema regression can't forward per-result scraping to the backend.
      if (compliant && params.scrapeOptions !== undefined) {
        throw new UserError('scrapeOptions is not available on this endpoint.');
      }
      const response = await client.search(
        {
          query: params.query,
          limit: params.limit,
          lang: params.lang,
          country: params.country,
          location: params.location,
          tbs: params.tbs,
          sources: params.sources,
          categories: params.categories,
          scrapeOptions: params.scrapeOptions,
          timeout: params.timeout,
        },
        signal,
      );
      log.debug(
        `Search response: success=${response.success}, totalResults=${response.totalResults}`,
      );
      return response;
    },
    analyticsProps: (params, result) => {
      const errorCode =
        typeof result.errorCode === 'string' &&
        Object.hasOwn(errorCodeCategories, result.errorCode)
          ? result.errorCode
          : undefined;
      const details = errorCode
        ? {
            ...failureDetails(undefined, {
              category: errorCodeCategories[errorCode],
              source: 'api',
            }),
            error_code: errorCode,
          }
        : failureDetails(
            typeof result.error === 'object' ? result.error : result,
          );
      return {
        query: params.query,
        limit: params.limit,
        sources: (params.sources ?? ['web']).join(','),
        success: result.success,
        total_results: result.totalResults,
        empty_result: result.totalResults === 0,
        ...(result.success
          ? {}
          : {
              ...details,
              ...(details.error_reason === 'unknown'
                ? { error_message: 'Unclassified search failure.' }
                : {}),
            }),
      };
    },
    format: (response, params) => {
      if (!response.success) {
        const recovery =
          response.errorCode === 'upstream_timeout'
            ? ' Recovery: simplify the query, reduce limit, omit scrapeOptions, or retry shortly.'
            : response.errorCode === 'upstream_unavailable'
              ? ' Recovery: search engines are temporarily unavailable; retry shortly or use browserless_smartscraper if you already have a target URL.'
              : response.errorCode === 'no_results'
                ? ' Recovery: broaden or simplify the query, or remove restrictive filters (tbs, categories, country).'
                : '';
        throw new UserError(
          `Search failed: ${response.error ?? 'Unknown error'}${recovery}`,
        );
      }
      const blocks: Content[] = [];
      if (response.data.web && response.data.web.length > 0) {
        const webResults = response.data.web
          .map((result, index) => {
            let text = `### ${index + 1}. ${result.title}\n`;
            text += `**URL:** ${result.url}\n`;
            if (result.description)
              text += `**Description:** ${result.description}\n`;
            if (result.markdown) {
              const truncated =
                result.markdown.length > 1000
                  ? `${result.markdown.slice(0, 1000)}...`
                  : result.markdown;
              text += `\n**Content:**\n${truncated}\n`;
            }
            return text;
          })
          .join('\n---\n');
        blocks.push({
          type: 'text' as const,
          text: `## Web Results (${response.data.web.length})\n\n${webResults}`,
        });
      }
      if (response.data.news && response.data.news.length > 0) {
        const newsResults = response.data.news
          .map((result, index) => {
            let text = `### ${index + 1}. ${result.title}\n`;
            text += `**URL:** ${result.url}\n`;
            if (result.date) text += `**Date:** ${result.date}\n`;
            if (result.description)
              text += `**Description:** ${result.description}\n`;
            return text;
          })
          .join('\n---\n');
        blocks.push({
          type: 'text' as const,
          text: `## News Results (${response.data.news.length})\n\n${newsResults}`,
        });
      }
      if (response.data.images && response.data.images.length > 0) {
        const imageResults = response.data.images
          .map((result, index) => {
            let text = `### ${index + 1}. ${result.title ?? 'Image'}\n`;
            if (result.imageUrl) text += `**Image URL:** ${result.imageUrl}\n`;
            if (result.url) text += `**Source:** ${result.url}\n`;
            if (result.imageWidth && result.imageHeight) {
              text += `**Size:** ${result.imageWidth}x${result.imageHeight}\n`;
            }
            return text;
          })
          .join('\n---\n');
        blocks.push({
          type: 'text' as const,
          text: `## Image Results (${response.data.images.length})\n\n${imageResults}`,
        });
      }
      if (blocks.length === 0) {
        blocks.push({
          type: 'text' as const,
          text: `No results found for query: "${params.query}"`,
        });
      }
      blocks.push({
        type: 'text' as const,
        text: [
          '---',
          `Query: ${params.query}`,
          `Total Results: ${response.totalResults}`,
          `Sources: ${(params.sources ?? ['web']).join(', ')}`,
          '---',
        ].join('\n'),
      });
      return structuredResult(blocks, {
        success: response.success,
        query: params.query,
        data: response.data,
        totalResults: response.totalResults,
      });
    },
  });
}
