import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP } from 'fastmcp';
import type { Content } from 'fastmcp';

import { registerAccountTool } from '../../src/tools/account.js';
import { registerUsageTool } from '../../src/tools/usage.js';
import { registerSessionsTool } from '../../src/tools/sessions.js';
import { registerLogsTool } from '../../src/tools/logs.js';
import { registerAgentRunsTool } from '../../src/tools/agent-runs.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { LogsParamsSchema } from '../../src/lib/log-view-schemas.js';
import {
  buildReplayHtml,
  MAX_INLINE_BYTES_REMOTE,
  replayBrowser,
} from '../../src/lib/session-replay-artifact.js';
import { clearSession } from '../../src/lib/download-store.js';
import { registerDownloadRoute } from '../../src/resources/download-route.js';
import type { McpConfig } from '../../src/@types/types.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://runtime.example.com',
  apiServerUrl: 'https://account.example.com',
  transport: 'stdio',
  port: 8080,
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

const mockContext = {
  reportProgress: sinon.stub().resolves(),
  log: {
    debug: sinon.stub(),
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
  },
  session: undefined,
  client: { version: undefined },
  streamContent: sinon.stub().resolves(),
  elicit: sinon.stub().resolves({ action: 'cancel' }),
};

const gql = (data: unknown) =>
  new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const textOf = (result: unknown) =>
  ((result as { content: Content[] }).content[0] as { text: string }).text;

const executeFor = (
  register: (s: FastMCP, c: McpConfig, analytics?: AnalyticsHelper) => void,
  analytics?: AnalyticsHelper,
): ((args: unknown, ctx: unknown) => Promise<unknown>) => {
  const server = new FastMCP({ name: 'test', version: '0.1.0' });
  const addToolSpy = sinon.spy(server, 'addTool');
  register(server, mockConfig, analytics);
  return addToolSpy.firstCall.args[0].execute as never;
};

const requestBody = (stub: sinon.SinonStub) =>
  JSON.parse(stub.firstCall.args[1].body as string);

