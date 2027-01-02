import { FastMCP, UserError } from 'fastmcp';
import { z } from 'zod';

import { smartScrapeTimeout } from '../config.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import { assertHttpScheme, defineTool } from '../lib/define-tool.js';
import type {
  CrawlParams,
  McpConfig,
  SmartScraperParams,
} from '../@types/types.js';
import { CrawlParamsSchema } from './crawl.js';
import { SmartScraperParamsSchema } from './smartscraper.js';

// Published unit rules:
// https://docs.browserless.io/overview/unit-consumption
// https://docs.browserless.io/rest-apis/smart-scrape#unit-cost
// https://docs.browserless.io/rest-apis/batch-scrape#unit-cost ("billed like /crawl")
const SECONDS_PER_INCREMENT = 30;
const UNITS_PER_INCREMENT = 1;
const PLAIN_FETCH_UNITS_PER_INCREMENT = 0.5;
const UNITS_PER_CAPTCHA = 10;
const MAX_TYPICAL_EXTRACTION_UNITS = 6;

// Published residential rate. Neither tool exposes the datacenter network.
// TODO: product still needs to decide whether to apply a 1.15 multiplier here
// to match billing.
export const PROXY_UNITS_PER_MB = 6;

// Not published: our own upper guesses for when the caller gives no figure.
const DEFAULT_HIGH_SECONDS = 60;
const DEFAULT_HIGH_PROXY_MB_PER_PAGE = 2;

// API-side crawl defaults that CrawlParamsSchema doesn't carry.
const CRAWL_PAGE_TIMEOUT_MS = 150_000;
const CRAWL_RESULTS_PER_RESPONSE = 1000;

export const EstimateCostParamsSchema = z.object({
  tool: z
    .enum(['browserless_crawl', 'browserless_smartscraper'])
    .describe('The tool you plan to call.'),
  input: z
    .record(z.string(), z.unknown())
    .describe(
      'The exact input object you would pass to that tool. It is validated against, and filled with the defaults of, that tool.',
    ),
  assumptions: z
    .strictObject({
      durationSeconds: z
        .number()
        .positive()
        .optional()
        .describe(
          'Expected scrape time in seconds for ONE page. For browserless_crawl this is per page, not the whole crawl, because each page is billed separately.',
        ),
      proxyMb: z
        .number()
        .nonnegative()
        .optional()
        .describe(
          'Expected residential proxy traffic in MB for the whole call (all pages of a crawl). 0 means no proxy traffic.',
        ),
      captchaCount: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          'Expected successful CAPTCHA solves for the whole call. Defaults to 0.',
        ),
      runsPerMonth: z
        .number()
        .positive()
        .optional()
        .describe(
          'How many times a month the call runs. Adds a monthly total.',
        ),
    })
    .optional()
    .describe('What you already know about the call. Narrows the range.'),
});

export type EstimateCostParams = z.infer<typeof EstimateCostParamsSchema>;

const RangeSchema = z.object({ low: z.number(), high: z.number() });
const FactorSchema = RangeSchema.extend({
  detail: z.string().describe('How the range was worked out'),
});

export const EstimateCostOutputSchema = z.object({
  tool: EstimateCostParamsSchema.shape.tool,
  units: RangeSchema.describe('Estimated units for one call'),
  breakdown: z.object({
    time: FactorSchema,
    proxy: FactorSchema,
    captcha: FactorSchema,
    extraction: FactorSchema.describe('AI "json" and "summary" formats'),
  }),
  assumptions: z.array(z.string()),
  monthly: RangeSchema.extend({ runsPerMonth: z.number() })
    .optional()
    .describe('Present when runsPerMonth was given'),
});

export type CostEstimate = z.infer<typeof EstimateCostOutputSchema>;
type Range = z.infer<typeof RangeSchema>;
type Factor = z.infer<typeof FactorSchema>;
type Assumptions = NonNullable<EstimateCostParams['assumptions']>;

