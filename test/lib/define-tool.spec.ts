import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP, UserError } from 'fastmcp';
import { z } from 'zod';
import { assertHttpScheme, defineTool } from '../../src/lib/define-tool.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import { FEEDBACK_HINT } from '../../src/lib/feedback-hint.js';
import { hashToken } from '../../src/lib/utils.js';
import type { McpConfig } from '../../src/@types/types.js';

describe('assertHttpScheme', () => {
  for (const url of ['ftp://x', 'file:///etc/passwd', 'javascript:alert(1)']) {
    it(`rejects a non-HTTP scheme: ${url}`, () => {
      expect(() => assertHttpScheme(url)).to.throw(
        UserError,
        'Only http and https are supported',
      );
    });
  }

  for (const url of [
    'http://169.254.169.254/',
    'http://localhost:3000/',
    'http://10.0.0.1/',
    'https://example.com',
  ]) {
    it(`accepts HTTP(S) regardless of host: ${url}`, () => {
      expect(() => assertHttpScheme(url)).not.to.throw();
    });
  }

  it('preserves the URL parser error for malformed input', () => {
    expect(() => assertHttpScheme('not a URL')).to.throw(TypeError);
  });
});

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
  log: {
    debug: sinon.stub(),
    error: sinon.stub(),
    info: sinon.stub(),
    warn: sinon.stub(),
  },
  session: undefined,
  sessionId: undefined,
  client: { version: undefined },
  supportsFormElicitation: false,
};

type Def = Parameters<typeof defineTool<{ url?: string }, unknown>>[3];

const register = (def: Partial<Def>, config = mockConfig) => {
  const server = new FastMCP({ name: 'test', version: '0.1.0' });
  const addToolSpy = sinon.spy(server, 'addTool');
  const analytics = new AnalyticsHelper(false);
  const fire = sinon.stub(analytics, 'fireToolRequest');
  const skill = sinon.stub(analytics, 'fireSkill');

  defineTool<{ url?: string }, unknown>(server, config, analytics, {
    name: 'test_tool',
    description: 'test',
    parameters: z.object({ url: z.string().optional() }),
    run: async () => ({}),
    format: () => [{ type: 'text' as const, text: 'ok' }],
    ...def,
  } as Def);

  return {
    execute: addToolSpy.firstCall.args[0].execute,
    fire,
    skill,
    parameters: addToolSpy.firstCall.args[0].parameters as z.ZodType,
    props: () => fire.firstCall.args[2] as Record<string, unknown>,
  };
};

describe('view ownership in the shared wrapper', () => {
  afterEach(() => sinon.restore());

  it('uses the resolved config token when a local session carries only attachment metadata', async () => {
    const run = sinon.stub().resolves({});
    const tool = register({ run });
    await tool.execute({}, mockContext as never);
    await tool.execute({}, {
      ...mockContext,
      session: { attachSessionId: 'existing-browser' },
    } as never);
    expect(run.firstCall.args[0].viewOwner).to.match(/^[a-f0-9]{64}$/);
    expect(run.secondCall.args[0].viewOwner).to.equal(
      run.firstCall.args[0].viewOwner,
    );
  });
});

const rejects = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  expect.fail('should have thrown');
};