describe('account-data tools', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
    // The local path opens a real browser otherwise.
    sinon.stub(replayBrowser, 'open').returns(true);
  });

  afterEach(() => sinon.restore());

  for (const [action, count, empty] of [
    ['list', 0, true],
    ['list', 1, false],
    ['get', 1, undefined],
  ] as const) {
    it(`reports agent run emptiness for ${action} with ${count} runs`, async () => {
      const run = {
        id: 'run_abc',
        status: 'succeeded',
        created_at: '2026-08-17T00:00:00Z',
      };
      fetchStub.resolves(
        Response.json(action === 'list' ? { runs: count ? [run] : [] } : run),
      );
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      await executeFor(registerAgentRunsTool, analytics)(
        { action, runId: run.id },
        mockContext,
      );
      expect(fire.callCount).to.equal(1);
      if (empty === undefined)
        expect(fire.firstCall.args[2]).not.to.have.property('empty_result');
      else
        expect(fire.firstCall.args[2]).to.have.property('empty_result', empty);
    });
  }

  for (const [register, params, data, empty] of [
    [
      registerAccountTool,
      { action: 'billing' },
      { accountSummary: null },
      true,
    ],
    [registerAccountTool, { action: 'billing' }, { accountSummary: {} }, false],
    [
      registerAccountTool,
      { action: 'keys' },
      { accountSummary: { apiKeys: [] } },
      true,
    ],
    [
      registerAccountTool,
      { action: 'keys' },
      {
        accountSummary: {
          apiKeys: [{ apiKeyId: 'key_1', name: 'test', createdAt: 0 }],
        },
      },
      false,
    ],
    [registerUsageTool, {}, {}, true],
    [
      registerUsageTool,
      {},
      {
        accountUsage: { summary: { successful: 0 } },
        accountSummary: { cloudUnits: { used: 0 } },
      },
      true,
    ],
    [
      registerUsageTool,
      {},
      { accountUsage: { summary: { errored: 2 } } },
      false,
    ],
    [
      registerUsageTool,
      {},
      { accountSummary: { cloudUnits: { used: 2 } } },
      false,
    ],
    [
      registerSessionsTool,
      { action: 'active' },
      { getActiveSession: { sessions: [] } },
      true,
    ],
    [
      registerSessionsTool,
      { action: 'active' },
      {
        getActiveSession: {
          sessions: [
            {
              browserId: 'br_1',
              startTime: '2026-08-17T00:00:00.000Z',
              ttl: '30000',
            },
          ],
        },
      },
      false,
    ],
    [
      registerSessionsTool,
      { action: 'persistent' },
      { getPersistentSessions: { sessions: [] } },
      true,
    ],
    [
      registerSessionsTool,
      { action: 'replays' },
      { sessionReplayList: { data: [] } },
      true,
    ],
    [
      registerSessionsTool,
      { action: 'integrations' },
      { listOnePasswordIntegrations: [] },
      true,
    ],
    [registerLogsTool, {}, { requestLogs: { entries: [] } }, true],
    [
      registerLogsTool,
      {},
      {
        requestLogs: {
          entries: [
            {
              timestamp: '2026-08-17T12:00:00.000Z',
              eventName: 'request.failed',
            },
          ],
        },
      },
      false,
    ],
  ] as const) {
    it(`reports empty_result=${empty} for ${register.name} ${JSON.stringify(params)} with ${JSON.stringify(data)}`, async () => {
      fetchStub.resolves(gql(data));
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      await executeFor(register, analytics)(params, mockContext);
      expect(fire.callCount).to.equal(1);
      expect(fire.firstCall.args[2]).to.have.property('empty_result', empty);
    });
  }

  describe('browserless_account', () => {
    const summary = {
      accountSummary: {
        plan: 'oneHundredEightyThousand',
        planType: 'cloud-unit-based',
        isNewPricing: true,
        pastDue: false,
        currentPeriodEnd: 1702592000,
        cloudUnits: {
          unitsLeft: 178766,
          used: 1234,
          available: 180000,
          overageFee: 0.0015,
          name: 'oneHundredEightyThousand',
        },
        apiKeys: [
          {
            apiKeyId: 'key_1',
            name: 'primary',
            createdAt: 1700000000000,
            revoked: false,
          },
        ],
        extensions: [],
      },
    };

    it('hits the account API, not the browser runtime', async () => {
      fetchStub.resolves(gql(summary));

      await executeFor(registerAccountTool)({ action: 'billing' }, mockContext);

      expect(fetchStub.firstCall.args[0]).to.equal(
        'https://account.example.com/graphql',
      );
      expect(requestBody(fetchStub).variables.apiToken).to.equal('test-token');
    });

    it('reports the plan and unit balance for action billing', async () => {
      fetchStub.resolves(gql(summary));

      const text = textOf(
        await executeFor(registerAccountTool)(
          { action: 'billing' },
          mockContext,
        ),
      );

      expect(text).to.include('oneHundredEightyThousand');
      expect(text).to.include('178766');
      expect(text).to.include('1234');
    });

    it('lists keys by name for action keys, with no token material', async () => {
      fetchStub.resolves(gql(summary));

      const text = textOf(
        await executeFor(registerAccountTool)({ action: 'keys' }, mockContext),
      );

      expect(text).to.include('API keys (1)');
      expect(text).to.include('primary');
      expect(text).to.include('key_1');
      expect(text).to.not.include('test-token');
    });

    it('states payment status even when the account is current', async () => {
      fetchStub.resolves(gql(summary));

      const text = textOf(
        await executeFor(registerAccountTool)(
          { action: 'billing' },
          mockContext,
        ),
      );

      expect(text).to.include('Payment status: current');
    });

    it('flags a past-due account', async () => {
      fetchStub.resolves(
        gql({ accountSummary: { ...summary.accountSummary, pastDue: true } }),
      );

      const text = textOf(
        await executeFor(registerAccountTool)(
          { action: 'billing' },
          mockContext,
        ),
      );

      expect(text).to.include('past due');
    });

    it('says so plainly when the plan has no unit balance', async () => {
      fetchStub.resolves(
        gql({
          accountSummary: { ...summary.accountSummary, cloudUnits: null },
        }),
      );

      const text = textOf(
        await executeFor(registerAccountTool)(
          { action: 'billing' },
          mockContext,
        ),
      );

      expect(text).to.include('not on a unit-based plan');
    });
  });

  describe('browserless_usage', () => {
    const ledger = {
      planType: 'cloud-unit-based',
      currentPeriodEnd: 1787171268,
      cloudUnits: { unitsLeft: 0, used: 19, available: 1000, overageFee: 0 },
    };

    it('sends timeframe as a non-null variable with a day default', async () => {
      fetchStub.resolves(
        gql({ accountUsage: { summary: null }, accountSummary: ledger }),
      );

      await executeFor(registerUsageTool)({}, mockContext);

      const body = requestBody(fetchStub);
      expect(body.query).to.include('$timeframe: timeframe!');
      expect(body.variables.timeframe).to.equal('day');
    });

    it('reports billed units even when request counters are empty', async () => {
      fetchStub.resolves(
        gql({
          accountUsage: {
            summary: {
              successful: 0,
              errored: 0,
              timedout: 0,
              queued: 0,
              rejected: 0,
              maxConcurrent: 0,
              captcha: 0,
              proxy: 0,
              units: 0,
              time: 0,
            },
          },
          accountSummary: ledger,
        }),
      );

      const text = textOf(await executeFor(registerUsageTool)({}, mockContext));

      expect(text).to.include('Used: 19');
      expect(text).to.include('Included in plan: 1000');
      // The contradiction that made this look broken must be named, not implied.
      expect(text).to.include('only populated for');
      expect(text).to.include('browserless_logs');
    });

    it('summarises request counters when the account has them', async () => {
      fetchStub.resolves(
        gql({
          accountUsage: {
            summary: {
              successful: 90,
              errored: 8,
              timedout: 2,
              queued: 0,
              rejected: 0,
              maxConcurrent: 5,
              captcha: 3,
              proxy: 1024,
              units: 4200,
              time: 60000,
            },
          },
          accountSummary: ledger,
        }),
      );

      const text = textOf(await executeFor(registerUsageTool)({}, mockContext));

      expect(text).to.include('Successful: 90');
      expect(text).to.include('Peak concurrency: 5');
      expect(text).to.include('10.0% of completed requests failed');
    });

    it('forwards the key filter and timeframe', async () => {
      fetchStub.resolves(
        gql({ accountUsage: { summary: null }, accountSummary: ledger }),
      );

      await executeFor(registerUsageTool)(
        { timeframe: 'week', apiKeyIds: ['key_1', 'key_2'] },
        mockContext,
      );

      const { variables } = requestBody(fetchStub);
      expect(variables.timeframe).to.equal('week');
      expect(variables.apiKeyIds).to.deep.equal(['key_1', 'key_2']);
    });

    it('says nothing ran when there is no usage at all', async () => {
      fetchStub.resolves(
        gql({ accountUsage: { summary: null }, accountSummary: null }),
      );

      const text = textOf(await executeFor(registerUsageTool)({}, mockContext));

      expect(text).to.include('No requests recorded in this window');
    });
  });

  describe('browserless_sessions', () => {
    it('lists running browsers for action active', async () => {
      fetchStub.resolves(
        gql({
          getActiveSession: {
            sessions: [
              {
                browserId: 'br_1',
                startTime: '2026-08-17T00:00:00.000Z',
                ttl: '30000',
                browserName: 'chromium',
                type: 'cdp',
              },
            ],
            count: 1,
          },
        }),
      );

      const text = textOf(
        await executeFor(registerSessionsTool)(
          { action: 'active' },
          mockContext,
        ),
      );

      expect(text).to.include('Active sessions (1)');
      expect(text).to.include('br_1');
      expect(text).to.include('chromium');
    });

    it('explains an empty persistent list rather than looking broken', async () => {
      fetchStub.resolves(
        gql({ getPersistentSessions: { sessions: [], count: 0 } }),
      );

      const text = textOf(
        await executeFor(registerSessionsTool)(
          { action: 'persistent' },
          mockContext,
        ),
      );

      expect(text).to.include('dedicated workers');
    });

    it('never requests the apiKey field on replays', async () => {
      fetchStub.resolves(
        gql({
          sessionReplayList: {
            data: [
              {
                sessionId: 'sr_1',
                website: 'https://example.com',
                duration: 12000,
                eventCount: 42,
                timestamp: 1700000000,
                platformType: 'web',
              },
            ],
            totalCount: 1,
            page: 1,
            totalPages: 1,
          },
        }),
      );

      const text = textOf(
        await executeFor(registerSessionsTool)(
          { action: 'replays' },
          mockContext,
        ),
      );

      expect(requestBody(fetchStub).query).to.not.include('apiKey');
      expect(text).to.include('sr_1');
      expect(text).to.include('12s');
    });

    describe("action 'replay'", () => {
      const SIGNED_URL =
        'https://replays.example/abc/sr_1.json?X-Amz-Signature=sig';
      const replayResponse = (url: string | null) => ({
        sessionReplayBySessionId: {
          sessionId: 'sr_1',
          website: 'https://example.com',
          timestamp: 1700000000,
          url,
        },
      });

      const artifact = {
        events: [
          { type: 4, data: {} },
          { type: 2, data: {} },
        ],
        website: 'https://example.com',
      };

      it('leaves the empty mark absent on a successful replay', async () => {
        fetchStub.onFirstCall().resolves(gql(replayResponse(SIGNED_URL)));
        fetchStub.onSecondCall().resolves(Response.json(artifact));
        const analytics = new AnalyticsHelper(false);
        const fire = sinon.stub(analytics, 'fireToolRequest');
        await executeFor(registerSessionsTool, analytics)(
          { action: 'replay', sessionId: 'sr_1' },
          mockContext,
        );
        expect(fire.callCount).to.equal(1);
        expect(fire.firstCall.args[2]).to.include({ success: true });
        expect(fire.firstCall.args[2]).not.to.have.property('empty_result');
      });

      it('requires a sessionId', async () => {
        try {
          await executeFor(registerSessionsTool)(
            { action: 'replay' },
            mockContext,
          );
          expect.fail('expected a UserError');
        } catch (error) {
          expect((error as Error).message).to.include('sessionId is required');
        }
      });

      it('fetches the artifact from the signed link for local replay', async () => {
        fetchStub.onFirstCall().resolves(gql(replayResponse(SIGNED_URL)));
        fetchStub.onSecondCall().resolves(
          new Response(JSON.stringify(artifact), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );

        const result = (await executeFor(registerSessionsTool)(
          { action: 'replay', sessionId: 'sr_1' },
          mockContext,
        )) as { content: Content[] };

        // First call asks the account API for this replay's signed link;
        // the second downloads exactly that link.
        expect(requestBody(fetchStub).query).to.include(
          'sessionReplayBySessionId',
        );
        expect(requestBody(fetchStub).variables.sessionId).to.equal('sr_1');
        expect(String(fetchStub.secondCall.args[0])).to.equal(SIGNED_URL);

        expect(result).not.to.have.property('structuredContent');

        expect(textOf(result)).to.include('sr_1');
        expect(textOf(result)).to.include('2 events');
      });

      // The model must be steered to a command, not to reading the artifact:
      // it previously jq'd a 460 KB player file into the context window.
      const primeReplay = () => {
        fetchStub.onFirstCall().resolves(gql(replayResponse(SIGNED_URL)));
        fetchStub.onSecondCall().resolves(
          new Response(JSON.stringify(artifact), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      };

      it('hands a local client an open command, and forbids reading the files', async () => {
        primeReplay();

        const text = textOf(
          await executeFor(registerSessionsTool)(
            { action: 'replay', sessionId: 'sr_1' },
            mockContext,
          ),
        );

        expect(text).to.match(/Already opened|open '/);
        expect(text).to.include('Do not read either file');
        expect(text).to.include('wastes the context window');
        expect(text).to.not.include('rrweb-player@');
      });

      // A remote client cannot reach a path on the server's disk, so the inline
      // copy is the only thing it can show.
      it('inlines for a remote client instead of handing over a path', async () => {
        primeReplay();

        const server = new FastMCP({ name: 'test', version: '0.1.0' });
        const spy = sinon.spy(server, 'addTool');
        registerSessionsTool(server, {
          ...mockConfig,
          transport: 'httpStream',
        });
        expect(spy.firstCall.args[0]).not.to.have.property('outputSchema');
        const result = (await (
          spy.firstCall.args[0].execute as never as (
            a: unknown,
            c: unknown,
          ) => Promise<unknown>
        )({ action: 'replay', sessionId: 'sr_1' }, mockContext)) as {
          content: Content[];
        };

        const text = (result.content[0] as { text: string }).text;
        expect(result).not.to.have.property('structuredContent');
        expect(text).to.include('write the resource to a .html file');
        expect(text).to.include('never rebuild the player');
        expect(text).to.not.include('browserless-replay-');
        expect(text).to.not.include("open '");
        const resource = result.content.find(
          (c) => (c as { type: string }).type === 'resource',
        ) as { resource: { mimeType: string; text: string } };
        expect(resource, 'player attached as a resource').to.exist;
        expect(resource.resource.mimeType).to.equal('text/html');
        expect(resource.resource.text).to.include('rrweb-player');
        // The events must be inlined so the page plays offline.
        expect(resource.resource.text).to.include('replay-data');
      });

      for (const lifecycle of ['fetch', 'expiry', 'session end']) {
        it(`downloads oversized hosted replays with owner checks and ${lifecycle}`, async () => {
          const clock = sinon.useFakeTimers({
            toFake: ['setTimeout', 'clearTimeout'],
          });
          const largeArtifact = {
            ...artifact,
            padding: 'x'.repeat(MAX_INLINE_BYTES_REMOTE),
          };
          fetchStub.onFirstCall().resolves(gql(replayResponse(SIGNED_URL)));
          fetchStub
            .onSecondCall()
            .resolves(new Response(JSON.stringify(largeArtifact)));
          const config = {
            ...mockConfig,
            transport: 'httpStream' as const,
            mcpBaseUrl: 'https://mcp.example.com',
          };
          const server = new FastMCP({ name: 'test', version: '0.1.0' });
          const spy = sinon.spy(server, 'addTool');
          registerSessionsTool(server, config);
          registerDownloadRoute(server, config);
          const sessionId = `large-replay-${lifecycle}`;
          try {
            const result = (await spy.firstCall.args[0].execute(
              { action: 'replay', sessionId: 'sr_1' },
              {
                ...mockContext,
                sessionId,
                session: { token: 'caller-token' },
              } as never,
            )) as { content: Content[] };
            const text = textOf(result);
            expect(result).not.to.have.property('structuredContent');
            expect(result.content).to.have.length(1);
            expect(text).to.not.include('browserless-replay-');
            expect(text).to.not.include('opened on that host');
            expect(text).to.not.include('test-token');
            expect(text).to.not.include('caller-token');
            expect(text).to.include(
              'Authorization: Bearer ${BROWSERLESS_TOKEN:?Set BROWSERLESS_TOKEN locally to the MCP session token}',
            );
            expect(text).to.include('15 minutes');
            const urls =
              text.match(/https:\/\/mcp\.example\.com\/download\/[^"\s]+/g) ??
              [];
            expect(urls).to.have.length(2);
            const app = server.getApp();
            const ownerHeaders = {
              Authorization: 'Bearer caller-token',
            };
            for (const url of urls) {
              const foreign = new URL(url);
              foreign.searchParams.set('token', 'other-token');
              expect((await app.request(foreign.href)).status).to.equal(404);
            }
            if (lifecycle === 'expiry') await clock.tickAsync(15 * 60 * 1000);
            if (lifecycle === 'session end') clearSession(sessionId);
            for (const [index, url] of urls.entries()) {
              const response = await app.request(url, {
                headers: ownerHeaders,
              });
              expect(response.status).to.equal(
                lifecycle === 'fetch' ? 200 : 404,
              );
              if (lifecycle !== 'fetch') continue;
              expect(response.headers.get('content-type')).to.include(
                index === 0 ? 'text/html' : 'application/json',
              );
              const body = await response.text();
              const expected = {
                ...largeArtifact,
                sessionId: 'sr_1',
                timestamp: 1700000000,
              };
              if (index === 0) expect(body).to.equal(buildReplayHtml(expected));
              else expect(JSON.parse(body)).to.deep.equal(expected);
              expect(
                (await app.request(url, { headers: ownerHeaders })).status,
              ).to.equal(404);
            }
          } finally {
            clearSession(sessionId);
          }
        });
      }

      it('uses native descriptors for both saved replay files without credential instructions', async () => {
        const largeArtifact = {
          ...artifact,
          padding: 'private-replay'.repeat(MAX_INLINE_BYTES_REMOTE / 8),
        };
        fetchStub.onFirstCall().resolves(gql(replayResponse(SIGNED_URL)));
        fetchStub
          .onSecondCall()
          .resolves(new Response(JSON.stringify(largeArtifact)));
        const server = new FastMCP({ name: 'test', version: '0.1.0' });
        const spy = sinon.spy(server, 'addTool');
        registerSessionsTool(server, {
          ...mockConfig,
          transport: 'httpStream',
        });
        const sessionId = 'native-saved-replay';
        try {
          const result = await spy.firstCall.args[0].execute(
            { action: 'replay', sessionId: 'sr_1' },
            {
              ...mockContext,
              sessionId,
              session: {
                token: 'caller-token',
                artifactDelivery: 'mcp-resource',
              },
            } as never,
          );
          const text = textOf(result);
          expect(
            text.match(/resourceUri: browserless-download:\/\/[^\s]+/g),
          ).to.have.length(2);
          expect(text).to.include('mimeType: text/html');
          expect(text).to.include('mimeType: application/json');
          for (const forbidden of [
            'curl',
            'BROWSERLESS_TOKEN',
            'caller-token',
            'private-replay',
            '/tmp/',
          ])
            expect(text).not.to.include(forbidden);
        } finally {
          clearSession(sessionId);
        }
      });

      it('keeps a hosted player at exactly 4 MiB inline', async () => {
        const base = {
          ...artifact,
          sessionId: 'sr_1',
          timestamp: 1700000000,
          padding: '',
        };
        const padding = 'x'.repeat(
          MAX_INLINE_BYTES_REMOTE - Buffer.byteLength(buildReplayHtml(base)),
        );
        fetchStub.onFirstCall().resolves(gql(replayResponse(SIGNED_URL)));
        fetchStub
          .onSecondCall()
          .resolves(new Response(JSON.stringify({ ...base, padding })));
        const server = new FastMCP({ name: 'test', version: '0.1.0' });
        const spy = sinon.spy(server, 'addTool');
        registerSessionsTool(server, {
          ...mockConfig,
          transport: 'httpStream',
        });
        const result = (await spy.firstCall.args[0].execute(
          { action: 'replay', sessionId: 'sr_1' },
          mockContext as never,
        )) as { content: Content[] };
        const resource = result.content.find((c) => c.type === 'resource');
        expect(resource?.type).to.equal('resource');
        if (
          resource?.type === 'resource' &&
          typeof resource.resource.text === 'string'
        ) {
          expect(Buffer.byteLength(resource.resource.text)).to.equal(
            MAX_INLINE_BYTES_REMOTE,
          );
        }
        expect(textOf(result)).to.not.include('/download/');
      });

      it('errors clearly when the replay has no stored artifact', async () => {
        fetchStub.onFirstCall().resolves(gql(replayResponse(null)));

        try {
          await executeFor(registerSessionsTool)(
            { action: 'replay', sessionId: 'sr_1' },
            mockContext,
          );
          expect.fail('expected a UserError');
        } catch (error) {
          expect((error as Error).message).to.include('No replay found');
        }
      });

      it('rejects a replay link that is not http(s)', async () => {
        fetchStub
          .onFirstCall()
          .resolves(gql(replayResponse('file:///etc/passwd')));

        try {
          await executeFor(registerSessionsTool)(
            { action: 'replay', sessionId: 'sr_1' },
            mockContext,
          );
          expect.fail('expected a UserError');
        } catch (error) {
          expect((error as Error).message).to.include('invalid replay link');
        }
        expect(fetchStub.callCount).to.equal(1);
      });
    });

    it('lists 1Password integrations for action integrations', async () => {
      fetchStub.resolves(
        gql({
          listOnePasswordIntegrations: [
            {
              id: 'op_1',
              label: 'vault',
              kind: 'service-account',
              allowedDomains: ['example.com'],
              expiresAt: null,
              lastResolvedAt: null,
              vaults: ['Automation'],
            },
            {
              id: 'op_2',
              label: 'open',
              kind: 'service_account',
              allowedDomains: [],
              expiresAt: '2027-01-01T00:00:00.000Z',
              lastResolvedAt: null,
              vaults: null,
            },
            {
              id: 'op_3',
              label: 'empty',
              kind: 'service-account',
              allowedDomains: [],
              expiresAt: null,
              lastResolvedAt: null,
              vaults: [],
            },
          ],
        }),
      );

      const text = textOf(
        await executeFor(registerSessionsTool)(
          { action: 'integrations' },
          mockContext,
        ),
      );

      expect(text).to.include(
        '- `op_1` — "vault" (service-account); fills: example.com',
      );
      expect(text).to.include(
        '- `op_2` — "open" (service_account); fills: any https origin; expires 2027-01-01T00:00:00.000Z',
      );
      expect(text).not.to.include('domains: none');
      expect(text).to.include('; vaults: Automation');
      expect(text).to.include('; vaults: unavailable');
      expect(text).to.include('; vaults: none visible');
      expect(text).to.include(
        'Pass the `op_int_…` id or the label as `integrationId`',
      );
      expect(text).not.to.include('(not the label)');
      const request = JSON.parse(fetchStub.firstCall.args[1].body);
      expect(request.variables.includeVaults).to.equal(true);
      expect(request.query).to.include('includeVaults: $includeVaults');
      expect(request.query).to.match(/\n\s+vaults\s*\n/);
    });
  });

  describe('browserless_logs', () => {
    const entry = {
      timestamp: '2026-08-17T12:00:00.000Z',
      eventName: 'request.failed',
      requestId: 'req_1',
      apiKeyId: 'key_1',
      level: 'ERROR',
      endpoint: '/chromium/bql',
      category: 'browserless_refused',
      reason: 'concurrency_limit',
      message: 'Too many concurrent requests',
      url: 'https://example.com',
      status: 429,
      durationMs: 12.4,
      region: 'sfo',
      sessionId: 'sess_1',
      outcome: 'failed',
      totalUnits: 3,
    };

    it('renders entries with the failure category and reason', async () => {
      fetchStub.resolves(
        gql({ requestLogs: { entries: [entry], nextCursor: null } }),
      );

      const text = textOf(await executeFor(registerLogsTool)({}, mockContext));

      expect(text).to.include('Request logs (1)');
      expect(text).to.include('browserless_refused/concurrency_limit');
      expect(text).to.include('HTTP 429');
      expect(text).to.include('req_1');
      expect(text).not.to.include('Worker queue was full');
    });

    it('documents exact outcome and event name filters', () => {
      const { outcome, eventNames } = LogsParamsSchema.shape;
      for (const value of [
        'successful',
        'error',
        'timedout',
        'request.failed',
      ]) {
        expect(outcome.description).to.include(value);
      }
      expect(outcome.description).not.to.include('succeeded');
      expect(eventNames.description).to.include('bql.operation.failed');
      expect(eventNames.description).not.to.include('bql.*.failed');
    });

    it('explains a worker-queue refusal without implying an account limit', async () => {
      fetchStub.resolves(
        gql({
          requestLogs: {
            entries: [{ ...entry, reason: 'worker_refused', outcome: null }],
            nextCursor: null,
          },
        }),
      );
      const text = textOf(await executeFor(registerLogsTool)({}, mockContext));
      expect(text).to.include(
        "Worker queue was full; not necessarily your plan's concurrency limit.",
      );
    });

    it('sends no time bounds when none were given', async () => {
      fetchStub.resolves(
        gql({ requestLogs: { entries: [], nextCursor: null } }),
      );

      await executeFor(registerLogsTool)({}, mockContext);

      const { variables } = requestBody(fetchStub);
      expect(variables).to.not.have.property('startTime');
      expect(variables).to.not.have.property('endTime');
    });

    it('uppercases order for the RequestLogOrder enum', async () => {
      fetchStub.resolves(
        gql({ requestLogs: { entries: [], nextCursor: null } }),
      );

      await executeFor(registerLogsTool)({ order: 'desc' }, mockContext);

      expect(requestBody(fetchStub).variables.order).to.equal('DESC');
    });

    it('surfaces the paging cursor', async () => {
      fetchStub.resolves(
        gql({ requestLogs: { entries: [entry], nextCursor: 'cur_2' } }),
      );

      const text = textOf(await executeFor(registerLogsTool)({}, mockContext));

      expect(text).to.include('cur_2');
    });

    it('explains an empty result instead of erroring', async () => {
      fetchStub.resolves(
        gql({ requestLogs: { entries: [], nextCursor: null } }),
      );

      const text = textOf(await executeFor(registerLogsTool)({}, mockContext));

      expect(text).to.include('No request log entries matched');
      expect(text).to.include('depends on the account plan');
    });
  });
});