const round = (value: number) => Math.round(value * 100) / 100;
const span = ({ low, high }: Range) =>
  low === high ? `${round(low)}` : `${round(low)}-${round(high)}`;
const increments = (seconds: number) =>
  Math.max(1, Math.ceil(seconds / SECONDS_PER_INCREMENT));

function pageSeconds(
  { durationSeconds }: Assumptions,
  waitMs: number,
  timeoutMs: number,
): { seconds: Range; note: string } {
  if (durationSeconds !== undefined) {
    return {
      seconds: { low: durationSeconds, high: durationSeconds },
      note: `Scrape time per page: ${durationSeconds}s (provided).`,
    };
  }
  const timeout = timeoutMs / 1000;
  const wait = waitMs / 1000;
  const high = Math.min(wait + DEFAULT_HIGH_SECONDS, timeout);
  return {
    seconds: { low: Math.min(wait, timeout), high },
    note: `Scrape time per page: no duration given, so the range runs from the shortest possible scrape to ${high}s. A slow page can take longer.`,
  };
}

function proxyFactor(
  { proxyMb }: Assumptions,
  pages: number,
): { factor: Factor; note: string } {
  const mb =
    proxyMb !== undefined
      ? { low: proxyMb, high: proxyMb }
      : { low: 0, high: pages * DEFAULT_HIGH_PROXY_MB_PER_PAGE };
  return {
    factor: {
      low: mb.low * PROXY_UNITS_PER_MB,
      high: mb.high * PROXY_UNITS_PER_MB,
      detail: `${span(mb)} MB x ${PROXY_UNITS_PER_MB} units per MB (residential)`,
    },
    note:
      proxyMb !== undefined
        ? `Proxy traffic: ${proxyMb} MB for the whole call (provided).`
        : `Proxy traffic: unknown, so 0 to ${DEFAULT_HIGH_PROXY_MB_PER_PAGE} MB per page. This is a guess, not a published figure; pass proxyMb if you can.`,
  };
}

function captchaFactor({ captchaCount }: Assumptions): {
  factor: Factor;
  note: string;
} {
  const count = captchaCount ?? 0;
  const units = count * UNITS_PER_CAPTCHA;
  return {
    factor: {
      low: units,
      high: units,
      detail: `${count} successful solves x ${UNITS_PER_CAPTCHA} units`,
    },
    note:
      captchaCount !== undefined
        ? `CAPTCHA solves: ${count} for the whole call (provided).`
        : `CAPTCHA solves: none. Each successful solve would add ${UNITS_PER_CAPTCHA} units.`,
  };
}

type CallEstimate = Pick<CostEstimate, 'breakdown' | 'assumptions'>;

function estimateCrawl(
  params: CrawlParams,
  assumptions: Assumptions,
): CallEstimate {
  const { limit, maxRetries } = params;
  const { seconds, note: timeNote } = pageSeconds(
    assumptions,
    params.scrapeOptions?.waitFor ?? 0,
    params.scrapeOptions?.timeout ?? CRAWL_PAGE_TIMEOUT_MS,
  );
  const proxy = proxyFactor(assumptions, limit);
  const captcha = captchaFactor(assumptions);

  const perPage = {
    low: increments(seconds.low) * UNITS_PER_INCREMENT,
    high: increments(seconds.high) * UNITS_PER_INCREMENT,
  };
  const attempts = { low: limit, high: limit * (1 + maxRetries) };

  // Starting the crawl and each status poll are billed as short requests.
  // Mirrors the tool's loop: it polls at once, then after every interval, and
  // can poll once more after the elapsed time reaches maxWaitTime.
  const extraResponses = Math.ceil(limit / CRAWL_RESULTS_PER_RESPONSE) - 1;
  const polls = params.waitForCompletion
    ? {
        low: 1 + extraResponses,
        high:
          Math.floor(params.maxWaitTime / params.pollInterval) +
          2 +
          extraResponses,
      }
    : { low: 0, high: 0 };

  return {
    breakdown: {
      time: {
        low: attempts.low * perPage.low + 1 + polls.low,
        high: attempts.high * perPage.high + 1 + polls.high,
        detail: `${span(attempts)} page scrapes x ${span(perPage)} units, plus 1 start request and ${span(polls)} status requests at 1 unit each`,
      },
      proxy: proxy.factor,
      captcha: captcha.factor,
      extraction: {
        low: 0,
        high: 0,
        detail: 'browserless_crawl has no AI formats',
      },
    },
    assumptions: [
      `Pages: the crawl reaches its limit of ${limit}. A smaller site costs less; lower limit to cap the cost.`,
      `Retries: none at the low end; every page uses all ${maxRetries} at the high end.`,
      timeNote,
      proxy.note,
      captcha.note,
      params.waitForCompletion
        ? `Status requests: waits for completion, polling every ${params.pollInterval}ms for up to ${params.maxWaitTime}ms. A longer pollInterval costs less.`
        : 'Status requests: none, because waitForCompletion is false. Checking the crawl later costs about 1 unit per check.',
    ],
  };
}