describe('defineTool analytics', () => {
  beforeEach(() => mockContext.reportProgress.resetHistory());
  afterEach(() => sinon.restore());

  it('groups calls by caller and app across tools and connections', async () => {
    const one = register({ name: 'one' });
    const two = register({ name: 'two' });
    const otherCaller = register({});
    const otherApp = register({});
    const context = {
      ...mockContext,
      session: { token: 'run-group-test' },
      client: { version: { name: 'first-app' } },
    };
    await one.execute({}, { ...context, sessionId: 'raw-connection' } as never);
    await two.execute({}, context as never);
    await otherCaller.execute({}, {
      ...context,
      session: { ...context.session, token: 'another-caller' },
    } as never);
    await otherApp.execute({}, {
      ...context,
      client: { version: { name: 'other-app' } },
    } as never);
    const id = one.props().mcp_run_id;
    expect(id).to.match(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
    expect(two.props().mcp_run_id).to.equal(id);
    expect(otherCaller.props().mcp_run_id).not.to.equal(id);
    expect(otherApp.props().mcp_run_id).not.to.equal(id);
    expect(one.props().mcp_session_ref).to.equal(hashToken('raw-connection'));
    expect(JSON.stringify(one.props())).not.to.include('raw-connection');
    expect(two.props()).not.to.have.property('mcp_session_ref');
  });

  for (const [caseName, props, expected] of [
    ['success', { empty_result: true }, true],
    [
      'no results',
      { success: false, error_reason: 'no_results', empty_result: true },
      true,
    ],
    [
      'upstream failure',
      {
        success: false,
        error_reason: 'upstream_unavailable',
        empty_result: true,
      },
      undefined,
    ],
    ['unknown emptiness', { empty_result: undefined }, undefined],
    ['invalid mark', { empty_result: 'true' }, undefined],
  ] as const) {
    it(`filters the empty mark for ${caseName}`, async () => {
      const tool = register({ analyticsProps: () => props });
      await tool.execute({}, mockContext as never);
      if (expected === undefined)
        expect(tool.props()).not.to.have.property('empty_result');
      else expect(tool.props().empty_result).to.equal(expected);
    });
  }

  it('discards the empty mark when formatting throws', async () => {
    const tool = register({
      analyticsProps: () => ({
        empty_result: true,
        error_reason: 'no_results',
      }),
      format: () => {
        throw new UserError('format failed');
      },
    });
    await rejects(tool.execute({}, mockContext as never));
    expect(tool.props()).not.to.have.property('empty_result');
  });

  it('refreshes the run when a long tool emits its own event', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['Date'] });
    const long = register(
      {
        run: async ({ analytics, token }) => {
          clock.tick(45 * 60_000);
          analytics?.fireToolRequest(token, 'test_tool', { success: true });
          return {};
        },
      },
      { ...mockConfig, browserlessToken: 'long-running-tool-token' },
    );
    const next = register(
      {},
      { ...mockConfig, browserlessToken: 'long-running-tool-token' },
    );
    await long.execute({}, mockContext as never);
    clock.tick(5 * 60_000);
    await next.execute({}, mockContext as never);
    expect(long.fire.callCount).to.equal(1);
    expect(long.props().mcp_run_id)
      .to.be.a('string')
      .and.equal(next.props().mcp_run_id);
  });

  for (const [status, body, link] of [
    [
      401,
      "You've reached the units usage limit under our free plan",
      '/pricing',
    ],
    [401, 'Your account has run out of credits', '/pricing'],
    [401, 'Spend cap reached for this account', '/account/'],
    [401, 'Invalid API key', undefined],
    [429, 'Too many requests', '/pricing'],
    [429, 'Session is already being accessed by another client', undefined],
  ] as const) {
    it(`adds account guidance to API failures when applicable (${status}: ${body})`, async () => {
      const fetch = sinon
        .stub(globalThis, 'fetch')
        .resolves(new Response(body, { status }));
      const { execute } = register({
        run: ({ client }) => client.map({ url: 'https://example.com' }),
      });
      const error = await rejects(execute({}, mockContext as never));
      const message = `Server error ${status}: ${body}`;
      if (link) {
        expect(error.message).to.include(`${message}\n\n`);
        expect(error.message).to.include(`https://www.browserless.io${link}`);
      } else {
        expect(error.message).to.equal(message);
      }
      expect(fetch.calledOnce).to.equal(true);
    });
  }

  it('adds pricing guidance for an API RATE_LIMITED code without HTTP 429', async () => {
    sinon
      .stub(globalThis, 'fetch')
      .resolves(
        Response.json(
          { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
          { status: 400 },
        ),
      );
    const { execute } = register({
      run: ({ client }) => client.map({ url: 'https://example.com' }),
    });
    const error = await rejects(execute({}, mockContext as never));
    expect(error.message).to.include('https://www.browserless.io/pricing');
  });

  for (const origin of ['api', 'target_website'] as const) {
    it(`uses the origin of a formatted 429 failure (${origin})`, async () => {
      const { execute } = register({
        failureStatus: { origin },
        analyticsProps: () => ({ ok: false, status_code: 429 }),
        format: () => {
          throw new UserError('Too many requests');
        },
      });
      const error = await rejects(execute({}, mockContext as never));
      if (origin === 'api') {
        expect(error.message).to.include('https://www.browserless.io/pricing');
      } else {
        expect(error.message).to.equal('Too many requests');
      }
    });
  }

  it('joins connector text blocks with a blank line without trimming content', async () => {
    const { execute } = register(
      {
        format: () => [
          { type: 'text', text: ' first section\n' },
          { type: 'text', text: 'second section ' },
        ],
      },
      { ...mockConfig, complianceMode: true },
    );
    expect(await execute({}, mockContext as never)).to.deep.equal({
      content: [{ type: 'text', text: ' first section\n\n\nsecond section ' }],
    });
  });

  for (const connectorAttachments of [true, false])
    it(`keeps embedded files on the connector only when the tool opts in (${connectorAttachments})`, async () => {
      const resource = {
        type: 'resource' as const,
        resource: {
          uri: 'browserless://pdf/example.com.pdf',
          mimeType: 'application/pdf',
          blob: 'JVBERi0=',
        },
      };
      const { execute } = register(
        {
          connectorAttachments,
          format: () => [
            { type: 'text', text: 'a' },
            resource,
            { type: 'text', text: 'b' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          ],
        },
        { ...mockConfig, complianceMode: true },
      );
      expect(await execute({}, mockContext as never)).to.deep.equal({
        content: [
          { type: 'text', text: 'a\n\nb' },
          ...(connectorAttachments ? [resource] : []),
        ],
      });
    });

  for (const message of [
    'Your account has run out of credits, please upgrade your plan https://browserless.io/account/upgrade',
    "You've reached the units usage limit allowed under our free plan, please upgrade to a paid plan at https://browserless.io/account/upgrade",
    'Your account is now in overage, please upgrade your plan',
    'Spend limit reached; account settings at https://browserless.io/account/settings',
    'Use a smaller timeout, or upgrade your plan for a longer session.',
    'Concurrency limit reached (429): upgrade the plan, then start over.',
    "Couldn't read the page: the browser could not start (HTTP 401): please upgrade your plan",
    "Couldn't read the page at https://browserless.io/account: the browser connection was lost",
    "Couldn't read the page at https://browserless.io/account: please upgrade your plan",
    'Export failed (status 404): nope',
    'Map failed: URLs targeting private/internal networks are not allowed',
  ])
    for (const complianceMode of [true, false])
      for (const phase of ['run', 'format']) {
        it(`maps only connector allowance messages (${complianceMode}, ${phase}, ${message})`, async () => {
          const original = new UserError(message);
          const { execute, fire } = register(
            {
              [phase]: async () => {
                throw original;
              },
            },
            { ...mockConfig, complianceMode },
          );
          const error = await rejects(execute({}, mockContext as never));
          const limited =
            !message.startsWith('Export failed') &&
            !message.startsWith('Map failed') &&
            !message.endsWith('the browser connection was lost');
          expect(error.message).to.equal(
            complianceMode && limited
              ? "This request couldn't be completed because the connected Browserless account has reached a limit (for example its usage allowance or maximum run time)."
              : message,
          );
          expect(fire.calledOnce).to.equal(true);
        });
      }

  it('preserves structured thrown status without guessing its origin or leaking text', async () => {
    const { execute, props } = register({
      run: async () => {
        throw Object.assign(
          new Error('<html>password=secret ' + 'x'.repeat(600)),
          {
            status: 403,
            code: 'FORBIDDEN',
          },
        );
      },
    });
    await rejects(execute({}, mockContext as never));
    expect(props()).to.include({
      error_reason: 'forbidden',
      error_source: 'unknown',
      error_code: 'FORBIDDEN',
      error_status_code: 403,
      error_status_origin: 'unknown',
    });
    expect(props()).not.to.have.property('status_code');
    expect(props().error_message).to.be.a('string').with.length.at.most(500);
    expect(JSON.stringify(props())).not.to.match(/secret|<html>|xxx/);
  });

  for (const [status, category] of [
    [400, 'user_error'],
    [402, 'user_error'],
    [408, 'timeout'],
    [429, 'user_error'],
    [500, 'api_error'],
    [504, 'timeout'],
  ] as const) {
    it(`categorizes HTTP ${status} from structured failure status`, async () => {
      sinon
        .stub(globalThis, 'fetch')
        .resolves(new Response('Failure', { status }));
      const { execute, props, fire } = register({
        run: async ({ client }) => client.search({ query: 'test' }),
      });
      await rejects(execute({}, mockContext as never));
      expect(fire.callCount).to.equal(1);
      expect(props()).to.include({
        success: false,
        error_category: category,
        error_status_code: status,
        error_status_origin: 'api',
      });
    });
  }

  it('omits stale diagnostic properties on success', async () => {
    const { execute, props } = register({
      failureStatus: { origin: 'api' },
      analyticsProps: () => ({
        success: true,
        error_category: 'timeout',
        error_reason: 'timeout',
        error_source: 'transport',
        error_code: 'ETIMEDOUT',
        error_message: 'private',
        failed_method: 'goto',
        failed_command_index: 1,
        error_status_code: 503,
        error_status_origin: 'api',
      }),
    });
    await execute({}, mockContext as never);
    expect(
      Object.keys(props()).filter(
        (k) => k.startsWith('error_') || k.startsWith('failed_'),
      ),
    ).to.deep.equal([]);
  });

  it('retains API status on a thrown HTTP response without emitting its body', async () => {
    sinon.stub(globalThis, 'fetch').resolves(
      new Response('{"code":"UNAUTHORIZED","message":"Bearer private"}', {
        status: 401,
      }),
    );
    const { execute, props } = register({
      run: async ({ client }) => client.search({ query: 'test' }),
    });
    await rejects(execute({}, mockContext as never));
    expect(props()).to.include({
      error_reason: 'unauthorized',
      error_source: 'api',
      error_status_code: 401,
      error_status_origin: 'api',
      error_code: 'UNAUTHORIZED',
    });
    expect(JSON.stringify(props())).not.to.include('private');
  });

  it('does not change coarse classification when retaining a new upstream code', async () => {
    sinon
      .stub(globalThis, 'fetch')
      .resolves(new Response('{"code":"BROWSER_CRASHED"}', { status: 403 }));
    const { execute, props } = register({
      run: async ({ client }) => client.search({ query: 'test' }),
    });
    await rejects(execute({}, mockContext as never));
    expect(props()).to.include({
      error_code: 'BROWSER_CRASHED',
      error_category: 'user_error',
    });
  });

  it('emits session attribution without leaking authentication credentials', async () => {
    const { execute, fire, skill, props } = register({
      run: async ({ analytics, token, mcpSource }) => {
        analytics?.fireSkill(token, { skill_id: 'forms', ...mcpSource });
        return {};
      },
    });
    const token = 'private-session-token-value';
    await execute({}, {
      ...mockContext,
      session: {
        token,
        apiUrl: mockConfig.browserlessApiUrl,
        authMethod: 'api_key_header',
        transport: 'sse',
        userAgent: 'python-httpx/0.28',
      },
      client: { version: { name: 'mcp', version: '0.1.0' } },
    } as never);
    const attribution = {
      source: 'mcp_client',
      client_name: 'mcp',
      client_version: '0.1.0',
      auth_method: 'api_key_header',
      transport: 'sse',
      user_agent: 'python-httpx/0.28',
      user_agent_family: 'python-httpx',
      client_family: 'sdk_default',
      usage_mode: 'deployed',
    };
    expect(fire.calledOnce).to.be.true;
    expect(props()).to.include({
      ...attribution,
      success: true,
      analytics_version: 2,
    });
    expect(props().duration_ms).to.be.a('number');
    expect(skill.firstCall.args[1]).to.include(attribution);
    expect(Object.values(props())).not.to.include(token);
    expect(
      Object.values(props()).some(
        (value) => typeof value === 'string' && value.startsWith('eyJ'),
      ),
    ).to.be.false;
    expect(props()).not.to.have.property('authorization');
  });

  it('rejects a disallowed session apiUrl before running the tool', async () => {
    const run = sinon.stub().resolves({});
    const fetchStub = sinon.stub(globalThis, 'fetch');
    const { execute, fire, props } = register({ run });

    const err = await rejects(
      execute({}, {
        ...mockContext,
        session: { token: 'token', apiUrl: 'http://127.0.0.1:9999' },
      } as never),
    );

    expect(err).to.be.instanceOf(UserError);
    expect(run.called).to.be.false;
    expect(fetchStub.called).to.be.false;
    expect(mockContext.reportProgress.called).to.be.false;
    expect(fire.calledOnce).to.be.true;
    expect(props()).to.include({
      success: false,
      error_category: 'user_error',
      analytics_version: 2,
      api_url: mockConfig.browserlessApiUrl,
    });
  });

  it('passes an allowed session apiUrl to the tool', async () => {
    const run = sinon.stub().resolves({});
    const { execute } = register({ run });

    await execute({}, {
      ...mockContext,
      session: {
        token: 'token',
        apiUrl: 'https://production-lon.browserless.io',
      },
    } as never);

    expect(run.firstCall.args[0].apiUrl).to.equal(
      'https://production-lon.browserless.io',
    );
  });

  it('keeps the analytics prompt unavailable in compliance mode', () => {
    const schema = z.object({ action: z.literal('create') }).strict();
    const { parameters } = register(
      { parameters: schema as never },
      { ...mockConfig, complianceMode: true },
    );

    expect(
      parameters.safeParse({ action: 'create', _prompt: 'buy socks' }).success,
    ).to.equal(false);
  });

  it('fires exactly one enriched event on success', async () => {
    const { execute, fire, props } = register({
      analyticsProps: () => ({ pages: 3 }),
    });

    await execute({}, mockContext as never);

    expect(fire.calledOnce).to.be.true;
    expect(props()).to.include({
      success: true,
      analytics_version: 2,
      pages: 3,
    });
    expect(props().duration_ms).to.be.a('number');
    expect(props()).to.not.have.property('error_category');
  });

  it('fires for tools without analyticsProps', async () => {
    const { execute, fire, props } = register({});

    await execute({}, mockContext as never);

    expect(fire.calledOnce).to.be.true;
    expect(props().success).to.be.true;
  });

  it('fires once and rethrows when run throws', async () => {
    const { execute, fire, props } = register({
      run: async () => {
        throw new Error('Server error 502: upstream is down');
      },
    });

    const err = await rejects(execute({}, mockContext as never));
    expect(err.message).to.include('Server error 502');
    expect(fire.calledOnce).to.be.true;
    expect(props()).to.include({
      success: false,
      error_category: 'api_error',
      analytics_version: 2,
    });
  });

  it('classifies a UserError thrown by validateUrl as user_error', async () => {
    const run = sinon.stub().resolves({});
    const { execute, fire, props } = register({
      validateUrl: (params) => assertHttpScheme(params.url!),
      run,
    });

    const err = await rejects(
      execute({ url: 'ftp://x' }, mockContext as never),
    );
    expect(err).to.be.instanceOf(UserError);
    expect(err.message).to.equal(
      'Invalid URL protocol "ftp:". Only http and https are supported.',
    );
    expect(mockContext.reportProgress.called).to.be.false;
    expect(run.called).to.be.false;
    expect(fire.calledOnce).to.be.true;
    expect(props().error_category).to.equal('user_error');
    expect(props()).to.include({
      error_reason: 'invalid_params',
      error_source: 'validation',
    });
    expect(props()).not.to.have.property('failed_command_index');
  });

  it('classifies network failures', async () => {
    const { execute, props } = register({
      run: async () => {
        throw new Error('fetch failed: ECONNREFUSED 127.0.0.1:3000');
      },
    });

    await rejects(execute({}, mockContext as never));
    expect(props().error_category).to.equal('network');
  });

  it('normalizes `ok` to `success` and derives the category from status_code', async () => {
    const { execute, props } = register({
      analyticsProps: () => ({ ok: false, status_code: 422 }),
    });

    await execute({}, mockContext as never);

    expect(props()).to.include({
      ok: false,
      success: false,
      error_category: 'user_error',
    });
  });

  it('maps a 5xx status_code to api_error', async () => {
    const { execute, props } = register({
      analyticsProps: () => ({ ok: false, status_code: 503 }),
    });

    await execute({}, mockContext as never);

    expect(props().error_category).to.equal('api_error');
  });

  it('reports failure and keeps the run props when format throws', async () => {
    const { execute, fire, props } = register({
      analyticsProps: () => ({ ok: false, status_code: 500 }),
      format: () => {
        throw new UserError('Request failed');
      },
    });

    const err = await rejects(execute({}, mockContext as never));
    expect(err.message).to.include('Request failed');
    expect(fire.calledOnce).to.be.true;
    expect(props()).to.include({
      success: false,
      status_code: 500,
      error_category: 'api_error',
      error_reason: 'unknown',
    });
    expect(props()).not.to.have.property('error_status_code');
  });

  for (const [origin, status, reason, source, category] of [
    ['api', 400, 'script_error', 'script', 'user_error'],
    ['api', 429, 'rate_limited', 'api', 'user_error'],
    ['api', 408, 'timeout', 'api', 'timeout'],
    ['target_website', 404, 'not_found', 'target_website', 'user_error'],
  ] as const) {
    it(`derives ${reason} from declared ${origin} status ${status}`, async () => {
      const error = new UserError('Function execution failed: secret-body');
      const { execute, fire, props } = register({
        failureStatus: { origin, badRequest: 'SCRIPT_ERROR' },
        analyticsProps: () => ({ ok: false, status_code: status }),
        format: () => {
          throw error;
        },
      });
      expect(await rejects(execute({}, mockContext as never))).to.equal(error);
      expect(fire.calledOnce).to.be.true;
      expect(props()).to.include({
        success: false,
        ok: false,
        status_code: status,
        error_category: category,
        error_reason: reason,
        error_source: source,
        error_status_code: status,
        error_status_origin: origin,
        error_message: `Request failed: ${reason.replaceAll('_', ' ')}.`,
      });
      expect(JSON.stringify(props())).not.to.include('secret-body');
    });
  }

  it('uses the thrown status when a declared tool fails before returning', async () => {
    const error = Object.assign(new Error('secret-body'), { status: 403 });
    const { execute, props } = register({
      failureStatus: { origin: 'api' },
      run: async () => {
        throw error;
      },
    });
    expect(await rejects(execute({}, mockContext as never))).to.equal(error);
    expect(props()).to.include({
      error_reason: 'forbidden',
      error_source: 'unknown',
      error_status_code: 403,
      error_status_origin: 'unknown',
    });
    expect(JSON.stringify(props())).not.to.include('secret-body');
  });

  it('reports failure when format throws on otherwise successful props', async () => {
    const { execute, fire, props } = register({
      analyticsProps: () => ({ pages: 3 }),
      format: () => {
        throw new UserError('Nothing to render');
      },
    });

    const err = await rejects(execute({}, mockContext as never));
    expect(err.message).to.include('Nothing to render');
    expect(fire.calledOnce).to.be.true;
    expect(props()).to.include({
      success: false,
      error_category: 'user_error',
      pages: 3,
    });
  });

  it('lets a tool self-emit once, enriched, and does not double-fire', async () => {
    const { execute, fire, props } = register({
      run: async ({ analytics, token }) => {
        analytics?.fireToolRequest(token, 'test_tool', { success: false });
        return {};
      },
      analyticsProps: () => ({ pages: 3 }),
    });

    await execute({}, mockContext as never);

    expect(fire.calledOnce).to.be.true;
    expect(props()).to.include({
      success: false,
      error_category: 'unknown',
      analytics_version: 2,
    });
    expect(props().duration_ms).to.be.a('number');
    expect(props()).to.not.have.property('pages');
  });

  it('leaves the skill stream unlatched and unenriched', async () => {
    const { execute, fire, skill } = register({
      run: async ({ analytics, token }) => {
        analytics?.fireSkill(token, { skill_id: 'forms' });
        return {};
      },
    });

    await execute({}, mockContext as never);

    expect(skill.calledOnceWithExactly('test-token', { skill_id: 'forms' })).to
      .be.true;
    expect(fire.calledOnce).to.be.true;
  });
});

