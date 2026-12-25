import { expect } from 'chai';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const token = 'synthetic-connector-key-0123456789abcdef';
const sentinel = 'CONNECTORSENTINELQUERY';
const read = {
  name: 'browserless_read_page',
  arguments: { url: 'https://example.com/path?x=1' },
};
type QueueEvent = {
  event_type: string;
  event_properties: Record<string, unknown>;
};

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  label: string,
) {
  const deadline = Date.now() + 10_000;
  do {
    if (await predicate()) return;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function withServer(
  options: {
    consent?: boolean | 'error' | 'unreachable';
    enabled?: boolean;
    compliant?: boolean;
    api?: Record<string, unknown>;
    queue?: 'silent';
  },
  run: (fixture: {
    client: Client;
    connect: () => Promise<Client>;
    graphql: { url: string; headers: object; body: string }[];
    batches: string[][];
  }) => Promise<void>,
) {
  const graphql: { url: string; headers: object; body: string }[] = [];
  const batches: string[][] = [];
  const errors: string[] = [];
  const sink = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    try {
      if (req.headers['x-amz-target']) {
        expect(req.headers['x-amz-target']).to.equal(
          'AmazonSQS.SendMessageBatch',
        );
        const batch = JSON.parse(body) as {
          Entries: { Id: string; MessageBody: string }[];
        };
        expect(batch.Entries).not.to.be.empty;
        batches.push(batch.Entries.map((entry) => entry.MessageBody));
        if (options.queue === 'silent') return;
        res.end(
          JSON.stringify({
            Successful: batch.Entries.map(({ Id, MessageBody }) => ({
              Id,
              MessageId: Id,
              MD5OfMessageBody: createHash('md5')
                .update(MessageBody)
                .digest('hex'),
            })),
            Failed: [],
          }),
        );
      } else if (req.url === '/graphql') {
        expect(req.method).to.equal('POST');
        graphql.push({ url: req.url, headers: req.headers, body });
        if (options.consent === 'error') res.writeHead(500);
        res.end(
          JSON.stringify({ data: { mcpConnectorAnalytics: options.consent } }),
        );
      } else {
        const path = new URL(req.url!, 'http://localhost').pathname;
        res.end(
          JSON.stringify(
            options.api?.[path] ??
              (path === '/search'
                ? { success: false, errorCode: 'upstream_unavailable' }
                : {}),
          ),
        );
      }
    } catch (error) {
      errors.push(String(error));
      res.writeHead(400).end('{}');
    }
  });
  const sinkBase = await listen(sink);
  const probe = createServer();
  const base = await listen(probe);
  await close(probe);
  let accountBase = sinkBase;
  if (options.consent === 'unreachable') {
    const account = createServer();
    accountBase = await listen(account);
    await close(account);
  }
  const env: NodeJS.ProcessEnv = {
    TRANSPORT: 'httpStream',
    PORT: new URL(base).port,
    MCP_COMPLIANCE_MODE: String(options.compliant ?? true),
    BROWSERLESS_API_SERVER: accountBase,
    BROWSERLESS_API_URL: sinkBase,
    BROWSERLESS_MAX_RETRIES: '0',
    BROWSERLESS_TIMEOUT: '1500',
    OAUTH_ENABLED: 'false',
    SQS_QUEUE_URL: `${sinkBase}/queue`,
    SQS_REGION: 'us-east-1',
    AWS_ENDPOINT_URL: sinkBase,
    AWS_ENDPOINT_URL_SQS: sinkBase,
    AWS_ACCESS_KEY_ID: 'synthetic-access-key',
    AWS_SECRET_ACCESS_KEY: 'synthetic-secret-key',
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_MAX_ATTEMPTS: '1',
  };
  if (options.enabled !== false) env.ANALYTICS_ENABLED = 'true';
  const clients: Client[] = [];
  const connect = async () => {
    const client = new Client({ name: 'openai-mcp', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
      { timeout: 5000 },
    );
    return client;
  };
  const child = spawn(process.execPath, ['build/src/index.js'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  try {
    await until(async () => {
      if (child.exitCode !== null)
        throw new Error(`MCP exited: ${child.exitCode}`);
      const health = await fetch(`${base}/health`, {
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      await health?.body?.cancel();
      return health?.ok === true;
    }, 'the MCP server');
    await run({ client: await connect(), connect, graphql, batches });
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
    await close(sink);
    expect(errors, 'loopback sink accepted the wire protocols').to.deep.equal(
      [],
    );
    expect(
      output.includes(token),
      'child output contains the raw key',
    ).to.equal(false);
  }
}

describe('connector analytics over MCP and SQS', function () {
  this.timeout(30_000);

  const search = { name: 'browserless_search', arguments: { query: sentinel } };
  const searchBody = (errorCode: string) => ({
    success: false,
    totalResults: 0,
    results: [],
    errorCode,
  });

  it('groups calls across separate connections without exposing session IDs', async () => {
    await withServer(
      { compliant: false },
      async ({ client, connect, batches }) => {
        await client.callTool(search);
        await (await connect()).callTool(search);
        await until(() => batches.length === 2, 'both tool events');
        const [first, second] = batches
          .flat()
          .map((body) => (JSON.parse(body) as QueueEvent).event_properties);
        expect(first.mcp_run_id).to.be.a('string').and.equal(second.mcp_run_id);
        expect(first.mcp_session_ref).to.match(/^[a-f0-9]{16}$/);
        expect(second.mcp_session_ref)
          .to.match(/^[a-f0-9]{16}$/)
          .and.not.equal(first.mcp_session_ref);
      },
    );
  });

  for (const [label, compliant, errorCode, empty] of [
    ['full server no results', false, 'no_results', true],
    ['full server upstream failure', false, 'upstream_unavailable', false],
    ['connector no results', true, 'no_results', true],
  ] as const) {
    it(`queues the empty mark correctly for ${label}`, async () => {
      await withServer(
        { compliant, consent: true, api: { '/search': searchBody(errorCode) } },
        async ({ client, batches }) => {
          await client.callTool(search);
          await until(() => batches.length === 1, 'the search event');
          const props = (JSON.parse(batches[0][0]) as QueueEvent)
            .event_properties;
          expect(props).to.include({
            success: false,
            error_reason: empty ? 'no_results' : 'server_error',
          });
          if (empty) expect(props).to.have.property('empty_result', true);
          else expect(props).not.to.have.property('empty_result');
          if (compliant) {
            expect(props).not.to.have.property('mcp_run_id');
            expect(props).not.to.have.property('mcp_session_ref');
          }
        },
      );
    });
  }

  it('returns search results before retrying a queue that never responds', async () => {
    await withServer(
      {
        compliant: false,
        queue: 'silent',
        api: { '/search': searchBody('no_results') },
      },
      async ({ client, batches }) => {
        const started = performance.now();
        const result = await client.callTool(search);
        expect(JSON.stringify(result.content)).to.include(
          'broaden or simplify',
        );
        expect(performance.now() - started).to.be.lessThan(5000);
        await until(() => batches.length >= 2, 'the retried event');
        expect(batches[1]).to.deep.equal(batches[0]);
      },
    );
  });

  it('queues only filtered tool events after affirmative consent and caches the answer', async () => {
    await withServer(
      { consent: true },
      async ({ client, graphql, batches }) => {
        await client.callTool(read);
        await client.callTool({
          name: 'browserless_search',
          arguments: { query: sentinel },
        });
        await until(() => batches.flat().length >= 2, 'two queue messages');
        const raw = batches.flat();
        expect(raw).to.have.length(2);
        expect(graphql).to.have.length(1);
        const [request] = graphql;
        expect(request.url).to.equal('/graphql');
        expect(JSON.stringify(request.headers)).not.to.include(token);
        expect(JSON.parse(request.body)).to.deep.include({
          variables: { apiToken: token },
        });
        const events = raw.map((body) => JSON.parse(body) as QueueEvent);
        const expectedFields = [
          'token',
          'tool',
          'surface',
          'url',
          'success',
          'duration_ms',
          'analytics_version',
          'error_category',
          'status_code',
          'error_code',
          'error_reason',
          'error_source',
          'client_name',
          'client_version',
          'client_family',
          'auth_method',
          'transport',
          'limit',
          'sources',
          'categories',
          'device',
          'custom_config',
          'include_resources',
          'profile_used',
          'sitemap_mode',
          'size',
          'total_results',
          'links_found',
          'empty_result',
        ];
        expect(
          events.map((event) => event.event_properties.tool),
        ).to.have.members(['browserless_read_page', 'browserless_search']);
        for (const [i, event] of events.entries()) {
          expect(event.event_type).to.equal('MCP Tool Request');
          expect(event.event_properties).to.include({
            surface: 'connector',
            token,
          });
          expect(expectedFields).to.include.members(
            Object.keys(event.event_properties),
          );
          expect(raw[i]).not.to.match(/CONNECTORSENTINELQUERY|\/path|x=1/);
          if (event.event_properties.tool === read.name) {
            expect(event.event_properties.url).to.equal('example.com');
            expect(event.event_properties.error_code).to.be.a('string').and.not
              .empty;
          } else {
            expect(event.event_properties).to.include({
              success: false,
              error_code: 'upstream_unavailable',
            });
          }
        }
      },
    );
  });

  for (const [label, options, requests] of [
    ['consent is false', { consent: false }, 1],
    ['the account API returns 500', { consent: 'error' }, 1],
    ['the account API is unreachable', { consent: 'unreachable' }, 0],
    ['analytics is unset', { enabled: false, consent: true }, 0],
  ] as const) {
    it(`never queues messages when ${label}`, async () => {
      await withServer(options, async ({ client, graphql, batches }) => {
        expect((await client.callTool(read)).content).to.be.an('array');
        if (requests)
          await until(() => graphql.length >= requests, 'consent request');
        await delay(2000);
        expect(graphql).to.have.length(requests);
        expect(batches).to.deep.equal([]);
        if (options.consent === 'error' || options.consent === 'unreachable') {
          expect((await client.callTool(read)).content).to.be.an('array');
          await delay(100);
          expect(batches).to.deep.equal([]);
        }
      });
    });
  }

  it('keeps the full surface payload and does not look up consent', async () => {
    await withServer(
      { compliant: false, consent: false },
      async ({ client, graphql, batches }) => {
        await client.callTool({
          name: 'browserless_export',
          arguments: { url: 'https://example.com' },
        });
        await until(
          () => batches.flat().length >= 1,
          'the full-surface queue message',
        );
        const raw = batches.flat();
        expect(raw).to.have.length(1);
        expect(
          graphql.filter(({ body }) => body.includes('mcpConnectorAnalytics')),
        ).to.deep.equal([]);
        const event = JSON.parse(raw[0]) as QueueEvent;
        expect(event.event_type).to.equal('MCP Tool Request');
        expect(event.event_properties).to.include({
          token,
          tool: 'browserless_export',
          url: 'example.com',
        });
        expect(event.event_properties).to.include.all.keys(
          'api_url',
          'source',
          'usage_mode',
        );
        expect(event.event_properties).not.to.have.property('surface');
      },
    );
  });
});
