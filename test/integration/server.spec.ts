import { expect } from 'chai';
import sinon from 'sinon';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { getConfig } from '../../src/config.js';
import {
  consumeDownload,
  downloadOwner,
  storeDownload,
} from '../../src/lib/download-store.js';
import {
  describeReadyDownload,
  normalizeUploadCommand,
} from '../../src/tools/agent.js';
import { FastMCP, OAuthProvider } from 'fastmcp';
import { z } from 'zod';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { defineTool } from '../../src/lib/define-tool.js';
import { resolveBrowserlessRequestAuth } from '../../src/lib/http-auth.js';
import { isApiKeyCheck, stubApiKeyCheck } from '../helpers/api-key-check.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { registerSmartScraperTool } from '../../src/tools/smartscraper.js';
import { registerApiDocsResource } from '../../src/resources/api-docs.js';
import { registerStatusResource } from '../../src/resources/status.js';
import { registerDownloadRoute } from '../../src/resources/download-route.js';
import { registerUploadRoute } from '../../src/resources/upload-route.js';
import { registerScrapeUrlPrompt } from '../../src/prompts/scrape-url.js';
import { registerExtractContentPrompt } from '../../src/prompts/extract-content.js';
import type { BrowserlessSession, McpConfig } from '../../src/@types/types.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
  transport: 'httpStream',
  port: 0, // let OS pick a port
  requestTimeout: 30000,
  maxRetries: 0,
  cacheTtlMs: 0,
  analyticsEnabled: false,
  complianceMode: false,
  sqsRegion: 'us-east-1',
  oauthEnabled: false,
  oauthRegisterRateLimitPerHour: 300,
  supabaseUrl: '',
  supabaseOAuthClientId: '',
  supabaseOAuthClientSecret: '',
  supabaseServiceRoleKey: '',
  mcpBaseUrl: '',
  oauthAllowedRedirectUriPatterns: [],
};