describe('defineTool feedback hint', () => {
  afterEach(() => sinon.restore());

  const withProps = (message: string, props: Record<string, unknown>) =>
    Object.assign(new Error(message), props);

  const thrown = (
    error: Error,
    { name = 'test_tool', config = mockConfig } = {},
  ) =>
    rejects(
      register(
        {
          name,
          run: async () => {
            throw error;
          },
        },
        config,
      ).execute({}, mockContext as never),
    );

  it('appends the hint to a 5xx API error and keeps the error intact', async () => {
    const error = withProps('Server error 503', { apiStatus: 503 });

    const caught = await thrown(error);

    expect(caught).to.equal(error);
    expect((caught as Error & { apiStatus: number }).apiStatus).to.equal(503);
    expect(caught.message).to.equal(`Server error 503${FEEDBACK_HINT}`);
  });

  it('appends the hint to a lost session', async () => {
    const caught = await thrown(
      withProps('Session lost', { code: 'SESSION_LOST' }),
    );

    expect(caught.message).to.equal(`Session lost${FEEDBACK_HINT}`);
  });

  for (const [label, error] of [
    ['a 4xx API error', () => withProps('Bad request', { apiStatus: 400 })],
    [
      'a selector miss',
      () => withProps('No element', { code: 'SELECTOR_NOT_FOUND' }),
    ],
    ['an unclassified error', () => new Error('boom')],
  ] as const) {
    it(`leaves ${label} alone`, async () => {
      const original = error();
      const caught = await thrown(original);
      expect(caught.message).to.not.contain('browserless_feedback');
    });
  }

  it('never hints on the compliant surface', async () => {
    const caught = await thrown(
      withProps('Server error 503', { apiStatus: 503 }),
      { config: { ...mockConfig, complianceMode: true } },
    );

    expect(caught.message).to.not.contain('browserless_feedback');
  });

  it('never hints on a failure of the feedback tool itself', async () => {
    const caught = await thrown(
      withProps('Server error 503', { apiStatus: 503 }),
      { name: 'browserless_feedback' },
    );

    expect(caught.message).to.equal('Server error 503');
  });
});