function estimateSmartScraper(
  params: SmartScraperParams,
  assumptions: Assumptions,
  config: McpConfig,
): CallEstimate {
  const { formats, actions, waitFor, profile, location } = params;
  const waitMs = (actions ?? []).reduce(
    (total, action) => total + (action.milliseconds ?? 0),
    waitFor ?? 0,
  );
  const { seconds, note: timeNote } = pageSeconds(
    assumptions,
    waitMs,
    smartScrapeTimeout(config, params.timeout),
  );
  const proxy = proxyFactor(assumptions, 1);
  const captcha = captchaFactor(assumptions);

  const forcesBrowser =
    formats.includes('screenshot') ||
    formats.includes('pdf') ||
    !!actions?.length ||
    !!waitFor ||
    !!profile;
  const plainFetchPossible = !forcesBrowser && !location?.country;
  const rate = {
    low: plainFetchPossible
      ? PLAIN_FETCH_UNITS_PER_INCREMENT
      : UNITS_PER_INCREMENT,
    high: UNITS_PER_INCREMENT,
  };
  const blocks = {
    low: increments(seconds.low),
    high: increments(seconds.high),
  };
  const aiFormats = (['json', 'summary'] as const).filter((format) =>
    formats.includes(format),
  );
  const aiCount = aiFormats.length;

  return {
    breakdown: {
      time: {
        low: blocks.low * rate.low,
        high: blocks.high * rate.high,
        detail: `${span(blocks)} x ${SECONDS_PER_INCREMENT}s at ${span(rate)} units`,
      },
      proxy: proxy.factor,
      captcha: captcha.factor,
      extraction: {
        low: aiCount ? 1 : 0,
        high: aiCount * MAX_TYPICAL_EXTRACTION_UNITS,
        detail: aiCount
          ? `${aiFormats.join(' and ')}: priced on model tokens, typically 1-${MAX_TYPICAL_EXTRACTION_UNITS} units each`
          : 'No AI formats requested',
      },
    },
    assumptions: [
      forcesBrowser
        ? 'Strategy: this input forces a browser (1 unit per 30s).'
        : plainFetchPossible
          ? 'Strategy: a plain fetch at the low end (0.5 units per 30s), a proxied fetch or browser at the high end (1 unit per 30s).'
          : 'Strategy: location.country forces a proxied fetch or browser (1 unit per 30s), so some proxy traffic is certain.',
      timeNote,
      proxy.note,
      captcha.note,
      ...(aiCount
        ? ['AI extraction: a typical page. Long pages can cost more.']
        : []),
      ...(params.maxAge
        ? [
            'Cache: no cached result. A cache hit costs 1 unit in total instead.',
          ]
        : []),
    ],
  };
}

function parseInput<T extends { url: string }>(
  tool: string,
  schema: z.ZodType<T>,
  input: unknown,
): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new UserError(
      `"input" is not valid for ${tool}:\n${z.prettifyError(parsed.error)}`,
    );
  }
  assertHttpScheme(parsed.data.url);
  return parsed.data;
}

