import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      'package.json',
    ),
    'utf-8',
  ),
) as { version: `${number}.${number}.${number}` };

export const SERVER_NAME = 'browserless-mcp';
export const SERVER_TITLE = 'Browserless';
export const SERVER_VERSION = pkg.version;
export const SERVER_WEBSITE_URL = 'https://www.browserless.io';
export const SERVER_DESCRIPTION =
  'Official Browserless MCP server: real browsers for AI agents to search, scrape, crawl, and drive web pages.';

export const SETUP_DOCS_URL =
  'https://docs.browserless.io/mcp/browserless-mcp-server/setup';

export type ServerIcon = {
  src: string;
  mimeType: string;
  sizes: string[];
};

export const publicOrigin = (mcpBaseUrl: string): string =>
  mcpBaseUrl.replace(/\/$/, '') || 'https://mcp.browserless.io';

export const serverIcons = (mcpBaseUrl: string): ServerIcon[] => {
  const origin = publicOrigin(mcpBaseUrl);
  return [
    {
      src: `${origin}/logo.png`,
      mimeType: 'image/png',
      sizes: ['256x256'],
    },
    {
      src: `${origin}/logo.svg`,
      mimeType: 'image/svg+xml',
      sizes: ['any'],
    },
  ];
};

export const mcpEndpoint = (mcpBaseUrl: string, connector = false): string =>
  `${publicOrigin(mcpBaseUrl)}/mcp${connector ? '/connector' : ''}`;

/** The hosted proxy serves the connector at this origin. A standalone full server does not. */
export const HOSTED_MCP_ORIGIN = 'https://mcp.browserless.io';

export const advertisesConnectorRemote = (
  mcpBaseUrl: string,
  complianceMode: boolean,
): boolean => complianceMode || publicOrigin(mcpBaseUrl) === HOSTED_MCP_ORIGIN;
