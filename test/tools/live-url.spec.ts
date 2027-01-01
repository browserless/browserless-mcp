import { expect } from 'chai';
import assert from 'node:assert/strict';
import sinon from 'sinon';
import { FastMCP } from 'fastmcp';
import { z } from 'zod';
import {
  basicLiveURLInputSchema,
  LiveURLParamsSchema,
} from '../../src/tools/live-url.js';
import { registerLiveURLTool } from '../../src/tools/live-url.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import type { McpConfig } from '../../src/@types/types.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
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
  signal: new AbortController().signal,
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

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

describe('browserless_live_url', () => {
  let fetchStub: sinon.SinonStub;
  let discover: sinon.SinonStub;
  const state = {
    status: 'open',
    reason: null,
    interactable: true,
    viewerCount: 2,
    expiresAt: 12345,
  };
  beforeEach(() => {
    fetchStub = sinon.stub();
    discover = sinon
      .stub()
      .callsFake(async () => new Response(null, { status: 404 }));
    sinon
      .stub(globalThis, 'fetch')
      .callsFake((input, init) =>
        String(input).includes('/chromium/agent/capabilities?')
          ? discover(input, init)
          : fetchStub(input, init),
      );
  });
  afterEach(() => sinon.restore());

  function tool(
    maxRetries = 0,
    overrides: Partial<McpConfig> = {},
    analytics?: AnalyticsHelper,
  ) {
    const server = new FastMCP({ name: 'test', version: '0.1.0' });
    const spy = sinon.spy(server, 'addTool');
    registerLiveURLTool(
      server,
      { ...mockConfig, maxRetries, ...overrides },
      analytics,
    );
    return spy.firstCall.args[0];
  }
  const params = { browserId: 'browser/123', liveURLId: 'live?123' };
  const path = 'https://api.example.com/browser/browser%2F123/live';

  it('checks capabilities before direct calls and refreshes an expired result', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['Date'] });
    discover.callsFake(async () =>
      jsonResponse({
        version: 1,
        route: '/chromium/agent',
        capabilities: { 'rest-live-viewer': { available: false } },
      }),
    );
    const execute = tool().execute;
    for (const advance of [0, 0, 16_000]) {
      clock.tick(advance);
      await assert.rejects(
        execute({ action: 'status', ...params }, mockContext),
        /not available on this endpoint/,
      );
    }
    sinon.assert.calledTwice(discover);
    sinon.assert.notCalled(fetchStub);
  });

  describe('on an open source endpoint', () => {
    const report = (capabilities: Record<string, unknown>) =>
      discover.callsFake(async () =>
        jsonResponse({ version: 1, route: '/chromium/agent', capabilities }),
      );
    const basic = { 'enterprise-session-options': { available: false } };
    const live = { 'rest-live-viewer': { available: true } };
    type Listed = {
      surfaceForSession: () => Promise<unknown>;
      describeForSession: () => Promise<string>;
    };
    const listed = () => tool() as unknown as Listed;

    for (const [name, capabilities, surface] of [
      ['basic with it', { ...basic, ...live }, basicLiveURLInputSchema],
      [
        'basic with it off',
        { ...basic, 'rest-live-viewer': { available: false } },
        false,
      ],
      ['basic without the entry', basic, false],
      ['full with it', live, undefined],
      ['full without the entry', { vision: { available: true } }, undefined],
      ['full with it off', { 'rest-live-viewer': { available: false } }, false],
    ] as const) {
      it(`lists the tool only where live URLs work: ${name}`, async () => {
        report(capabilities);
        expect(await listed().surfaceForSession()).to.deep.equal(
          surface && { inputSchema: surface },
        );
      });
    }

    it('changes the description for open source only', async () => {
      const { description } = tool();
      report(live);
      expect(await listed().describeForSession()).to.equal(description);
      report({ ...basic, ...live });
      expect(await listed().describeForSession()).to.not.equal(description);
      discover.callsFake(async () => new Response(null, { status: 404 }));
      expect(await listed().describeForSession()).to.equal(description);
    });

    it('offers only what open source supports', () => {
      expect(basicLiveURLInputSchema).to.have.property(
        'additionalProperties',
        false,
      );
      expect(basicLiveURLInputSchema.properties).to.have.all.keys(
        ...['action', 'browserId', 'liveURLId', 'targetId', 'interactable'],
        ...['timeout', 'quality', 'type', 'instructions'],
      );
      expect(basicLiveURLInputSchema.properties).to.deep.include({
        action: {
          type: 'string',
          enum: ['create', 'status', 'close', 'pages'],
        },
      });
      expect(basicLiveURLInputSchema.properties!.instructions).to.have.property(
        'type',
        'string',
      );
    });

    it('refuses the inline handoff and lets the server refuse options', async () => {
      report({ ...basic, ...live });
      for (const action of ['handoff', 'handoff_status'] as const) {
        await assert.rejects(tool().execute({ action }, mockContext), {
          message: `Action "${action}" is not available on this endpoint. Run the browserless_agent liveURL command and give the person its link.`,
        });
      }
      sinon.assert.notCalled(fetchStub);

      const refusal = '"steps" is not available in open source Browserless.';
      fetchStub.callsFake(async () => new Response(refusal, { status: 400 }));
      await assert.rejects(
        tool().execute(
          { action: 'create', browserId: 'x', steps: ['a'] },
          mockContext,
        ),
        (error: Error) => error.message.includes(refusal),
      );
      expect(JSON.parse(fetchStub.lastCall.args[1].body)).to.deep.equal({
        steps: ['a'],
      });
    });
  });

  for (const [transport, complianceMode, fullHttp] of [
    ['httpStream', false, true],
    ['stdio', false, false],
    ['httpStream', true, false],
  ] as const) {
    it(`scopes the external handoff advice: ${transport}, compliance ${complianceMode}`, () => {
      const { description } = tool(0, { transport, complianceMode });
      expect(
        description?.includes(
          'do not call handoff: run the browserless_agent liveURL command',
        ),
      ).to.equal(fullHttp);
      expect(description).not.to.include(
        'For MCP Apps, use action handoff with the existing agent sessionId',
      );
    });
  }

  for (const [input, error, action] of [
    [
      { action: 'handoff', sessionId: 's:x' },
      /Inline handoff requires/,
      'handoff',
    ],
    [{ action: 'create' }, /browserId is required/, 'create'],
    [{ action: 'bogus' }, /Invalid option/, undefined],
  ] as const) {
    it(`records only a recognized action when ${input.action} fails`, async () => {
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      await assert.rejects(
        tool(0, {}, analytics).execute(input, mockContext),
        error,
      );
      sinon.assert.calledOnce(fire);
      expect(fire.firstCall.args[1]).to.equal('browserless_live_url');
      const props = fire.firstCall.args[2];
      expect(props).to.have.property('success', false);
      if (action) expect(props).to.have.property('action', action);
      else expect(props).not.to.have.property('action');
    });
  }

  it('still records the action on success', async () => {
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    fetchStub.resolves(jsonResponse(state));
    await tool(0, {}, analytics).execute(
      { action: 'status', ...params },
      mockContext,
    );
    sinon.assert.calledOnce(fire);
    expect(fire.firstCall.args[2]).to.include({
      success: true,
      action: 'status',
    });
  });

  it('forwards all create options, preserving false, and returns IDs', async () => {
    const response = { liveURL: 'https://example.com/live', liveURLId: 'id' };
    fetchStub.resolves(jsonResponse(response));
    const options = {
      interactable: false,
      timeout: 5000,
      quality: 100,
      type: 'png' as const,
      resizable: false,
      showBrowserInterface: false,
      instructions: 'Verify.',
      targetId: 'tab-123',
      mode: 'tab' as const,
      instructionsTitle: 'Verification',
      steps: ['Enter code'],
      currentStep: 1,
      doneLabel: 'Continue',
      failLabel: 'Help',
      requesterName: 'Support',
      instructionsFormat: 'markdown' as const,
    };
    const result = await tool().execute(
      { action: 'create', ...params, ...options, mint: true },
      mockContext,
    );
    const [url, init] = fetchStub.firstCall.args;
    expect(url).to.equal(path + '?token=test-token');
    expect(init.method).to.equal('POST');
    expect(JSON.parse(init.body)).to.deep.equal(options);
    expect(JSON.parse((result as any).content[0].text)).to.deep.equal(response);
  });

  it('forwards structured cards and steps-only cards', async () => {
    for (const instructions of [
      {
        layout: 'panel' as const,
        format: 'markdown' as const,
        title: 'Verify',
        summary: '**Sign in**',
        steps: ['Enter code'],
        currentStep: 1,
      },
      { steps: ['Enter code'] },
    ]) {
      fetchStub.resolves(jsonResponse({ liveURL: 'url', liveURLId: 'id' }));
      await tool().execute(
        {
          action: 'create',
          browserId: params.browserId,
          instructions,
          doneLabel: 'Continue',
        },
        mockContext,
      );
      expect(JSON.parse(fetchStub.lastCall.args[1].body)).to.deep.equal({
        instructions,
        doneLabel: 'Continue',
      });
    }
  });

  it('validates rich card limits for both input forms', () => {
    const valid = {
      instructions: 'x',
      instructionsTitle: 'x'.repeat(80),
      steps: Array(10).fill('x'.repeat(300)),
      currentStep: 10,
      doneLabel: 'x'.repeat(40),
      failLabel: 'x'.repeat(40),
      requesterName: 'x'.repeat(60),
      instructionsFormat: 'markdown',
    };
    expect(
      LiveURLParamsSchema.safeParse({ action: 'create', ...params, ...valid })
        .success,
    ).to.equal(true);
    for (const options of [
      { instructionsTitle: 'x'.repeat(81) },
      { steps: Array(11).fill('x') },
      { steps: ['x'.repeat(301)] },
      { steps: [' '] },
      { currentStep: 0 },
      { currentStep: 1.5 },
      { doneLabel: 'x'.repeat(41) },
      { failLabel: 'x'.repeat(41) },
      { requesterName: 'x'.repeat(61) },
      { instructionsFormat: 'html' },
      { instructions: { title: 'x'.repeat(81) } },
      { instructions: { steps: ['x'.repeat(301)] } },
      { instructions: { steps: [''] } },
      { instructions: { currentStep: 0 } },
      { instructions: { layout: 'other' } },
      { instructions: { format: 'html' } },
    ]) {
      expect(
        LiveURLParamsSchema.safeParse({
          action: 'create',
          ...params,
          ...options,
        }).success,
        JSON.stringify(options),
      ).to.equal(false);
    }
  });

  it('leaves defaults to server', async () => {
    fetchStub.resolves(jsonResponse({ liveURL: 'url', liveURLId: 'id' }));
    await tool().execute(
      { action: 'create', browserId: params.browserId },
      mockContext,
    );
    expect(JSON.parse(fetchStub.firstCall.args[1].body)).to.deep.equal({});
  });

  it('lists pages without a liveURLId or mint query in one GET', async () => {
    const response = {
      pages: [
        {
          targetId: 'tab',
          url: 'about:blank',
          title: '',
          active: true,
          browserContextId: 'context',
        },
      ],
    };
    fetchStub.resolves(jsonResponse(response));
    const result = await tool().execute(
      { action: 'pages', browserId: params.browserId },
      mockContext,
    );
    expect(fetchStub.calledOnce).to.be.true;
    expect(fetchStub.firstCall.args[0]).to.equal(
      'https://api.example.com/browser/browser%2F123/pages?token=test-token',
    );
    expect(fetchStub.firstCall.args[1].method).to.equal('GET');
    expect(fetchStub.firstCall.args[1].body).to.equal(undefined);
    expect(JSON.parse((result as any).content[0].text)).to.deep.equal(response);
  });

  it('never retries bulk minting on 503', async () => {
    fetchStub.resolves(new Response('Unavailable', { status: 503 }));
    try {
      await tool(2).execute(
        { action: 'pages', browserId: params.browserId, mint: true },
        mockContext,
      );
      expect.fail('Expected error');
    } catch (error) {
      expect((error as Error).message).to.include('503');
    }
    expect(fetchStub.calledOnce).to.be.true;
    expect(fetchStub.firstCall.args[0]).to.equal(
      'https://api.example.com/browser/browser%2F123/pages?token=test-token&mint=true',
    );
  });

  it('retries plain page listing on 503', async () => {
    // Keep native microtasks for Response.text() on Node 26; only advance retry timers.
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    fetchStub
      .onFirstCall()
      .resolves(new Response('Unavailable', { status: 503 }));
    fetchStub.onSecondCall().resolves(jsonResponse({ pages: [] }));
    const pending = tool(1).execute(
      { action: 'pages', browserId: params.browserId },
      mockContext,
    );
    await clock.tickAsync(1000);
    const result = await pending;
    expect(fetchStub.calledTwice).to.be.true;
    expect(JSON.parse((result as any).content[0].text)).to.deep.equal({
      pages: [],
    });
  });

  it('rejects full mode and blank target IDs before fetching', async () => {
    for (const options of [{ mode: 'full' }, { targetId: '   ' }]) {
      try {
        await tool().execute(
          { action: 'create', browserId: 'b', ...options } as any,
          mockContext,
        );
        expect.fail('Expected error');
      } catch (error) {
        expect((error as Error).message).to.match(/mode|targetId/);
      }
    }
    expect(fetchStub.called).to.be.false;
    expect(
      LiveURLParamsSchema.parse({
        action: 'create',
        browserId: 'b',
        targetId: ' tab ',
        mode: 'follow',
      }),
    ).to.include({ targetId: 'tab', mode: 'follow' });
  });

  it('keeps tab options as top-level primitive JSON schema properties', () => {
    const schema = z.toJSONSchema(LiveURLParamsSchema) as {
      properties: Record<string, { type: string; enum?: string[] }>;
    };
    for (const name of ['action', 'targetId', 'mode', 'mint']) {
      const property = schema.properties[name];
      expect(JSON.stringify(property)).not.to.match(
        /"(?:anyOf|oneOf|allOf|\$ref)"/,
      );
      expect(property.type).to.equal(name === 'mint' ? 'boolean' : 'string');
    }
    expect(schema.properties!.mode.enum).to.deep.equal(['follow', 'tab']);
    expect(schema.properties!.action.enum).to.include('pages');
  });

  it('defaults instructions only for interactive creates and preserves opt-outs', async () => {
    fetchStub.callsFake(async () =>
      jsonResponse({ liveURL: 'url', liveURLId: 'id' }),
    );
    for (const options of [
      { interactable: true },
      { interactable: true, doneLabel: 'Continue' },
      { interactable: false },
      { interactable: true, instructions: '' },
      { interactable: true, instructions: '   ' },
      { interactable: true, instructions: 'Sign in, then click Done.' },
      { interactable: true, instructions: { steps: ['Enter code'] } },
    ]) {
      await tool().execute(
        { action: 'create', browserId: params.browserId, ...options },
        mockContext,
      );
      expect(JSON.parse(fetchStub.lastCall.args[1].body)).to.deep.equal({
        ...options,
        ...(options.interactable && options.instructions === undefined
          ? {
              instructions:
                'Complete the step shown on screen, then use the completion button.',
            }
          : {}),
      });
    }
  });

  it('GETs encoded IDs and returns every status field, including ended links', async () => {
    for (const status of ['open', 'expired', 'closed']) {
      const response = {
        ...state,
        status,
        reason:
          status === 'open'
            ? null
            : status === 'expired'
              ? 'timeout'
              : 'closed',
      };
      fetchStub.resolves(jsonResponse(response));
      const result = await tool().execute(
        { action: 'status', ...params },
        mockContext,
      );
      expect(JSON.parse((result as any).content[0].text)).to.deep.equal(
        response,
      );
      expect(fetchStub.lastCall.args[0]).to.equal(
        path + '/live%3F123?token=test-token',
      );
      expect(fetchStub.lastCall.args[1].method).to.equal('GET');
      expect(fetchStub.lastCall.args[1].body).to.equal(undefined);
    }
  });

  it('DELETE handles 204 without parsing JSON', async () => {
    fetchStub.resolves(new Response(null, { status: 204 }));
    const result = await tool().execute(
      { action: 'close', ...params },
      mockContext,
    );
    expect(fetchStub.firstCall.args[0]).to.equal(
      path + '/live%3F123?token=test-token',
    );
    expect(fetchStub.firstCall.args[1].method).to.equal('DELETE');
    expect(JSON.parse((result as any).content[0].text)).to.deep.equal({
      closed: true,
    });
  });

  it('uses session token and approved host override', async () => {
    fetchStub.resolves(jsonResponse(state));
    await tool().execute(
      { action: 'status', ...params },
      {
        ...mockContext,
        session: {
          token: 'session-token',
          apiUrl: 'https://production-lon.browserless.io',
        },
      },
    );
    expect(fetchStub.firstCall.args[0]).to.equal(
      'https://production-lon.browserless.io/browser/browser%2F123/live/live%3F123?token=session-token',
    );
  });

  it('rejects missing IDs and incompatible PNG quality before fetching', async () => {
    for (const input of [
      { action: 'pages' },
      { action: 'create' },
      { action: 'status' },
      { action: 'close' },
      { action: 'status', browserId: 'b' },
      { action: 'close', browserId: 'b' },
      { action: 'create', browserId: 'b', type: 'png', quality: 70 },
    ]) {
      try {
        await tool().execute(input as any, mockContext);
        expect.fail('Expected error');
      } catch (error) {
        expect((error as Error).message).to.match(/browserId|liveURLId|PNG/);
      }
    }
    expect(fetchStub.called).to.be.false;
    for (const options of [
      { timeout: 0 },
      { timeout: 1.5 },
      { quality: 0 },
      { quality: 101 },
      { type: 'gif' },
      { interactable: 'yes' },
    ]) {
      expect(
        LiveURLParamsSchema.safeParse({
          action: 'create',
          browserId: 'b',
          ...options,
        }).success,
      ).to.be.false;
    }
  });

  it('retries transient status failures', async () => {
    // Keep native microtasks for Response.text() on Node 26; only advance retry timers.
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    fetchStub
      .onFirstCall()
      .resolves(new Response('Temporary failure', { status: 500 }));
    fetchStub.onSecondCall().resolves(jsonResponse(state));
    const pending = tool(1).execute(
      { action: 'status', ...params },
      mockContext,
    );
    await clock.tickAsync(1000);
    await pending;
    expect(fetchStub.calledTwice).to.be.true;
  });

  it('surfaces API failures and never retries mutations or 4xx', async () => {
    for (const action of ['create', 'close', 'status'] as const) {
      for (const status of action === 'status'
        ? [400, 401, 404]
        : [400, 401, 404, 500]) {
        fetchStub.resetHistory();
        fetchStub.callsFake(async () => new Response('Denied', { status }));
        try {
          await tool(2).execute({ action, ...params }, mockContext);
          expect.fail('Expected error');
        } catch (error) {
          expect((error as Error).message).to.include(String(status));
        }
        expect(fetchStub.calledOnce).to.be.true;
      }
    }
  });
});