/** Pure arithmetic over the published unit rules: no network calls. */
export function estimateCost(
  { tool, input, assumptions = {} }: EstimateCostParams,
  config: McpConfig,
): CostEstimate {
  const { breakdown, assumptions: notes } =
    tool === 'browserless_crawl'
      ? estimateCrawl(parseInput(tool, CrawlParamsSchema, input), assumptions)
      : estimateSmartScraper(
          parseInput(tool, SmartScraperParamsSchema, input),
          assumptions,
          config,
        );

  const factors = Object.values(breakdown);
  const low = factors.reduce((sum, factor) => sum + factor.low, 0);
  const high = factors.reduce((sum, factor) => sum + factor.high, 0);
  const { runsPerMonth } = assumptions;
  const rounded = (factor: Factor): Factor => ({
    ...factor,
    low: round(factor.low),
    high: round(factor.high),
  });

  return {
    tool,
    units: { low: round(low), high: round(high) },
    breakdown: {
      time: rounded(breakdown.time),
      proxy: rounded(breakdown.proxy),
      captcha: rounded(breakdown.captcha),
      extraction: rounded(breakdown.extraction),
    },
    assumptions: notes,
    ...(runsPerMonth !== undefined
      ? {
          monthly: {
            runsPerMonth,
            low: round(low * runsPerMonth),
            high: round(high * runsPerMonth),
          },
        }
      : {}),
  };
}

const formatEstimate = (estimate: CostEstimate): string => {
  const { time, proxy, captcha, extraction } = estimate.breakdown;
  return [
    `Estimated cost of this ${estimate.tool} call: ${span(estimate.units)} units`,
    ...(estimate.monthly
      ? [
          `Monthly, at ${estimate.monthly.runsPerMonth} runs: ${span(estimate.monthly)} units`,
        ]
      : []),
    '',
    '## Breakdown',
    `- Time: ${span(time)} (${time.detail})`,
    `- Proxy: ${span(proxy)} (${proxy.detail})`,
    `- CAPTCHA: ${span(captcha)} (${captcha.detail})`,
    `- AI extraction: ${span(extraction)} (${extraction.detail})`,
    '',
    '## Assumptions',
    ...estimate.assumptions.map((note) => `- ${note}`),
    '',
    'This is an estimate, not a quote or a spending cap. Nothing was run or charged.',
  ].join('\n');
};

export function registerEstimateCostTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  defineTool<EstimateCostParams, CostEstimate>(server, config, analytics, {
    name: 'browserless_estimate_cost',
    description:
      'Estimate how many Browserless units a planned browserless_crawl or browserless_smartscraper call will use, before running it. ' +
      'Free and read-only: it does the arithmetic locally, opens no browser and never visits the URL. ' +
      "Pass the target tool's name and the exact input you would give it; that tool's defaults are applied (a crawl without a limit counts as 100 pages). " +
      'Returns a low-high unit range, a breakdown by time, proxy, CAPTCHA and AI extraction, the assumptions used, and a monthly total when runsPerMonth is set. ' +
      'Use it before a large crawl or a recurring job, or when the user asks what a call will cost. Add assumptions you know, such as seconds per page or proxy MB, to narrow the range. ' +
      'It is an estimate, not a cap. For units already used, use browserless_usage; for the remaining balance, use browserless_account.',
    parameters: EstimateCostParamsSchema,
    outputSchema: EstimateCostOutputSchema,
    annotations: {
      title: 'Browserless Cost Estimate',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    run: async ({ params }) => estimateCost(params, config),
    analyticsProps: (params, { units, monthly }) => ({
      target_tool: params.tool,
      units_low: units.low,
      units_high: units.high,
      runs_per_month: monthly?.runsPerMonth,
    }),
    format: (estimate) => ({
      content: [{ type: 'text', text: formatEstimate(estimate) }],
      structuredContent: estimate,
    }),
  });
}