describe('MCP Server Integration', () => {
  let server: FastMCP;

  it('runs the download recipe with a local owner token and fails safely otherwise', async () => {
    stubApiKeyCheck();
    const port = await freePort();
    const dir = await mkdtemp(join(tmpdir(), 'mcp-curl-'));
    const owner = downloadOwner('owner-token');
    const record = await storeDownload(
      'download.txt',
      'text/plain',
      Buffer.from('download bytes'),
      owner,
    );
    server = new FastMCP({ name: 'test', version: '1.0.0' });
    registerDownloadRoute(server, mockConfig);
    try {
      await server.start({
        transportType: 'httpStream',
        httpStream: { port, host: '127.0.0.1' },
      });
      const recipe = await describeReadyDownload(record, {
        transport: 'httpStream',
        mcpBaseUrl: `http://127.0.0.1:${port}`,
      });
      const command = recipe.split('save it:  ')[1].split('   (single use)')[0];
      const run = (token: string | undefined) =>
        promisify(execFile)('sh', ['-c', command], {
          cwd: dir,
          env: { ...process.env, BROWSERLESS_TOKEN: token },
        });

      for (const token of [undefined, '', 'other-owner']) {
        await run(token).then(
          () => expect.fail('expected the download command to fail'),
          (error) => {
            expect(error.code).to.be.a('number').and.not.equal(0);
            expect(error.stderr).to.include(
              token ? '404' : 'BROWSERLESS_TOKEN',
            );
          },
        );
        expect(await readdir(dir)).to.deep.equal([]);
      }
      await run('owner-token');
      expect(await readFile(join(dir, record.filename), 'utf8')).to.equal(
        'download bytes',
      );
      await run('owner-token').then(
        () => expect.fail('expected the single-use URL to fail on repeat'),
        (error) => expect(error.code).to.equal(22),
      );
    } finally {
      await server.stop();
      consumeDownload(record.id, owner);
      await rm(record.path, { force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('lists agent guidance for each authenticated target on the first request', async () => {
    let failOssDiscovery = false;
    const upgrades: URL[] = [];
    const toolRequests: string[] = [];
    const upstream = createHttpServer((req, res) => {
      const url = new URL(req.url!, 'http://fixture');
      if (url.pathname.endsWith('/active')) {
        res.writeHead(204).end();
        return;
      }
      if (!url.pathname.endsWith('/chromium/agent/capabilities'))
        toolRequests.push(url.pathname);
      if (url.pathname.endsWith('/pdf')) {
        let body = '';
        req.setEncoding('utf8').on('data', (chunk: string) => (body += chunk));
        req.on('end', () => {
          const params = JSON.parse(body);
          const basic = url.pathname.startsWith('/oss/');
          if (
            (basic && !Object.hasOwn(params, 'blockConsentModals')) ||
            (!basic && params.blockConsentModals === true)
          ) {
            res.setHeader('content-type', 'application/pdf');
            res.end('%PDF-1.4 fixture');
          } else res.writeHead(400).end('Unexpected PDF options');
        });
        return;
      }
      if (
        !url.pathname.endsWith('/chromium/agent/capabilities') ||
        url.searchParams.get('token') !== 'a'.repeat(24) ||
        url.pathname.startsWith('/legacy/') ||
        (failOssDiscovery && url.pathname.startsWith('/oss/'))
      ) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          version: 1,
          route: '/chromium/agent',
          capabilities: url.pathname.startsWith('/enterprise/')
            ? { 'full-agent-guidance': { available: true } }
            : url.pathname.startsWith('/enterprise-v1/')
              ? {
                  vision: { available: true },
                  'os-spoofing': { available: true },
                  'datacenter-proxy': { available: true },
                  'secret-capture': { available: true },
                }
              : url.pathname.startsWith('/paid/')
                ? { vision: { available: true } }
                : {
                    snapshot: { available: true },
                    uploads: { available: true },
                    'enterprise-session-options': { available: false },
                    'rest-live-viewer': { available: false },
                  },
        }),
      );
    }).listen(0, '127.0.0.1');
    upstream.on('upgrade', (req, socket) => {
      upgrades.push(new URL(req.url!, 'http://fixture'));
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    await once(upstream, 'listening');
    const api = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['build/src/index.js'], {
      env: {
        ...process.env,
        TRANSPORT: 'httpStream',
        PORT: String(port),
        BROWSERLESS_API_URL: api,
        BROWSERLESS_API_SERVER: `${api}/account-api`,
        MCP_COMPLIANCE_MODE: 'false',
        OAUTH_ENABLED: 'false',
        REDIS_URL: '',
        ANALYTICS_ENABLED: 'false',
        OTEL_ENABLED: 'false',
      },
      stdio: 'ignore',
    });
    const exited = once(child, 'exit');
    const targets = ['oss', 'paid', 'legacy', 'enterprise', 'enterprise-v1'];
    const clients = targets.map(
      (name) => new Client({ name, version: '0.0.0' }),
    );
    const stdio = new Client({ name: 'oss-stdio', version: '0.0.0' });
    try {
      let ready = false;
      for (let i = 0; i < 100 && child.exitCode === null; i++) {
        ready = await fetch(`${base}/health`).then(
          (r) => r.ok,
          () => false,
        );
        if (ready) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(ready, 'MCP server starts').to.equal(true);
      const callOss = (params = {}) =>
        clients[0].callTool({
          name: 'browserless_agent',
          arguments: { commands: [{ method: 'snapshot' }], ...params },
        });
      const [oss, paid, legacy, enterprise, enterpriseV1] = await Promise.all(
        clients.map(async (client, i) => {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
              requestInit: {
                headers: {
                  Authorization: `Bearer ${'a'.repeat(24)}`,
                  'x-browserless-api-url': `${api}/${targets[i]}`,
                },
              },
            }),
          );
          if (i === 0) {
            expect(await callOss({ profile: 'unsupported' })).to.have.property(
              'isError',
              true,
            );
            expect(upgrades).to.have.length(0);
          }
          return (await client.listTools()).tools.find(
            ({ name }) => name === 'browserless_agent',
          )!;
        }),
      );
      expect(oss.description)
        .to.include('uploadFile')
        .and.include('selector')
        .and.include('files: [{ handle }]')
        .and.include('authenticated POST /upload')
        .and.include('getDownloads')
        .and.include('Frame snapshots and deep selectors are unavailable.')
        .and.include('Untrusted content')
        .and.include('Use screenshot to capture the current page')
        .and.include('Use viewport to resize before taking a screenshot')
        .and.not.include('deep-ref');
      expect(paid.description)
        .to.include('screenshot')
        .and.not.include('uploadFile');
      expect(legacy.description).to.equal(enterprise.description);
      expect(oss.inputSchema.properties).not.to.have.any.keys(
        'proxy',
        'record',
        'createProfile',
        'integrationId',
        'requiredCapabilities',
      );
      const ossFields = oss.inputSchema.properties as {
        method: { enum: string[] };
        commands: { items: { properties: { method: { enum: string[] } } } };
      };
      for (const methods of [
        ossFields.method.enum,
        ossFields.commands.items.properties.method.enum,
      ]) {
        expect(methods).to.include.members([
          'snapshot',
          'screenshot',
          'checkbox',
          'url',
          'title',
          'markdown',
          'viewport',
        ]);
        expect(methods).not.to.include('liveURL').and.not.to.include('solve');
      }
      const reference = oss.description!.split('## Command parameters\n')[1];
      expect(reference).to.be.a('string');
      expect(
        [...reference.matchAll(/^- (\w+) \{/gm)].map((match) => match[1]),
      ).to.have.members(ossFields.method.enum);
      expect(reference)
        .to.include('- evaluate { content }')
        .and.include('- waitForTimeout { time }')
        .and.include('- viewport { width, height,')
        .and.include('- createTab { url?, activate?, waitUntil? }')
        .and.include('activate: false');
      expect(enterprise.description).not.to.include('## Command parameters');
      expect(legacy.inputSchema).to.deep.equal(paid.inputSchema);
      expect(enterprise.description)
        .to.include('## Site recipes')
        .and.include('handoff_status');
      expect(enterprise.inputSchema).to.deep.equal(paid.inputSchema);
      const toolNames = async (client: Client) =>
        (await client.listTools()).tools.map(({ name }) => name).sort();
      const basicTools = [
        'browserless_agent',
        'browserless_function',
        'browserless_pdf',
        'browserless_performance',
        'browserless_performance_result',
        'browserless_show',
        'browserless_skill',
        'browserless_view_data',
      ];
      const fullTools = [
        ...basicTools,
        'browserless_account',
        'browserless_agent_runs',
        'browserless_crawl',
        'browserless_create_live_url',
        'browserless_export',
        'browserless_feedback',
        'browserless_handoff_state',
        'browserless_link_checkout',
        'browserless_link_connect',
        'browserless_live_url',
        'browserless_logs',
        'browserless_map',
        'browserless_profiles',
        'browserless_screenshot',
        'browserless_search',
        'browserless_sessions',
        'browserless_smartscraper',
        'browserless_stage_file',
        'browserless_usage',
      ].sort();
      expect(await toolNames(clients[0])).to.deep.equal(basicTools);
      for (const client of clients.slice(1))
        expect(await toolNames(client)).to.deep.equal(fullTools);
      const showDescription = async (client: Client) =>
        (await client.listTools()).tools.find(
          ({ name }) => name === 'browserless_show',
        )?.description;
      expect(await showDescription(clients[0]))
        .to.include('screenshots')
        .and.not.match(/replay|handoff|account|hosted/);
      expect(await showDescription(clients[3])).to.include('human handoff');
      const priorRequests = toolRequests.length;
      for (const [name, args] of [
        ['browserless_account', {}],
        ['browserless_search', { query: 'fixture' }],
      ] as const) {
        const result = await clients[0].callTool({ name, arguments: args });
        expect(result.isError).to.equal(true);
        expect(JSON.stringify(result.content)).to.include(
          'not available on this endpoint',
        );
      }
      expect(toolRequests).to.have.length(priorRequests);
      for (const client of [clients[0], clients[3]]) {
        const pdf = await client.callTool({
          name: 'browserless_pdf',
          arguments: { url: 'https://example.com' },
        });
        expect(pdf.isError, JSON.stringify(pdf.content)).not.to.equal(true);
      }
      await stdio.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ['build/src/index.js'],
          env: {
            TRANSPORT: 'stdio',
            BROWSERLESS_API_URL: `${api}/oss`,
            BROWSERLESS_TOKEN: 'a'.repeat(24),
            ANALYTICS_ENABLED: 'false',
          },
          stderr: 'pipe',
        }),
      );
      const stdioTools = (await stdio.listTools()).tools;
      const stdioAgent = stdioTools.find(
        ({ name }) => name === 'browserless_agent',
      );
      expect(stdioAgent?.inputSchema).to.deep.equal(oss.inputSchema);
      expect(stdioAgent?.description).to.include('files: [{ path }]');
      expect(stdioTools.map(({ name }) => name).sort()).to.deep.equal(
        basicTools,
      );
      const staleViewer = await clients[0].callTool({
        name: 'browserless_create_live_url',
        arguments: { browserId: 'fixture' },
      });
      expect(staleViewer.isError).to.equal(true);
      expect(JSON.stringify(staleViewer.content)).to.include(
        'not available on this endpoint',
      );
      expect(enterpriseV1.description).to.equal(enterprise.description);
      const skillDescription = async (client: Client) =>
        (await client.listTools()).tools.find(
          ({ name }) => name === 'browserless_skill',
        )?.description;
      expect(await skillDescription(clients[0])).not.to.match(
        /shadow-dom|captchas|vision-fallback/,
      );
      expect(await skillDescription(clients[2])).to.equal(
        await skillDescription(clients[3]),
      );
      expect(await skillDescription(clients[3])).to.include('**shadow-dom**');
      expect(clients[0].getInstructions()).to.include(
        'If the browserless_skill schema accepts `site`',
      );
      for (const args of [
        { site: 'amazon.com' },
        { id: 'tabs', site: 'amazon.com' },
      ]) {
        const result = await clients[0].callTool({
          name: 'browserless_skill',
          arguments: args,
        });
        expect(result.isError).to.equal(true);
        expect(JSON.stringify(result.content)).to.include(
          'Site recipes are not available on this endpoint.',
        );
      }
      const wrongTypes = { proxy: 'residential', record: 'true' };
      const basicRejection = await callOss(wrongTypes);
      expect(JSON.stringify(basicRejection.content)).to.include(
        'does not support: proxy, record.',
      );
      const fullRejection = await clients[3].callTool({
        name: 'browserless_agent',
        arguments: { commands: [{ method: 'snapshot' }], ...wrongTypes },
      });
      expect(JSON.stringify(fullRejection.content)).to.include(
        'parameter validation failed',
      );
      expect(
        await clients[0].callTool({
          name: 'browserless_skill',
          arguments: { id: 'shadow-dom' },
        }),
      ).to.have.property('isError', true);

      failOssDiscovery = true;
      await clients[0].listTools();
      const unsupported = await callOss({
        proxy: { proxy: 'datacenter' },
        profile: 'unsupported',
      });
      expect(JSON.stringify(unsupported.content)).to.include(
        'does not support: proxy, profile.',
      );
      expect(upgrades).to.have.length(0);
      await callOss();
      expect(upgrades).to.have.length(1);
      expect(upgrades[0].searchParams.has('emulationOs')).to.equal(false);
      expect(upgrades[0].searchParams.has('humanlike')).to.equal(false);
    } finally {
      await Promise.all(
        [...clients, stdio].map((client) => client.close().catch(() => {})),
      );
      child.kill('SIGTERM');
      await exited;
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('reports the effective OAuth redirect allowlist once without logging operator values', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const valid = 'https://operator.example/callback/synthetic-private-path';
    const invalid = 'synthetic-private-invalid-value';
    const child = spawn(process.execPath, ['build/src/index.js'], {
      env: {
        ...process.env,
        TRANSPORT: 'httpStream',
        PORT: String(port),
        OAUTH_ENABLED: 'true',
        MCP_BASE_URL: base,
        SUPABASE_URL: 'http://127.0.0.1:9',
        SUPABASE_OAUTH_CLIENT_ID: 'test-client',
        SUPABASE_OAUTH_CLIENT_SECRET: 'test-client-secret',
        SUPABASE_SERVICE_ROLE_KEY: '',
        OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS: `${invalid}, , ${valid}`,
        REDIS_URL: '',
        AMPLITUDE_API_KEY: '',
        ANALYTICS_ENABLED: 'false',
        OTEL_ENABLED: 'false',
      },
    });
    const closed = once(child, 'close');
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk.toString()));
    child.stderr.on('data', (chunk) => (output += chunk.toString()));
    try {
      let ready = false;
      for (let i = 0; i < 100 && child.exitCode === null; i++) {
        ready = await fetch(`${base}/health`).then(
          (r) => r.ok,
          () => false,
        );
        if (ready) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(ready, 'OAuth server starts').to.equal(true);
    } finally {
      child.kill('SIGTERM');
      await closed;
    }
    const summaries = output
      .split('\n')
      .filter((line) => line.includes('OAuth redirect allowlist:'));
    expect(summaries).to.have.lengthOf(1);
    expect(summaries[0]).to.include('http://localhost:*');
    expect(summaries[0]).to.include('<additional entry #2>');
    expect(summaries[0]).not.to.include('<additional entry #1>');
    expect(output).to.include('ignoring invalid entries: 1');
    expect(output).not.to.include('operator.example');
    expect(output).not.to.include('synthetic-private');
  });

  for (const compliant of [true, false]) {
    it(`advertises the ${compliant ? 'connector' : 'full'} HTTP surface at startup`, async () => {
      const port = await freePort();
      const base = `http://127.0.0.1:${port}`;
      const key = 'a'.repeat(24);
      const upstream = createHttpServer((req, res) => {
        res
          .writeHead(
            req.url === '/active' &&
              req.headers.authorization === `Bearer ${key}`
              ? 204
              : 503,
          )
          .end();
      }).listen(0, '127.0.0.1');
      await once(upstream, 'listening');
      const upstreamPort = (upstream.address() as { port: number }).port;
      const child = spawn(process.execPath, ['build/src/index.js'], {
        env: {
          ...process.env,
          TRANSPORT: 'httpStream',
          PORT: String(port),
          MCP_COMPLIANCE_MODE: String(compliant),
          MCP_OWNER_ID: compliant ? '498123456' : '',
          MCP_IMAGE_DIGEST: `sha256:${'a'.repeat(64)}`,
          BROWSERLESS_API_URL: `http://127.0.0.1:${upstreamPort}`,
          OAUTH_ENABLED: 'false',
          REDIS_URL: '',
          AMPLITUDE_API_KEY: '',
          ANALYTICS_ENABLED: 'false',
          OTEL_ENABLED: 'false',
          BROWSERLESS_TOKEN: '',
        },
        stdio: 'ignore',
      });
      const exited = once(child, 'exit');
      const client = new Client({ name: 'surface-test', version: '0.0.0' });
      try {
        let ready = false;
        for (let i = 0; i < 100; i++) {
          try {
            ready = (await fetch(`${base}/health`)).ok;
          } catch {
            /* starting */
          }
          if (ready || child.exitCode !== null) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(ready, 'surface server starts').to.equal(true);
        const deployment = await fetch(`${base}/mcp/deployment-health`);
        expect(deployment.status).to.equal(200);
        expect(deployment.headers.get('cache-control')).to.equal('no-store');
        expect(await deployment.json()).to.deep.equal({
          digest: `sha256:${'a'.repeat(64)}`,
          surface: compliant ? 'connector' : 'full',
        });
        let initProof: string | null | undefined;
        const transport = new StreamableHTTPClientTransport(
          new URL(`${base}/mcp`),
          {
            fetch: async (url, init) => {
              const response = await fetch(url, init);
              if (response.headers.has('mcp-session-id')) {
                initProof = response.headers.get('x-mcp-pin-identity');
              }
              return response;
            },
            requestInit: {
              headers: {
                Authorization: `Bearer ${key}`,
                'X-Mcp-Pin-Requested': '1',
              },
            },
          },
        );
        await client.connect(transport);
        expect(transport.sessionId).to.match(
          compliant ? /^d498123456\.[0-9a-f-]{36}$/ : /^[0-9a-f-]{36}$/,
        );
        expect(initProof).to.equal(
          compliant ? createHash('sha256').update(key).digest('hex') : null,
        );
        if (compliant) {
          for (const headers of [
            { Authorization: `Bearer ${key}` },
            {
              Authorization: `Bearer ${'b'.repeat(24)}`,
              'X-Mcp-Pin-Requested': '1',
            },
          ]) {
            const response = await fetch(`${base}/mcp`, {
              method: 'POST',
              headers: {
                ...headers,
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                  protocolVersion: '2025-03-26',
                  capabilities: {},
                  clientInfo: { name: 'surface-test', version: '0.0.0' },
                },
              }),
            });
            expect(response.status).to.equal(200);
            expect(response.headers.get('mcp-session-id')).to.match(
              /^d498123456\./,
            );
            expect(response.headers.get('x-mcp-pin-identity')).to.equal(null);
            await response.body?.cancel();
          }
        }
        const caps = client.getServerCapabilities();
        if (compliant) {
          expect(caps?.tools).to.deep.equal({});
          expect(caps).to.have.property('resources');
          expect(caps).not.to.have.property('prompts');
        } else {
          expect(caps?.tools).to.deep.include({ listChanged: true });
        }
        const names = (await client.listTools()).tools
          .map((tool) => tool.name)
          .sort();
        const connectorNames = [
          'browserless_export',
          'browserless_map',
          'browserless_pdf',
          'browserless_performance',
          'browserless_performance_result',
          'browserless_read_page',
          'browserless_screenshot',
          'browserless_search',
        ];
        if (compliant) {
          expect(names).to.deep.equal(connectorNames);
        } else {
          expect(names).to.have.length(27);
          expect(names).not.to.include('browserless_read_page');
          expect(names).to.include.members([
            ...connectorNames.filter(
              (name) => name !== 'browserless_read_page',
            ),
            'browserless_agent_runs',
            'browserless_create_live_url',
            'browserless_stage_file',
            'browserless_show',
            'browserless_view_data',
          ]);
        }
      } finally {
        await client.close().catch(() => {});
        child.kill('SIGTERM');
        await exited;
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    });
  }

  for (const oauth of [false, true]) {
    it(`binds built-server session requests with OAuth=${oauth}`, async () => {
      const port = await freePort();
      const base = `http://127.0.0.1:${port}`;
      const keys = ['a'.repeat(24), 'b'.repeat(24)];
      const child = spawn(process.execPath, ['build/src/index.js'], {
        env: {
          ...process.env,
          TRANSPORT: 'httpStream',
          PORT: String(port),
          BROWSERLESS_API_URL: 'http://127.0.0.1:9',
          OAUTH_ENABLED: String(oauth),
          MCP_BASE_URL: base,
          SUPABASE_URL: 'http://127.0.0.1:9',
          SUPABASE_OAUTH_CLIENT_ID: 'test',
          SUPABASE_OAUTH_CLIENT_SECRET: 'test',
          REDIS_URL: '',
          AMPLITUDE_API_KEY: '',
          ANALYTICS_ENABLED: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      const exited = once(child, 'exit');
      let sid = '';
      const request = (method: string, key?: string, rpc = 'tools/list') =>
        fetch(`${base}/mcp`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2025-11-25',
            ...(sid ? { 'mcp-session-id': sid } : {}),
            ...(key ? { Authorization: `Bearer ${key}` } : {}),
          },
          ...(method === 'POST'
            ? {
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: rpc,
                  params:
                    rpc === 'initialize'
                      ? {
                          protocolVersion: '2025-11-25',
                          capabilities: {},
                          clientInfo: { name: 'binding', version: '1' },
                        }
                      : {},
                }),
              }
            : {}),
        });
      try {
        let ready = false;
        for (let i = 0; i < 100; i++) {
          try {
            ready = (await fetch(`${base}/health`)).ok;
          } catch {
            /* starting */
          }
          if (ready || child.exitCode !== null) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(ready).to.equal(true);
        const initialized = await request('POST', keys[0], 'initialize');
        expect(initialized.status).to.equal(200);
        sid = initialized.headers.get('mcp-session-id')!;
        expect(sid).to.be.a('string').and.not.empty;
        await initialized.text();
        const challenges: (string | null)[] = [];
        for (const method of ['GET', 'POST', 'DELETE']) {
          const denied = await request(method);
          expect(denied.status, method).to.equal(401);
          expect(await denied.json()).to.have.nested.property(
            'error.code',
            -32000,
          );
          challenges.push(denied.headers.get('www-authenticate'));
          const other = await request(method, keys[1]);
          expect(other.status).to.equal(404);
          expect(await other.text()).to.equal(
            '{"error":{"code":-32001,"message":"Session not found"},"id":null,"jsonrpc":"2.0"}',
          );
        }
        if (oauth) {
          expect(challenges[0]).to.include('resource_metadata=');
          expect(new Set(challenges).size).to.equal(1);
        }
        const listed = await request('POST', keys[0]);
        expect(listed.status).to.equal(200);
        await listed.text();
        expect((await request('DELETE', keys[0])).status).to.equal(200);
      } finally {
        child.kill('SIGTERM');
        await exited;
      }
      for (const key of keys) expect(output).not.to.include(key);
      expect(output).not.to.include('key:');
    });
  }

  for (const oauth of [false, true]) {
    for (const compliant of [false, true]) {
      it(`returns 404 for retired endpoints with OAuth=${oauth}, compliance=${compliant}`, async () => {
        const port = await freePort();
        const base = `http://127.0.0.1:${port}`;
        const key = 'a'.repeat(24) + '+&=%/#';
        const child = spawn(process.execPath, ['build/src/index.js'], {
          env: {
            ...process.env,
            TRANSPORT: 'httpStream',
            PORT: String(port),
            BROWSERLESS_API_SERVER: 'http://127.0.0.1:9',
            BROWSERLESS_API_URL: 'http://127.0.0.1:9',
            BROWSERLESS_MAX_RETRIES: '0',
            OAUTH_ENABLED: String(oauth),
            MCP_COMPLIANCE_MODE: String(compliant),
            MCP_BASE_URL: base,
            SUPABASE_URL: 'http://127.0.0.1:9',
            SUPABASE_OAUTH_CLIENT_ID: 'test',
            SUPABASE_OAUTH_CLIENT_SECRET: 'test',
            REDIS_URL: '',
            AMPLITUDE_API_KEY: '',
            ANALYTICS_ENABLED: 'false',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', (chunk) => {
          output += chunk;
        });
        child.stderr.on('data', (chunk) => {
          output += chunk;
        });
        const exited = once(child, 'exit');
        try {
          let ready = false;
          for (let i = 0; i < 100; i++) {
            try {
              ready = (await fetch(`${base}/health`)).ok;
            } catch {
              /* starting */
            }
            if (ready || child.exitCode !== null) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(ready).to.equal(true);
          for (const auth of ['none', 'header', 'query']) {
            for (const [method, path] of [
              ['GET', '/sse'],
              ['POST', '/messages'],
              ['POST', '/messages?sessionId=retired'],
            ]) {
              const url = new URL(path, base);
              if (auth === 'query') url.searchParams.set('token', key);
              const response = await fetch(url, {
                method,
                headers: {
                  'Content-Type': 'application/json',
                  ...(auth === 'header'
                    ? { Authorization: `Bearer ${key}` }
                    : {}),
                },
                ...(method === 'POST'
                  ? {
                      body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: 1,
                        method: 'tools/list',
                      }),
                    }
                  : {}),
                signal: AbortSignal.timeout(3000),
              });
              await response.body?.cancel();
              expect(
                response.status,
                `${method} ${path}, auth=${auth}`,
              ).to.equal(404);
              expect(response.headers.has('www-authenticate')).to.equal(false);
            }
          }
        } finally {
          child.kill('SIGTERM');
          await exited;
        }
        expect(output).not.to.include(key);
        expect(output).not.to.include(encodeURIComponent(key));
        expect(output).not.to.include('HTTP Stream session established');
      });
    }
  }

  it('preserves OAuth refresh and registration bodies and limits only registration POSTs per address', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    let refreshInputs: Record<string, string> | undefined;
    const upstream = createHttpServer(async (req, res) => {
      if (req.method !== 'POST' || req.url !== '/auth/v1/oauth/token') {
        res.writeHead(404).end();
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const inputs = Object.fromEntries(new URLSearchParams(body));
      const refreshing = inputs.grant_type === 'refresh_token';
      if (refreshing) refreshInputs = inputs;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          access_token: refreshing ? 'refreshed-access-token' : 'access-token',
          refresh_token: refreshing
            ? 'rotated-refresh-token'
            : 'refresh+token/with=reserved&characters',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'email profile',
        }),
      );
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamPort = (upstream.address() as { port: number }).port;
    const child = spawn(process.execPath, ['build/src/index.js'], {
      env: {
        ...process.env,
        TRANSPORT: 'httpStream',
        PORT: String(port),
        OAUTH_ENABLED: 'true',
        MCP_BASE_URL: base,
        SUPABASE_URL: `http://127.0.0.1:${upstreamPort}`,
        SUPABASE_OAUTH_CLIENT_ID: 'test',
        SUPABASE_OAUTH_CLIENT_SECRET: 'test',
        REDIS_URL: '',
        OAUTH_REGISTER_RATE_LIMIT_PER_HOUR: '2',
        AMPLITUDE_API_KEY: '',
        ANALYTICS_ENABLED: 'false',
      },
      stdio: 'ignore',
    });
    const exited = once(child, 'exit');
    const redirectUri = 'http://localhost:33418/cb';
    const post = (ip: string) =>
      fetch(`${base}/oauth/register`, {
        method: 'POST',
        signal: AbortSignal.timeout(3000),
        headers: { 'content-type': 'application/json', 'x-real-ip': ip },
        body: JSON.stringify({
          redirect_uris: [redirectUri],
          client_name: 'integration',
          token_endpoint_auth_method: 'client_secret_post',
        }),
      });
    try {
      let ready = false;
      for (let i = 0; i < 100; i++) {
        try {
          ready = (await fetch(`${base}/health`)).ok;
        } catch {
          /* starting */
        }
        if (ready || child.exitCode !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(ready, 'OAuth server starts').to.equal(true);
      const registration = await post('8.8.8.8');
      expect(registration.status).to.equal(201);
      const { client_id, client_secret } =
        (await registration.json()) as Record<
          'client_id' | 'client_secret',
          string
        >;
      const token = (fields: Record<string, string>) =>
        fetch(`${base}/oauth/token`, {
          method: 'POST',
          signal: AbortSignal.timeout(3000),
          body: new URLSearchParams({ client_id, client_secret, ...fields }),
        });
      // Refresh tokens issued before FastMCP stored client bindings cannot
      // refresh, even when the caller presents valid client credentials.
      const unbound = await token({
        grant_type: 'refresh_token',
        refresh_token: 'refresh+token/with=reserved&characters',
      });
      expect(unbound.status).to.equal(400);
      expect(await unbound.json()).to.have.property('error', 'invalid_grant');
      expect(refreshInputs).to.be.undefined;
      const authorize = await fetch(
        `${base}/oauth/authorize?${new URLSearchParams({
          client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
        })}`,
        { redirect: 'manual', signal: AbortSignal.timeout(3000) },
      );
      expect(authorize.status).to.equal(302);
      const state = new URL(
        authorize.headers.get('location')!,
      ).searchParams.get('state')!;
      const callback = await fetch(
        `${base}/oauth/callback?${new URLSearchParams({ code: 'upstream-code', state })}`,
        { redirect: 'manual', signal: AbortSignal.timeout(3000) },
      );
      expect(callback.status).to.equal(302);
      const code = new URL(callback.headers.get('location')!).searchParams.get(
        'code',
      )!;
      const granted = await token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      });
      expect(granted.status).to.equal(200);
      const { refresh_token } = (await granted.json()) as {
        refresh_token: string;
      };
      const refreshed = await token({
        grant_type: 'refresh_token',
        refresh_token,
        scope: 'email profile',
      });
      expect(refreshed.status).to.equal(200);
      expect(await refreshed.json()).to.deep.equal({
        access_token: 'refreshed-access-token',
        refresh_token: 'rotated-refresh-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'email profile',
      });
      expect(refreshInputs).to.deep.equal({
        grant_type: 'refresh_token',
        refresh_token: 'refresh+token/with=reserved&characters',
        scope: 'email profile',
      });
      for (let i = 0; i < 3; i++)
        await fetch(`${base}/oauth/register`, {
          headers: { 'x-real-ip': '9.9.9.9' },
        });
      const first = await post('9.9.9.9');
      expect(first.status).to.equal(201);
      expect(await first.json())
        .to.have.property('redirect_uris')
        .that.deep.equals(['http://localhost:33418/cb']);
      expect((await post('9.9.9.9')).status).to.equal(201);
      const denied = await post('9.9.9.9');
      expect(denied.status).to.equal(429);
      expect(denied.headers.get('retry-after')).to.match(/^\d+$/);
      expect(denied.headers.get('cache-control')).to.equal('no-store');
      expect(await denied.json()).to.deep.equal({
        error: 'too_many_requests',
        error_description: 'Too many client registrations from this address',
      });
      expect((await post('8.8.8.8')).status).to.equal(201);
    } finally {
      child.kill('SIGTERM');
      await exited;
      await new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
        upstream.closeAllConnections();
      });
    }
  });

  it('lists tools after initializing a real FastMCP session through the patched transport', async () => {
    const port = await freePort();
    server = new FastMCP({ name: 'initialization-test', version: '1.0.0' });
    server.addTool({
      name: 'echo',
      description: 'Returns the submitted value',
      parameters: z.object({ value: z.string() }),
      execute: async ({ value }) => value,
    });
    const client = new Client({
      name: 'initialization-client',
      version: '1.0.0',
    });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
    );
    try {
      await server.start({
        transportType: 'httpStream',
        httpStream: { port, host: '127.0.0.1' },
      });
      await client.connect(transport);
      expect(transport.sessionId).to.be.a('string').and.not.equal('');
      expect(
        (await client.listTools()).tools.map((tool) => tool.name),
      ).to.include('echo');
      expect(
        await client.callTool({ name: 'echo', arguments: { value: 'ready' } }),
      ).to.have.deep.property('content', [{ type: 'text', text: 'ready' }]);
    } finally {
      await client.close().catch(() => {});
      await server.stop();
    }
  });

  for (const scenario of [
    'registry',
    'rejection',
    'partial response',
    'partial fixed-length response',
    'preset headers',
    'preset status message',
    'pipelined requests',
    'invalid response metadata',
    'legacy SSE close',
    'streamable close',
    'streamable connect rejection',
    'stateless connect rejection',
    'HTTPS rejection',
  ]) {
    it(`contains transport request failures: ${scenario}`, async () => {
      const port = await freePort();
      // A child with strict rejection handling must survive the request;
      // an in-process test runner could mask an unhandled listener rejection.
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          '--unhandled-rejections=strict',
          '--input-type=module',
          '-e',
          `
          import assert from 'node:assert/strict';
          import { createRequire } from 'node:module';
          import { createConnection } from 'node:net';
          import { request } from 'node:https';
          import { execFileSync } from 'node:child_process';
          import { mkdtempSync, rmSync } from 'node:fs';
          import { tmpdir } from 'node:os';
          import { join } from 'node:path';
          import { Server } from '@modelcontextprotocol/sdk/server/index.js';
          const require = createRequire(import.meta.url);
          const { startHTTPServer } = await import(
            createRequire(require.resolve('fastmcp')).resolve('mcp-proxy')
          );
          const base = 'http://127.0.0.1:${port}';
          const scenario = ${JSON.stringify(scenario)};
          const tlsDirectory = scenario === 'HTTPS rejection' ? mkdtempSync(join(tmpdir(), 'mcp-https-')) : null;
          if (tlsDirectory) execFileSync('openssl', [
            'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
            '-keyout', join(tlsDirectory, 'key.pem'), '-out', join(tlsDirectory, 'cert.pem'),
          ], { stdio: 'ignore' });
          let closeCalls = 0;
          const server = await startHTTPServer({
            host: '127.0.0.1', port: ${port},
            ...(tlsDirectory ? { sslKey: join(tlsDirectory, 'key.pem'), sslCert: join(tlsDirectory, 'cert.pem') } : {}),
            stateless: scenario === 'stateless connect rejection',
            enableJsonResponse: scenario.endsWith('connect rejection'),
            createServer: async () => {
              if (scenario.endsWith('close')) return new Server({ name: 'cleanup-test', version: '1.0.0' }, { capabilities: {} });
              if (scenario.endsWith('connect rejection')) {
                const session = new Server({ name: 'connect-test', version: '1.0.0' }, { capabilities: {} });
                const connect = session.connect.bind(session);
                session.connect = async transport => {
                  await connect(transport);
                  throw new Error('local connect failure');
                };
                return session;
              }
              throw new Error('unexpected session');
            },
            onClose: async () => {
              closeCalls++;
              throw new Error('local close failure');
            },
            onUnhandledRequest: async (req, res) => {
              if (req.url !== '/fail') return;
              if (scenario === 'partial fixed-length response') res.setHeader('Content-Length', '100');
              if (scenario.startsWith('partial')) res.write('partial');
              if (scenario === 'preset headers') {
                res.setHeader('Content-Length', '100');
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Trailer', 'X-Checksum');
                res.setHeader('Content-Type', 'application/json');
                res.setHeader('Access-Control-Allow-Origin', 'https://client.example');
                res.setHeader('Set-Cookie', 'failed-handler=1');
                res.setHeader('Cache-Control', 'public, max-age=3600');
                res.setHeader('Content-Disposition', 'attachment; filename="failed.txt"');
                res.setHeader('X-Failed-Handler', 'private metadata');
              }
              if (scenario === 'preset status message') res.statusMessage = 'Cached Success';
              if (scenario === 'invalid response metadata') res.statusMessage = '\\n';
              throw new Error('local request failure');
            },
          });
          try {
            if (scenario === 'HTTPS rejection') {
              for (const path of ['/fail', '/ping']) {
                const response = await new Promise((resolve, reject) => {
                  const req = request({ host: '127.0.0.1', port: ${port}, path, rejectUnauthorized: false, agent: false }, res => {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', chunk => { body += chunk; });
                    res.on('error', reject);
                    res.on('end', () => resolve({ status: res.statusCode, body }));
                  });
                  req.setTimeout(2000, () => req.destroy(new Error('HTTPS timeout')));
                  req.on('error', reject);
                  req.end();
                });
                assert.deepEqual(response, path === '/fail' ? { status: 500, body: 'Internal Server Error' } : { status: 200, body: 'pong' });
              }
            } else if (scenario.endsWith('connect rejection')) {
              const response = await fetch(base + '/mcp', {
                method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1,
                  method: scenario === 'stateless connect rejection' ? 'tools/list' : 'initialize',
                  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'connect-test', version: '1.0.0' } },
                }), signal: AbortSignal.timeout(2000),
              });
              assert.equal(response.status, 200);
              const body = await response.json();
              if (scenario === 'stateless connect rejection') assert.equal(body.error.code, -32601);
              else assert.equal(body.result.protocolVersion, '2025-03-26');
            } else if (scenario.endsWith('close')) {
              if (scenario === 'legacy SSE close') {
                const response = await fetch(base + '/sse', { signal: AbortSignal.timeout(2000) });
                assert.equal(response.status, 200);
                await response.body.cancel();
              } else {
                const response = await fetch(base + '/mcp', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
                    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cleanup-test', version: '1.0.0' },
                  } }),
                  signal: AbortSignal.timeout(2000),
                });
                assert.equal(response.status, 200);
                const sessionId = response.headers.get('mcp-session-id');
                assert.ok(sessionId);
                await response.text();
                const deleted = await fetch(base + '/mcp', {
                  method: 'DELETE', headers: { 'mcp-session-id': sessionId }, signal: AbortSignal.timeout(2000),
                });
                assert.equal(deleted.status, 200);
                await deleted.text();
              }
              for (let i = 0; i < 100 && !closeCalls; i++) await new Promise(resolve => setTimeout(resolve, 10));
              assert.equal(closeCalls, 1);
              // Let any rejected async close listener reach Node's fatal policy.
              await new Promise(resolve => setImmediate(resolve));
            } else if (scenario === 'registry') {
              for (const id of ['constructor', '__proto__', 'toString', 'unknown-session']) {
                const response = await fetch(base + '/messages?sessionId=' + id, {
                  method: 'POST', body: '{}', signal: AbortSignal.timeout(2000),
                });
                assert.equal(response.status, 400);
                assert.equal(await response.text(), 'No active transport');
                for (const method of ['POST', 'GET', 'DELETE']) {
                  const stream = await fetch(base + '/mcp', {
                    method,
                    headers: {
                      'mcp-session-id': id,
                      'content-type': 'application/json',
                      accept: 'application/json, text/event-stream',
                    },
                    ...(method === 'POST' ? { body: '{}' } : {}),
                    signal: AbortSignal.timeout(2000),
                  });
                  assert.equal(stream.status, method === 'POST' ? 404 : 400);
                  await stream.text();
                }
              }
            } else if (scenario === 'pipelined requests') {
              const response = await new Promise((resolve, reject) => {
                const socket = createConnection(${port}, '127.0.0.1', () => {
                  socket.write('GET /fail HTTP/1.1\\r\\nHost: localhost\\r\\n\\r\\nGET /ping HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n');
                });
                let body = '';
                socket.setEncoding('utf8');
                socket.setTimeout(2000, () => socket.destroy(new Error('pipeline timeout')));
                socket.on('data', (chunk) => { body += chunk; });
                socket.on('error', reject);
                socket.on('end', () => resolve(body));
              });
              const headerEnd = response.indexOf('\\r\\n\\r\\n');
              const headers = response.slice(0, headerEnd).toLowerCase().split('\\r\\n');
              assert.ok(headers[0].startsWith('http/1.1 500 '));
              const length = Number(headers.find((header) => header.startsWith('content-length:'))?.split(':')[1]);
              assert.equal(length, Buffer.byteLength('Internal Server Error'));
              const bodyEnd = headerEnd + 4 + length;
              assert.equal(response.slice(headerEnd + 4, bodyEnd), 'Internal Server Error');
              assert.ok(response.slice(bodyEnd).startsWith('HTTP/1.1 200 '));
              assert.ok(response.slice(bodyEnd).includes('pong'));
            } else if (scenario.startsWith('partial')) {
              await assert.rejects(async () => {
                const response = await fetch(base + '/fail', { signal: AbortSignal.timeout(2000) });
                await response.text();
              }, error => {
                assert.notEqual(error.name, 'TimeoutError');
                return true;
              });
            } else {
              const response = await fetch(base + '/fail', { signal: AbortSignal.timeout(2000) });
              assert.equal(response.status, 500);
              assert.equal(response.statusText, 'Internal Server Error');
              assert.equal(await response.text(), 'Internal Server Error');
              if (scenario === 'preset headers') {
                for (const name of ['content-encoding', 'trailer', 'set-cookie', 'cache-control', 'content-disposition', 'access-control-allow-origin', 'x-failed-handler']) {
                  assert.equal(response.headers.get(name), null, name);
                }
                assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
              }
            }
            if (!tlsDirectory) {
              const ping = await fetch(base + '/ping', { signal: AbortSignal.timeout(2000) });
              assert.equal(ping.status, 200);
              assert.equal(await ping.text(), 'pong');
            }
            console.log('survived');
          } finally {
            await server.close();
            if (tlsDirectory) rmSync(tlsDirectory, { recursive: true, force: true });
          }
          `,
        ],
        { timeout: 10000 },
      );
      expect(stdout).to.include('survived');
    });
  }

  for (const stateless of [false, true]) {
    it(`retires legacy endpoints before authentication with stateless=${stateless}`, async () => {
      const port = await freePort();
      const authenticate = sinon.stub().resolves({ token: 'test-token' });
      server = new FastMCP({
        name: 'transport-test',
        version: '1.0.0',
        authenticate,
      });
      server.addTool({
        name: 'echo',
        description: 'Returns the submitted value',
        parameters: z.object({ value: z.string() }),
        execute: async ({ value }) => value,
      });
      const client = new Client({ name: 'transport-client', version: '1.0.0' });
      try {
        await server.start({
          transportType: 'httpStream',
          httpStream: { port, host: '127.0.0.1', stateless },
        });
        const base = `http://127.0.0.1:${port}`;
        for (const key of [undefined, 'test-token']) {
          for (const [method, path] of [
            ['GET', '/sse'],
            ['GET', '/sse?token=test-token'],
            ['POST', '/messages'],
            ['POST', '/messages?sessionId=retired&token=test-token'],
          ]) {
            const response = await fetch(base + path, {
              method,
              headers: {
                Accept: 'application/json, text/event-stream',
                ...(key ? { Authorization: `Bearer ${key}` } : {}),
              },
              signal: AbortSignal.timeout(3000),
            });
            await response.body?.cancel();
            expect(response.status, `${method} ${path}`).to.equal(404);
          }
        }
        expect(authenticate.callCount).to.equal(0);
        expect(server.sessions).to.have.length(0);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${base}/mcp`)),
        );
        expect(
          await client.callTool({
            name: 'echo',
            arguments: { value: 'POST body + & = ✓' },
          }),
        ).to.deep.equal({
          content: [{ type: 'text', text: 'POST body + & = ✓' }],
        });
      } finally {
        await client.close();
        await server.stop();
      }
    });
  }

  afterEach(async () => {
    sinon.restore();
  });

  for (const authorization of [undefined, 'Bearer', 'Bearer ', 'bearer']) {
    it(`serves OAuth discovery for an empty credential ${JSON.stringify(authorization)}`, async () => {
      const port = await freePort();
      const base = `http://127.0.0.1:${port}`;
      server = new FastMCP({
        name: 'discovery-test',
        version: '1.0.0',
        auth: new OAuthProvider({
          baseUrl: base,
          clientId: 'test',
          clientSecret: 'test',
          authorizationEndpoint: 'http://127.0.0.1:9/authorize',
          tokenEndpoint: 'http://127.0.0.1:9/token',
          scopes: ['email'],
        }),
        authenticate: (request) =>
          resolveBrowserlessRequestAuth(request, mockConfig),
      });
      try {
        await server.start({
          transportType: 'httpStream',
          httpStream: { port, host: '127.0.0.1' },
        });
        const challenge = await fetch(`${base}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'discovery-test', version: '1.0.0' },
            },
          }),
        });
        expect(challenge.status).to.equal(401);
        const metadataUrl = challenge.headers
          .get('www-authenticate')
          ?.match(/resource_metadata="([^"]+)"/)?.[1];
        expect(metadataUrl, 'challenge advertises metadata').to.be.a('string');
        expect(new URL(metadataUrl!).origin).to.equal(base);
        const metadata = await fetch(metadataUrl!);
        expect(metadata.status, 'advertised metadata resolves').to.equal(200);
        expect(await metadata.json()).to.deep.include({
          resource: `${base}/mcp`,
          authorization_servers: [base],
          scopes_supported: ['email'],
        });
      } finally {
        await server.stop();
      }
    });
  }

  it('returns 400 without an OAuth challenge for invalid attach IDs with a valid token', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    server = new FastMCP({
      name: 'invalid-attach-test',
      version: '0.1.0',
      auth: new OAuthProvider({
        baseUrl: base,
        clientId: 'test',
        clientSecret: 'test',
        authorizationEndpoint: 'http://127.0.0.1:9/authorize',
        tokenEndpoint: 'http://127.0.0.1:9/token',
        scopes: ['email'],
      }),
      authenticate: (request) =>
        resolveBrowserlessRequestAuth(request, mockConfig),
    });
    try {
      await server.start({
        transportType: 'httpStream',
        httpStream: { port, host: '127.0.0.1' },
      });
      for (const [query, headers] of [
        ['?browserlessSessionId=browser%0Aid', {}],
        ['', { 'x-browserless-session-id': 'browser\tid' }],
      ] as const) {
        const response = await fetch(`${base}/mcp${query}`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer valid-key',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...headers,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'invalid-attach-test', version: '1' },
            },
          }),
        });
        expect(response.status).to.equal(400);
        expect(response.headers.get('www-authenticate')).to.equal(null);
        expect(await response.text()).to.include('session ID');
      }
    } finally {
      await server.stop();
    }
  });

  it('starts with upload roots unset and permits re-upload from the default download directory', async () => {
    const originalDownload = process.env.BROWSERLESS_DOWNLOAD_DIR;
    const originalUpload = process.env.BROWSERLESS_UPLOAD_DIRS;
    delete process.env.BROWSERLESS_DOWNLOAD_DIR;
    delete process.env.BROWSERLESS_UPLOAD_DIRS;
    const owner = downloadOwner('local-fixture-token');
    let record: Awaited<ReturnType<typeof storeDownload>> | undefined;
    server = new FastMCP({ name: 'upload-config-test', version: '0.1.0' });
    try {
      const config = getConfig();
      expect(config.uploadDirs).to.deep.equal([
        join(tmpdir(), 'browserless-mcp-downloads'),
      ]);
      await server.start({
        transportType: 'httpStream',
        httpStream: { port: await freePort() },
      });
      record = await storeDownload(
        'fixture.txt',
        'text/plain',
        Buffer.from('default-root-fixture'),
        owner,
      );
      expect(dirname(record.path)).to.equal(config.uploadDirs[0]);
      const file: Record<string, unknown> = { path: record.path };
      await normalizeUploadCommand(
        { method: 'uploadFile', params: { files: [file] } },
        'stdio',
        undefined,
        'local-fixture-token',
      );
      expect(Buffer.from(file.content as string, 'base64').toString()).to.equal(
        'default-root-fixture',
      );
    } finally {
      if (originalDownload === undefined)
        delete process.env.BROWSERLESS_DOWNLOAD_DIR;
      else process.env.BROWSERLESS_DOWNLOAD_DIR = originalDownload;
      if (originalUpload === undefined)
        delete process.env.BROWSERLESS_UPLOAD_DIRS;
      else process.env.BROWSERLESS_UPLOAD_DIRS = originalUpload;
      if (record) {
        consumeDownload(record.id, owner);
        await rm(record.path, { force: true });
      }
      await server.stop();
    }
  });

  it('routes a staged upload back to its HTTP session', async () => {
    const command = {
      method: 'uploadFile',
      params: { files: [{ path: 'fixture.txt' }] },
    };
    for (const sessionId of ['d42.abc', undefined]) {
      try {
        await normalizeUploadCommand(
          command,
          'httpStream',
          'https://example.com',
          'fixture',
          undefined,
          sessionId,
        );
        expect.fail('expected HTTP staging instructions');
      } catch (error) {
        const message = (error as Error).message;
        expect(message).to.include('https://example.com/upload');
        if (sessionId)
          expect(message).to.include(`-H "Mcp-Session-Id: ${sessionId}"`);
        else expect(message).not.to.include('Mcp-Session-Id:');
      }
    }
  });

  it('emits attribution for a real streamable-HTTP session', async () => {
    stubApiKeyCheck();
    const port = await freePort();
    const authenticatedServer = new FastMCP<BrowserlessSession>({
      name: 'attribution-test',
      version: '0.1.0',
      authenticate: (request) =>
        resolveBrowserlessRequestAuth(request, mockConfig),
    });
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    defineTool(authenticatedServer, mockConfig, analytics, {
      name: 'test_tool',
      description: 'Local attribution test',
      parameters: z.object({}),
      run: async () => 'ok',
      format: () => [{ type: 'text', text: 'ok' }],
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    try {
      await authenticatedServer.start({
        transportType: 'httpStream',
        httpStream: { port },
      });
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://localhost:${port}/mcp`),
          {
            requestInit: {
              headers: {
                Authorization: `Bearer ${'a'.repeat(24)}`,
                'User-Agent': 'Attribution-Probe/2.3',
              },
            },
          },
        ),
      );
      expect(
        await client.callTool({ name: 'test_tool', arguments: {} }),
      ).to.deep.equal({ content: [{ type: 'text', text: 'ok' }] });
      expect(fire.calledOnce).to.be.true;
      expect(fire.firstCall.args[2]).to.include({
        source: 'mcp_client',
        client_name: 'test-client',
        client_version: '0.0.0',
        auth_method: 'api_key_header',
        transport: 'streamable-http',
        user_agent: 'Attribution-Probe/2.3',
        user_agent_family: 'attribution-probe',
        client_family: 'other',
        usage_mode: 'unknown',
      });
    } finally {
      await client.close();
      await authenticatedServer.stop();
    }
  });

  it('creates a fully configured server with all components', () => {
    server = new FastMCP({ name: 'browserless-mcp', version: '0.1.0' });

    registerSmartScraperTool(server, mockConfig);
    registerApiDocsResource(server, mockConfig);
    registerStatusResource(server, mockConfig);
    registerScrapeUrlPrompt(server);
    registerExtractContentPrompt(server);

    // If we get here without errors, the server is properly configured
    expect(server).to.exist;
  });

  it('rejects unsafe API URL overrides on file routes', async () => {
    server = new FastMCP({ name: 'browserless-mcp', version: '0.1.0' });
    registerUploadRoute(server, mockConfig);
    registerDownloadRoute(server, mockConfig);
    const app = server.getApp();

    for (const [method, path] of [
      ['POST', '/upload'],
      ['GET', '/download/missing'],
    ] as const) {
      const response = await app.request(`http://example.test${path}`, {
        method,
        headers: {
          authorization: 'Bearer token',
          'x-browserless-api-url': 'http://127.0.0.1:9999',
        },
      });
      expect(response.status).to.equal(400);
      expect(await response.json()).to.deep.equal({
        ok: false,
        error: 'Invalid x-browserless-api-url',
      });
    }
  });

  it('rejects unauthenticated file transfer routes', async () => {
    server = new FastMCP({ name: 'browserless-mcp', version: '0.1.0' });
    registerUploadRoute(server, mockConfig);
    registerDownloadRoute(server, mockConfig);

    const upload = new FormData();
    upload.set('file', new File(['data'], 'fixture.txt'));
    expect(
      (
        await server
          .getApp()
          .request('/upload', { method: 'POST', body: upload })
      ).status,
    ).to.equal(401);
    expect(
      (await server.getApp().request('/download/anything')).status,
    ).to.equal(401);
  });

  it('starts and stops cleanly in httpStream mode', async () => {
    server = new FastMCP({ name: 'browserless-mcp', version: '0.1.0' });
    registerSmartScraperTool(server, mockConfig);

    await server.start({
      transportType: 'httpStream',
      httpStream: { port: 0 },
    });

    // Server should be running
    expect(server.serverState).to.equal('running');

    await server.stop();
    expect(server.serverState).to.equal('stopped');
  });

  // patches/fastmcp+4.4.0.patch makes it `{ listChanged: true }`. Fails if a bump drops it.
  it('advertises tools.listChanged so clients auto-refresh the tool list', async () => {
    const port = await freePort();
    server = new FastMCP({ name: 'browserless-mcp', version: '0.1.0' });
    registerSmartScraperTool(server, mockConfig);
    await server.start({ transportType: 'httpStream', httpStream: { port } });

    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://localhost:${port}/mcp`),
    );
    try {
      await client.connect(transport);
      const caps = client.getServerCapabilities();
      expect(caps?.tools).to.deep.include({ listChanged: true });
    } finally {
      await client.close().catch(() => {});
      await server.stop();
    }
  });

  it('rejects disallowed httpStream overrides during authentication', async () => {
    const port = await freePort();
    server = new FastMCP<BrowserlessSession>({
      name: 'browserless-mcp',
      version: '0.1.0',
      authenticate: (request) =>
        resolveBrowserlessRequestAuth(request, mockConfig),
    });
    await server.start({ transportType: 'httpStream', httpStream: { port } });

    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://localhost:${port}/mcp`),
      {
        requestInit: {
          headers: {
            authorization: 'Bearer token',
            'x-browserless-api-url': 'http://127.0.0.1:9999',
          },
        },
      },
    );
    try {
      let error: unknown;
      try {
        await client.connect(transport);
      } catch (cause) {
        error = cause;
      }
      expect(error).to.be.instanceOf(Error);
    } finally {
      await client.close().catch(() => {});
      await server.stop();
    }
  });

  it('retains an allowed httpStream override in the authenticated session', async () => {
    const check = stubApiKeyCheck();
    const port = await freePort();
    server = new FastMCP<BrowserlessSession>({
      name: 'browserless-mcp',
      version: '0.1.0',
      authenticate: (request) =>
        resolveBrowserlessRequestAuth(request, mockConfig),
    });
    server.addTool({
      name: 'session_api_url',
      description: 'Returns the authenticated API URL for testing.',
      parameters: z.object({}),
      execute: async (_args, context) => context.session?.apiUrl ?? '',
    });
    await server.start({ transportType: 'httpStream', httpStream: { port } });

    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://localhost:${port}/mcp`),
      {
        requestInit: {
          headers: {
            authorization: 'Bearer token',
            'x-browserless-api-url': 'https://production-lon.browserless.io',
          },
        },
      },
    );
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: 'session_api_url',
        arguments: {},
      });
      expect(result.content).to.deep.equal([
        {
          type: 'text',
          text: 'https://production-lon.browserless.io',
        },
      ]);
      expect(
        check
          .getCalls()
          .filter((call) => isApiKeyCheck(call.args[0]))
          .map((call) => call.args[0]),
      ).to.deep.equal(['https://production-lon.browserless.io/active']);
    } finally {
      await client.close().catch(() => {});
      await server.stop();
    }
  });
});

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
