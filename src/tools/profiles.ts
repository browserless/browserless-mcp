import { FastMCP } from 'fastmcp';
import { z } from 'zod';
import { defineTool } from '../lib/define-tool.js';
import { AnalyticsHelper } from '../lib/analytics.js';
import type {
  ListProfilesRequest,
  McpConfig,
  ProfileSummary,
} from '../@types/types.js';

export const ListProfilesParamsSchema = z.object({
  limit: z
    .number()
    .int()
    .positive()
    .max(1000)
    .optional()
    .describe('Maximum number of profiles to return (default: 100, max: 1000)'),
  offset: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe('Number of profiles to skip for pagination (default: 0)'),
  site: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .optional()
    .describe(
      'Only profiles that hold a sign-in for this site. Pass the main domain, e.g. "example.com".',
    ),
});

const matchesSite = (domain: string, site: string): boolean =>
  domain === site || domain.endsWith(`.${site}`) || site.endsWith(`.${domain}`);

const savedAt = ({ stateUpdatedAt, updatedAt }: ProfileSummary): string =>
  stateUpdatedAt ?? updatedAt ?? '';

const outcomes = {
  authenticated: 'signed in',
  login_required: 'signed out',
  challenge: 'blocked by a check',
};

export function registerProfilesTool(
  server: FastMCP,
  config: McpConfig,
  analytics?: AnalyticsHelper,
): void {
  defineTool<
    ListProfilesRequest,
    {
      profiles: ProfileSummary[];
      unrecorded: ProfileSummary[];
      hasMatches: boolean;
      host?: string;
    }
  >(server, config, analytics, {
    name: 'browserless_profiles',
    description:
      'List the authentication profiles saved for the current token. ' +
      'A profile is a saved logged-in browser state (cookies + storage) that ' +
      'can be replayed by passing its name as `profile` to other tools. ' +
      'Call this before a task that needs the browser to start signed in, to ' +
      'filter by `site` and pick a profile by name. Returns recorded sites, their ' +
      'last reported sign-in results, the saved date, and cookie/origin counts.',
    parameters: ListProfilesParamsSchema,
    annotations: {
      title: 'Browserless Profiles',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: async ({ client, params, log }) => {
      const { site, limit = 100, offset = 0 } = params;
      const all = await client.listProfiles(site ? { limit: 1000 } : params);
      let host: string | undefined;
      if (site) {
        try {
          host =
            new URL(
              site.includes('://') ? site : `https://${site}`,
            ).hostname.replace(/\.$/, '') || undefined;
        } catch {
          // Unparseable site text has no matches.
        }
      }
      const matches = host
        ? all
            .filter((p) =>
              p.domainAuth?.some(({ domain }) => matchesSite(domain, host)),
            )
            .sort((a, b) => savedAt(b).localeCompare(savedAt(a)))
        : site
          ? []
          : all;
      const profiles = site ? matches.slice(offset, offset + limit) : matches;
      log.debug(`Listed ${profiles.length} profile(s)`);
      return {
        profiles,
        hasMatches: matches.length > 0,
        host,
        unrecorded: site ? all.filter((p) => !p.domainAuth?.length) : [],
      };
    },
    analyticsProps: (params, { profiles }) => ({
      profiles_found: profiles.length,
      empty_result: profiles.length === 0,
      site_filter: Boolean(params.site),
    }),
    format: ({ profiles, hasMatches, host, unrecorded }, { site }) => {
      if (!site && profiles.length === 0) {
        return [
          {
            type: 'text' as const,
            text: "No saved profiles for this token. Create one by running an authenticated session with `createProfile` (see the auth-profile skill), or, when you are running on the user's own machine, import their local Chrome/Brave/Edge sign-ins with the Browserless CLI (load the `profile-import` skill).",
          },
        ];
      }
      const list = profiles
        .map((p) => {
          const domains = p.domainAuth ?? [];
          const rank = ({ domain, lastSignIn }: (typeof domains)[number]) =>
            (host && matchesSite(domain, host) ? 0 : 2) + Number(!lastSignIn);
          const sites = domains
            .filter(
              ({ domain, lastSignIn }) =>
                !domains.some(
                  (parent) =>
                    domain.endsWith(`.${parent.domain}`) &&
                    (!lastSignIn ||
                      (parent.lastSignIn?.outcome === lastSignIn.outcome &&
                        parent.lastSignIn.observedAt ===
                          lastSignIn.observedAt)),
                ),
            )
            .sort((a, b) => rank(a) - rank(b));
          const shown = sites
            .slice(0, 5)
            .map(({ domain, lastSignIn }) =>
              lastSignIn
                ? `${domain} (last seen ${outcomes[lastSignIn.outcome]} ${lastSignIn.observedAt.slice(0, 10)})`
                : domain,
            );
          if (sites.length > 5) shown.push(`+${sites.length - 5} more sites`);
          return `- ${p.name} — ${shown.join(', ') || 'sites not recorded'} — saved ${savedAt(p).slice(0, 10) || 'date not recorded'}, last used: ${p.lastUsedAt?.slice(0, 10) ?? 'never used'} (${p.cookieCount} cookies, ${p.originCount} origins)`;
        })
        .join('\n');
      const maybe = unrecorded.slice(0, 20).map(({ name }) => name);
      if (unrecorded.length > 20) maybe.push(`+${unrecorded.length - 20} more`);
      return [
        {
          type: 'text' as const,
          text: [
            list
              ? `## Saved Profiles (${profiles.length})\n\n${list}`
              : hasMatches
                ? 'No more matching profiles for the requested site.'
                : 'No saved profile lists the requested site. A site that keeps its login only in page storage is never listed. Call again without `site` before creating a new profile.',
            maybe.length
              ? `Profiles without recorded sites may also hold it: ${maybe.join(', ')}.`
              : '',
            list
              ? "Pass a profile's name as `profile` to reuse its logged-in state. If several fit, match the account in the name first, then prefer one last seen signed in, then the newest saved. Dates are hints: a site last seen signed out can work again, and a site without a date was never checked."
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ];
    },
  });
}
