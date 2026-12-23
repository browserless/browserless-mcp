import { expect } from 'chai';
import sinon from 'sinon';
import { FastMCP } from 'fastmcp';
import type { Content } from 'fastmcp';
import { registerStripeLinkConnectTool } from '../../src/tools/link-connect.js';
import {
  CheckoutInputSchema,
  registerStripeLinkCheckoutTool,
  StripeLinkCheckoutParamsSchema,
} from '../../src/tools/link-checkout.js';
import { registerAgentTools } from '../../src/tools/agent.js';
import { AnalyticsHelper } from '../../src/lib/analytics.js';
import type { McpConfig } from '../../src/@types/types.js';
import {
  closeSession,
  getActiveSessionByHandle,
  getOrCreateSession,
  sweepSessions,
} from '../../src/lib/agent-client.js';
import {
  AgentErrorFrame,
  makeRespondingServer,
} from '../helpers/upgrade-server.js';

const mockConfig: McpConfig = {
  browserlessToken: 'test-token',
  browserlessApiUrl: 'https://api.example.com',
  apiServerUrl: 'https://dev-api.browserless.io',
  transport: 'stdio',
  port: 8080,
  requestTimeout: 30000,
  maxRetries: 3,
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

const VALID_UNTIL = '2099-08-18T00:00:00.000Z';
const VALID_UNTIL_MS = Date.parse(VALID_UNTIL);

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

const ownerContext = {
  ...mockContext,
  session: {
    token: 'test-token',
    apiUrl: 'https://api.example.com',
    userRole: 'owner' as const,
    identityToken: 'owner-jwt',
  },
};

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const textOf = (result: unknown): string =>
  ((result as { content: Content[] }).content[0] as { text: string }).text;

const captureExecute = (
  register: (
    server: FastMCP,
    config: McpConfig,
    analytics?: AnalyticsHelper,
  ) => void,
  config = mockConfig,
  analytics?: AnalyticsHelper,
) => {
  const server = new FastMCP({ name: 'test', version: '0.1.0' });
  const addToolSpy = sinon.spy(server, 'addTool');
  register(server, config, analytics);
  return addToolSpy.firstCall.args[0].execute;
};

const captureNamedExecute = (
  register: (server: FastMCP, config: McpConfig) => void,
  name: string,
  config = mockConfig,
) => {
  const server = new FastMCP({ name: 'test', version: '0.1.0' });
  const addToolSpy = sinon.spy(server, 'addTool');
  register(server, config);
  const definition = addToolSpy
    .getCalls()
    .map((call) => call.args[0])
    .find((candidate) => candidate.name === name);
  expect(definition, `${name} was not registered`).to.exist;
  return definition!.execute;
};

describe('Stripe Link tools', () => {
  let fetchStub: sinon.SinonStub;

  beforeEach(() => {
    fetchStub = sinon.stub(globalThis, 'fetch');
    mockContext.reportProgress.resetHistory();
  });

  afterEach(() => sinon.restore());

  it('keeps status read-only and routes mutations through role-enforcing GraphQL', async () => {
    fetchStub.callsFake((url: string, init: RequestInit) => {
      if (String(url) === 'https://dev-api.browserless.io/graphql') {
        const query = JSON.parse(String(init.body)).query as string;
        const field = query.includes('disconnectStripeLink')
          ? 'disconnectStripeLink'
          : 'connectStripeLink';
        return Promise.resolve(
          jsonResponse({
            data: {
              [field]: {
                status: 'not_connected',
                instruction: 'Connect Stripe Link before checkout.',
              },
            },
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          status: 'not_connected',
          instruction: 'Connect Stripe Link before checkout.',
        }),
      );
    });
    const execute = captureExecute(registerStripeLinkConnectTool);

    await execute({ action: 'status' }, mockContext);
    await execute({ action: 'connect' }, ownerContext);
    await execute({ action: 'disconnect' }, ownerContext);

    expect(fetchStub.getCall(0).args[0]).to.include(
      '/integrations/stripe-link/status',
    );
    expect(fetchStub.getCall(0).args[1].method).to.equal('GET');
    expect(fetchStub.getCall(1).args[0]).to.equal(
      'https://dev-api.browserless.io/graphql',
    );
    expect(fetchStub.getCall(1).args[1].method).to.equal('POST');
    expect(fetchStub.getCall(1).args[1].headers.Authorization).to.equal(
      'Bearer owner-jwt',
    );
    expect(fetchStub.getCall(2).args[0]).to.equal(
      'https://dev-api.browserless.io/graphql',
    );
    expect(fetchStub.getCall(2).args[1].method).to.equal('POST');
  });

  it('returns only the connection contract fields', async () => {
    fetchStub.resolves(
      jsonResponse({
        data: {
          connectStripeLink: {
            status: 'not_connected',
            authorizationUrl: ' https://CONNECT.stripe.com:443/setup/abc ',
            instruction: 'Connect the wallet.',
            secret: 'must-not-leak',
          },
        },
      }),
    );
    const execute = captureExecute(registerStripeLinkConnectTool);

    const result = await execute({ action: 'connect' }, ownerContext);
    const text = textOf(result);
    expect(text).to.include('authorization_url');
    expect(JSON.parse(text).authorization_url).to.equal(
      'https://connect.stripe.com/setup/abc',
    );
    expect(text).to.not.include('must-not-leak');
  });

  it('denies viewer and roleless wallet mutations but allows status, owner, and admin', async () => {
    fetchStub.callsFake((url: string, init: RequestInit) => {
      if (String(url) === 'https://dev-api.browserless.io/graphql') {
        const query = JSON.parse(String(init.body)).query as string;
        const field = query.includes('disconnectStripeLink')
          ? 'disconnectStripeLink'
          : 'connectStripeLink';
        return Promise.resolve(
          jsonResponse({
            data: {
              [field]: {
                status: 'not_connected',
                instruction: 'Connect the wallet.',
              },
            },
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          status: 'not_connected',
          instruction: 'Connect the wallet.',
        }),
      );
    });
    const execute = captureExecute(registerStripeLinkConnectTool);
    const context = (userRole: 'owner' | 'admin' | 'viewer') => ({
      ...mockContext,
      session: {
        token: 'test-token',
        apiUrl: 'https://api.example.com',
        userRole,
        identityToken: `${userRole}-jwt`,
      },
    });
    await execute({ action: 'status' }, context('viewer'));
    for (const action of ['connect', 'disconnect'] as const) {
      try {
        await execute({ action }, context('viewer'));
        expect.fail('expected viewer mutation to fail');
      } catch (error) {
        expect((error as Error).message).to.include('owners and admins');
      }
      try {
        await execute({ action }, mockContext);
        expect.fail('expected roleless mutation to fail');
      } catch (error) {
        expect((error as Error).message).to.include('OAuth-authenticated');
      }
    }
    await execute({ action: 'connect' }, context('owner'));
    await execute({ action: 'disconnect' }, context('admin'));
    expect(fetchStub.callCount).to.equal(3);
  });

  for (const [label, connectStripeLink] of [
    [
      'a missing instruction',
      {
        status: 'not_connected',
        authorizationUrl: 'https://app.link.com/approve/abc',
      },
    ],
    [
      'a credential-bearing redirect URL',
      {
        status: 'not_connected',
        authorizationUrl: 'https://user@app.link.com/approve/abc',
        instruction: 'Approve the wallet.',
      },
    ],
  ] as const) {
    it(`rejects ${label}`, async () => {
      const execute = captureExecute(registerStripeLinkConnectTool);
      fetchStub.resolves(jsonResponse({ data: { connectStripeLink } }));

      try {
        await execute({ action: 'connect' }, ownerContext);
        expect.fail('expected an invalid Stripe Link response');
      } catch (error) {
        expect((error as Error).message).to.match(/Stripe Link|untrusted/);
      }
    });
  }

  it('rejects an untrusted account API before sending the identity token', async () => {
    const execute = captureExecute(registerStripeLinkConnectTool, {
      ...mockConfig,
      apiServerUrl: 'https://attacker.example',
    });

    try {
      await execute({ action: 'connect' }, ownerContext);
      expect.fail('expected the account API configuration to fail');
    } catch (error) {
      expect((error as Error).message).to.include('not configured correctly');
    }
    expect(fetchStub.called).to.be.false;
  });

  it('rejects a mismatched cart total before checkout is called', async () => {
    const input = {
      action: 'create' as const,
      browser_session_handle: 's:checkout-session',
      merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
      amount_minor: 1200,
      currency: 'usd' as const,
      cart: [{ name: 'Item', quantity: 2, unit_amount_minor: 500 }],
      selectors: {
        number: 'input[name=cardnumber]',
        expiry: 'input[name=exp-date]',
        cvc: 'input[name=cvc]',
      },
    };
    expect(CheckoutInputSchema.safeParse(input).success).to.be.false;

    const execute = captureExecute(registerStripeLinkCheckoutTool);
    try {
      await execute(input, mockContext);
      expect.fail('expected checkout total validation to fail');
    } catch (error) {
      expect((error as Error).message).to.include(
        'amount_minor must equal the sum',
      );
    }
    expect(fetchStub.called).to.be.false;
  });

  it('accepts billing address selectors (line1/line2/city) for card checkouts', () => {
    const input = {
      action: 'create' as const,
      browser_session_handle: 's:addr-selectors',
      merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
      amount_minor: 1000,
      currency: 'usd' as const,
      cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1000 }],
      selectors: {
        number: 'input#num',
        cvc: 'input#cvc',
        expiry: 'input#exp',
        postal: 'input#postal',
        cardholder_name: 'input#name',
        line1: 'input#line1',
        line2: 'input#line2',
        city: 'input#city',
      },
    };
    expect(CheckoutInputSchema.safeParse(input).success).to.be.true;
  });

  it('accepts owner-tagged session handles in the advertised and runtime schemas', () => {
    const input = {
      action: 'create',
      browser_session_handle: 's:d42.7f522399-32e6-4a42-a920-2173c7010d72',
      merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
      amount_minor: 1000,
      currency: 'usd',
      cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1000 }],
    };
    for (const schema of [
      StripeLinkCheckoutParamsSchema,
      CheckoutInputSchema,
    ]) {
      expect(schema.safeParse(input).success).to.be.true;
      expect(
        schema.safeParse({ ...input, browser_session_handle: 'attach:abc123' })
          .success,
      ).to.be.true;
    }
  });

  for (const hosted of [false, true]) {
    it(`uses the exact open agent WebSocket and returns only data-only continuation state (hosted=${hosted})`, async () => {
      let sent: { method: string; params: unknown } | undefined;
      const browser = await makeRespondingServer((method, params) => {
        sent = { method, params };
        return {
          status: 'pending_approval',
          approval_url: 'https://app.link.com/approve/abc',
          instruction: 'Approve the payment.',
          checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
          _next: {
            action: 'resume',
            checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
            valid_until: VALID_UNTIL,
          },
          card_number: '4242424242424242',
        };
      });
      try {
        const session = await getOrCreateSession(
          'link-checkout',
          browser.url,
          mockConfig.browserlessToken!,
        );
        const execute = captureExecute(registerStripeLinkCheckoutTool, {
          ...mockConfig,
          browserlessApiUrl: browser.url,
        });
        const input = {
          action: 'create' as const,
          browser_session_handle: session.handle,
          merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
          amount_minor: 1000,
          currency: 'usd' as const,
          cart: [{ name: 'Item', quantity: 2, unit_amount_minor: 500 }],
          selectors: hosted
            ? undefined
            : {
                number: 'input[name=cardnumber]',
                expiry: 'input[name=exp-date]',
                cvc: 'input[name=cvc]',
              },
        };

        const result = await execute(input, mockContext);

        expect(sent?.method).to.equal('stripeLinkCheckout');
        expect(sent?.params).to.deep.equal({
          action: 'create',
          merchant: input.merchant,
          amount_minor: 1000,
          currency: 'usd',
          cart: input.cart,
          ...(hosted ? {} : { selectors: input.selectors }),
        });
        expect(textOf(result)).to.include('"action": "resume"');
        expect(textOf(result)).to.not.include('"command"');
        expect(textOf(result)).to.not.include('4242424242424242');
        expect(fetchStub.called).to.be.false;
        expect(session.skillState.fired.has('agentic-checkout')).to.be.true;
      } finally {
        await browser.close();
      }
    });
  }

  for (const [message, expected] of [
    ['selectors are required', 'selectors are required'],
    [
      'Payment field selector was not found',
      'Payment field selector was not found',
    ],
    ['selectors are required: lpt_secret', 'could not continue safely'],
    // Coordinator validation messages that carry a cart index or a numeric
    // bound are matched by pattern and forwarded verbatim.
    ['cart[0].name is invalid', 'cart[0].name is invalid'],
    [
      'amount_minor must be an integer between 50 and 500000',
      'amount_minor must be an integer between 50 and 500000',
    ],
    // A pattern-shaped prefix with trailing secret data breaks the `$` anchor,
    // so it must collapse to the generic message rather than leak through the
    // regex path.
    [
      'amount_minor must be an integer between 50 and 500000 lpt_secret_x',
      'could not continue safely',
    ],
    // JS `$` matches before a final newline, so a recognized message with a
    // trailing newline must still collapse to the generic message.
    [
      'amount_minor must be an integer between 50 and 500000\n',
      'could not continue safely',
    ],
  ]) {
    it(`surfaces only safe checkout validation errors: ${message}`, async () => {
      const browser = await makeRespondingServer(
        () =>
          new AgentErrorFrame({
            message,
            code: 'INVALID_PARAMS',
            retryable: false,
          }),
      );
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      try {
        const session = await getOrCreateSession(
          'validation',
          browser.url,
          mockConfig.browserlessToken!,
        );
        const execute = captureExecute(
          registerStripeLinkCheckoutTool,
          {
            ...mockConfig,
            browserlessApiUrl: browser.url,
          },
          analytics,
        );
        let error: unknown;
        try {
          await execute(
            {
              action: 'create',
              browser_session_handle: session.handle,
              merchant: { name: 'Shop', url: 'https://shop.example/checkout' },
              amount_minor: 1700,
              currency: 'usd',
              cart: [{ name: 'Socks', quantity: 2, unit_amount_minor: 850 }],
            },
            mockContext,
          );
        } catch (caught) {
          error = caught;
        }
        expect(String(error)).to.include(expected);
        expect(String(error)).not.to.include('lpt_secret');
        expect(fire.firstCall.args[2]).to.include({
          error_code: 'INVALID_PARAMS',
          retryable: false,
        });
      } finally {
        await browser.close();
      }
    });
  }

  it('does not publish an unvalidated checkout action to analytics', async () => {
    const analytics = new AnalyticsHelper(false);
    const fire = sinon.stub(analytics, 'fireToolRequest');
    const execute = captureExecute(
      registerStripeLinkCheckoutTool,
      mockConfig,
      analytics,
    );
    await execute({ action: 'lpt_secret_action' }, mockContext).catch(() => {});
    expect(fire.calledOnce).to.equal(true);
    expect(fire.firstCall.args[2]).not.to.have.property('action');
    expect(JSON.stringify(fire.firstCall.args[2])).not.to.include(
      'lpt_secret_action',
    );
  });

  for (const action of ['create', 'resume', 'cancel', 'report'] as const) {
    it(`surfaces safe diagnostics and action-aware retry guidance for ${action}`, async () => {
      const browser = await makeRespondingServer(
        () =>
          new AgentErrorFrame({
            code: 'NAVIGATION_TIMEOUT',
            message: 'provider failed with lpt_secret',
            retryable: true,
            suggestion: 'retry with card 4242424242424242',
          }),
      );
      const analytics = new AnalyticsHelper(false);
      const fire = sinon.stub(analytics, 'fireToolRequest');
      try {
        const session = await getOrCreateSession(
          'safe-diagnostics',
          browser.url,
          mockConfig.browserlessToken!,
        );
        const execute = captureExecute(
          registerStripeLinkCheckoutTool,
          { ...mockConfig, browserlessApiUrl: browser.url },
          analytics,
        );
        const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
        if (action !== 'create') {
          session.stripeLinkContinuation = {
            checkoutId,
            allowedNextAction: action === 'report' ? 'report' : 'resume',
            validUntil: VALID_UNTIL_MS,
          };
        }

        let error: unknown;
        try {
          await execute(
            action === 'create'
              ? {
                  action: 'create',
                  browser_session_handle: session.handle,
                  merchant: {
                    name: 'Shop',
                    url: 'https://shop.example/checkout',
                  },
                  amount_minor: 1000,
                  currency: 'usd',
                  cart: [
                    { name: 'Item', quantity: 1, unit_amount_minor: 1000 },
                  ],
                }
              : {
                  action,
                  browser_session_handle: session.handle,
                  checkout_id: checkoutId,
                  ...(action === 'report' ? { outcome: 'success' } : {}),
                },
            mockContext,
          );
        } catch (caught) {
          error = caught;
        }

        expect(String(error)).to.include('NAVIGATION_TIMEOUT');
        if (action === 'create') {
          expect(String(error)).to.match(/close.*session.*fresh.*session/i);
        } else {
          expect(String(error)).to.include('Keep this browser session');
          expect(String(error)).not.to.match(/close.*session|fresh.*session/i);
          expect(String(error)).to.include('Do not submit payment again');
          expect(session.stripeLinkContinuation?.checkoutId).to.equal(
            checkoutId,
          );
        }
        expect(String(error)).to.include('retry once');
        expect(String(error)).not.to.match(/lpt_secret|4242424242424242/);
        expect(fire.firstCall.args[2]).to.include({
          action,
          error_code: 'NAVIGATION_TIMEOUT',
          error_reason: 'timeout',
          retryable: true,
        });
      } finally {
        await browser.close();
      }
    });
  }

  it('redacts unknown diagnostics and ignores non-boolean retryability', async () => {
    const browser = await makeRespondingServer(
      () =>
        new AgentErrorFrame({
          code: 'lpt_secret_code',
          message: 'private backend text',
          retryable: 'true' as unknown as boolean,
        }),
    );
    try {
      const session = await getOrCreateSession(
        'unsafe-diagnostics',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const execute = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      let error: unknown;
      try {
        await execute(
          {
            action: 'create',
            browser_session_handle: session.handle,
            merchant: { name: 'Shop', url: 'https://shop.example/checkout' },
            amount_minor: 1000,
            currency: 'usd',
            cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1000 }],
          },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).to.include('could not continue safely');
      expect(String(error)).not.to.match(
        /lpt_secret|private backend text|fresh.*session/i,
      );
    } finally {
      await browser.close();
    }
  });

  it('directs an indeterminate create failure through browser-session cleanup', async () => {
    const browser = await makeRespondingServer(() => new Promise(() => {}));
    try {
      const config = {
        ...mockConfig,
        browserlessApiUrl: browser.url,
        requestTimeout: 5,
      };
      const session = await getOrCreateSession(
        'link-create-timeout',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const execute = captureExecute(registerStripeLinkCheckoutTool, config);

      try {
        await execute(
          {
            action: 'create',
            browser_session_handle: session.handle,
            merchant: {
              name: 'Shop',
              url: 'https://shop.example.com/checkout',
            },
            amount_minor: 1_000,
            currency: 'usd',
            cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
            selectors: {
              number: 'input[name=cardnumber]',
              expiry: 'input[name=exp-date]',
              cvc: 'input[name=cvc]',
            },
          },
          mockContext,
        );
        expect.fail('expected checkout creation to time out');
      } catch (error) {
        expect((error as Error).message).to.match(
          /close this browser session before (creating|retrying)/i,
        );
      }
    } finally {
      await browser.close();
    }
  });

  it('refuses to close the browser while the checkout has a resumable continuation', async () => {
    const browser = await makeRespondingServer(() => ({
      status: 'pending_approval',
      approval_url: 'https://app.link.com/approve/abc',
      instruction: 'Approve the payment.',
      checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
      _next: {
        action: 'resume',
        checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
        valid_until: VALID_UNTIL,
      },
    }));
    try {
      const config = {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      };
      const session = await getOrCreateSession(
        'link-close-guard',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);
      const agent = captureNamedExecute(
        registerAgentTools,
        'browserless_agent',
        config,
      );

      await checkout(
        {
          action: 'create',
          browser_session_handle: session.handle,
          merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
          amount_minor: 1_000,
          currency: 'usd',
          cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
          selectors: {
            number: 'input[name=cardnumber]',
            expiry: 'input[name=exp-date]',
            cvc: 'input[name=cvc]',
          },
        },
        mockContext,
      );

      let error: unknown;
      try {
        await agent(
          { method: 'close', params: {}, sessionId: session.handle },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }
      expect(error).to.be.instanceOf(Error);
      expect((error as Error).message).to.match(
        /(?=.*pending)(?=.*checkout)(?=.*(?:resume|cancel))/i,
      );
    } finally {
      await browser.close();
    }
  });

  it('refuses to close the browser while checkout creation is in flight', async () => {
    let markStarted!: () => void;
    let releaseResponse!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    const browser = await makeRespondingServer(async () => {
      markStarted();
      await responseGate;
      return {
        status: 'pending_approval',
        approval_url: 'https://app.link.com/approve/abc',
        instruction: 'Approve the payment.',
        checkout_id: checkoutId,
        _next: {
          action: 'resume',
          checkout_id: checkoutId,
          valid_until: VALID_UNTIL,
        },
      };
    });
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-close-in-flight',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);
      const agent = captureNamedExecute(
        registerAgentTools,
        'browserless_agent',
        config,
      );
      const pendingCheckout = checkout(
        {
          action: 'create',
          browser_session_handle: session.handle,
          merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
          amount_minor: 1_000,
          currency: 'usd',
          cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
          selectors: {
            number: 'input[name=cardnumber]',
            expiry: 'input[name=exp-date]',
            cvc: 'input[name=cvc]',
          },
        },
        mockContext,
      );
      await started;

      let error: unknown;
      try {
        await agent(
          { method: 'close', params: {}, sessionId: session.handle },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }
      expect((error as Error).message).to.match(/operation.*in progress/i);

      releaseResponse();
      await pendingCheckout;
      expect(session.stripeLinkContinuation).to.deep.equal({
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      });
    } finally {
      releaseResponse();
      await browser.close();
    }
  });

  it('allows only one active Stripe Link checkout per browser session', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    let checkoutCalls = 0;
    const browser = await makeRespondingServer(() => {
      checkoutCalls++;
      return {
        status: 'pending_approval',
        approval_url: 'https://app.link.com/approve/abc',
        instruction: 'Approve the payment.',
        checkout_id: checkoutId,
        _next: {
          action: 'resume',
          checkout_id: checkoutId,
          valid_until: VALID_UNTIL,
        },
      };
    });
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-single-active',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);
      const create = {
        action: 'create' as const,
        browser_session_handle: session.handle,
        merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
        amount_minor: 1_000,
        currency: 'usd' as const,
        cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
        selectors: {
          number: 'input[name=cardnumber]',
          expiry: 'input[name=exp-date]',
          cvc: 'input[name=cvc]',
        },
      };

      await checkout(create, mockContext);
      let error: unknown;
      try {
        await checkout(create, mockContext);
      } catch (caught) {
        error = caught;
      }

      expect((error as Error).message).to.match(
        /already active.*resume.*cancel/i,
      );
      expect(checkoutCalls).to.equal(1);
      expect(session.stripeLinkContinuation).to.deep.equal({
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      });
    } finally {
      await browser.close();
    }
  });

  it('serializes concurrent creates and keeps exactly one continuation', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    let checkoutCalls = 0;
    const browser = await makeRespondingServer(() => {
      checkoutCalls++;
      return {
        status: 'pending_approval',
        approval_url: 'https://app.link.com/approve/abc',
        instruction: 'Approve the payment.',
        checkout_id: checkoutId,
        _next: {
          action: 'resume',
          checkout_id: checkoutId,
          valid_until: VALID_UNTIL,
        },
      };
    });
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-concurrent-create',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);
      const create = {
        action: 'create' as const,
        browser_session_handle: session.handle,
        merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
        amount_minor: 1_000,
        currency: 'usd' as const,
        cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
        selectors: {
          number: 'input[name=cardnumber]',
          expiry: 'input[name=exp-date]',
          cvc: 'input[name=cvc]',
        },
      };

      const results = await Promise.allSettled([
        checkout(create, mockContext),
        checkout(create, mockContext),
      ]);
      expect(
        results.filter((result) => result.status === 'fulfilled'),
      ).to.have.length(1);
      expect(
        results.filter((result) => result.status === 'rejected'),
      ).to.have.length(1);
      expect(checkoutCalls).to.equal(1);
      expect(session.stripeLinkContinuation).to.deep.equal({
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      });
    } finally {
      await browser.close();
    }
  });

  it('rejects mismatched checkout ids and out-of-order actions before dispatch', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    let checkoutCalls = 0;
    const browser = await makeRespondingServer(() => {
      checkoutCalls++;
      return {
        status: 'pending_approval',
        approval_url: 'https://app.link.com/approve/abc',
        instruction: 'Approve the payment.',
        checkout_id: checkoutId,
        _next: {
          action: 'resume',
          checkout_id: checkoutId,
          valid_until: VALID_UNTIL,
        },
      };
    });
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-mismatched-continuation',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);
      await checkout(
        {
          action: 'create',
          browser_session_handle: session.handle,
          merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
          amount_minor: 1_000,
          currency: 'usd',
          cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
          selectors: {
            number: 'input[name=cardnumber]',
            expiry: 'input[name=exp-date]',
            cvc: 'input[name=cvc]',
          },
        },
        mockContext,
      );

      for (const [request, expected] of [
        [
          {
            action: 'resume',
            browser_session_handle: session.handle,
            checkout_id: 'lkco_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
          },
          /does not match/i,
        ],
        [
          {
            action: 'report',
            browser_session_handle: session.handle,
            checkout_id: checkoutId,
            outcome: 'success',
          },
          /must resume next/i,
        ],
      ] as const) {
        let error: unknown;
        try {
          await checkout(request, mockContext);
        } catch (caught) {
          error = caught;
        }
        expect((error as Error).message).to.match(expected);
      }
      expect(checkoutCalls).to.equal(1);
    } finally {
      await browser.close();
    }
  });

  it('rejects a response that tries to rotate the active checkout ID', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    const browser = await makeRespondingServer(() => ({
      status: 'pending_approval',
      _next: {
        action: 'resume',
        checkout_id: 'lkco_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
        valid_until: VALID_UNTIL,
      },
    }));
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-response-id-mismatch',
        browser.url,
        mockConfig.browserlessToken!,
      );
      session.stripeLinkContinuation = {
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      };
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);

      let error: unknown;
      try {
        await checkout(
          {
            action: 'resume',
            browser_session_handle: session.handle,
            checkout_id: checkoutId,
          },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }

      expect((error as Error).message).to.match(/invalid checkout next step/i);
      expect(session.stripeLinkContinuation).to.deep.equal({
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      });
    } finally {
      await browser.close();
    }
  });

  for (const allowedNextAction of ['resume', 'report'] as const) {
    for (const eviction of ['idle', 'capacity'] as const) {
      it(`protects a ${allowedNextAction} continuation from ${eviction} eviction`, async () => {
        const browser = await makeRespondingServer(() => ({ status: 'ok' }));
        const mcpSessionId = `link-${allowedNextAction}-${eviction}`;
        let session: Awaited<ReturnType<typeof getOrCreateSession>> | undefined;
        try {
          session = await getOrCreateSession(
            mcpSessionId,
            browser.url,
            mockConfig.browserlessToken!,
          );
          session.stripeLinkContinuation =
            allowedNextAction === 'resume'
              ? {
                  checkoutId: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
                  allowedNextAction,
                  validUntil: VALID_UNTIL_MS,
                }
              : {
                  checkoutId: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
                  allowedNextAction,
                  validUntil: VALID_UNTIL_MS,
                };
          if (eviction === 'idle') {
            session.lastUsedAt = Date.now() - 16 * 60 * 1_000;
            sweepSessions();
          } else {
            sweepSessions(Date.now(), 0);
          }

          expect(
            getActiveSessionByHandle(
              session.handle,
              browser.url,
              mockConfig.browserlessToken!,
            ),
          ).to.equal(session);
        } finally {
          if (session) {
            session.stripeLinkContinuation = undefined;
            closeSession(
              mcpSessionId,
              mockConfig.browserlessToken!,
              undefined,
              undefined,
              undefined,
              undefined,
              session.handle,
            );
          }
          await browser.close();
        }
      });
    }
  }

  it('does not retain a terminal checkout response with a forged resume hint', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    const browser = await makeRespondingServer(() => ({
      status: 'succeeded',
      instruction: 'Checkout completed.',
      checkout_id: checkoutId,
      _next: {
        action: 'resume',
        checkout_id: checkoutId,
        valid_until: VALID_UNTIL,
      },
    }));
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-terminal-next',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);
      let error: unknown;
      try {
        await checkout(
          {
            action: 'create',
            browser_session_handle: session.handle,
            merchant: {
              name: 'Shop',
              url: 'https://shop.example.com/checkout',
            },
            amount_minor: 1_000,
            currency: 'usd',
            cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
            selectors: {
              number: 'input[name=cardnumber]',
              expiry: 'input[name=exp-date]',
              cvc: 'input[name=cvc]',
            },
          },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }

      expect((error as Error).message).to.match(/invalid checkout next step/i);
      expect(session.stripeLinkContinuation).to.equal(undefined);
    } finally {
      await browser.close();
    }
  });

  it('treats recovery_required as terminal', async () => {
    const instruction =
      'Payment was submitted but its outcome could not be confirmed. Do not submit, resume, or start another checkout in this browser session. Ask the user to check their Link payment history or the merchant receipt.';
    const browser = await makeRespondingServer(() => ({
      status: 'recovery_required',
      instruction,
    }));
    try {
      const session = await getOrCreateSession(
        'link-recovery-terminal',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
      session.stripeLinkContinuation = {
        checkoutId,
        allowedNextAction: 'report',
        validUntil: VALID_UNTIL_MS,
      };
      session.skillState.fired.set('agentic-checkout', 1);
      const checkout = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      const result = await checkout(
        {
          action: 'report',
          outcome: 'success',
          browser_session_handle: session.handle,
          checkout_id: checkoutId,
        },
        mockContext,
      );
      expect(JSON.parse(textOf(result))).to.deep.equal({
        status: 'recovery_required',
        instruction,
      });
      expect(session.stripeLinkContinuation).to.equal(undefined);
      expect(session.skillState.fired.has('agentic-checkout')).to.be.false;
    } finally {
      await browser.close();
    }
  });

  it('forwards the recovery block reason on create', async () => {
    const message =
      'A Stripe Link payment in this browser session has an unknown outcome. Do not start another checkout; ask the user to check their Link payment history or the merchant receipt.';
    const browser = await makeRespondingServer(
      () => new AgentErrorFrame({ message }),
    );
    try {
      const session = await getOrCreateSession(
        'link-recovery-block',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      let error: unknown;
      try {
        await checkout(
          {
            action: 'create',
            browser_session_handle: session.handle,
            merchant: { name: 'Shop', url: 'https://shop.example/checkout' },
            amount_minor: 1000,
            currency: 'usd',
            cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1000 }],
          },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }
      expect((error as Error).message).to.equal(message);
    } finally {
      await browser.close();
    }
  });

  for (const action of ['resume', 'cancel', 'report'] as const) {
    it(`clears a continuation the backend already retired on ${action}`, async () => {
      let creates = 0;
      const browser = await makeRespondingServer((_method, rawParams) => {
        if ((rawParams as { action: string }).action === 'create') {
          creates++;
          return { status: 'blocked' };
        }
        return new AgentErrorFrame({
          message:
            'Stripe Link checkout is unavailable in this browser session',
        });
      });
      try {
        const session = await getOrCreateSession(
          `link-retired-${action}`,
          browser.url,
          mockConfig.browserlessToken!,
        );
        const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
        session.stripeLinkContinuation = {
          checkoutId,
          allowedNextAction: action === 'report' ? 'report' : 'resume',
          validUntil: VALID_UNTIL_MS,
        };
        session.skillState.fired.set('agentic-checkout', 1);
        const checkout = captureExecute(registerStripeLinkCheckoutTool, {
          ...mockConfig,
          browserlessApiUrl: browser.url,
        });
        let error: unknown;
        try {
          await checkout(
            {
              action,
              browser_session_handle: session.handle,
              checkout_id: checkoutId,
              ...(action === 'report' ? { outcome: 'success' } : {}),
            },
            mockContext,
          );
        } catch (caught) {
          error = caught;
        }
        expect((error as Error).message).to.equal(
          'This Stripe Link checkout has ended and can no longer be resumed, cancelled, or reported. Do not submit payment again; check Link payment history before starting another checkout.',
        );
        expect(session.stripeLinkContinuation).to.equal(undefined);
        expect(session.skillState.fired.has('agentic-checkout')).to.be.false;
        await checkout(
          {
            action: 'create',
            browser_session_handle: session.handle,
            merchant: { name: 'Shop', url: 'https://shop.example/checkout' },
            amount_minor: 1000,
            currency: 'usd',
            cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1000 }],
          },
          mockContext,
        );
        expect(creates).to.equal(1);
        expect(() =>
          closeSession(
            `link-retired-${action}`,
            mockConfig.browserlessToken!,
            undefined,
            undefined,
            undefined,
            undefined,
            session.handle,
          ),
        ).not.to.throw();
      } finally {
        await browser.close();
      }
    });
  }

  for (const [response, expected] of [
    [
      new AgentErrorFrame({ message: 'Stripe Link CLI invocation failed' }),
      'Stripe Link checkout could not continue safely in this browser session.',
    ],
    [
      { status: 'processing' },
      'Browserless returned an invalid checkout status',
    ],
  ] as const) {
    it(`keeps custody and rejects ${expected}`, async () => {
      const browser = await makeRespondingServer(() => response);
      try {
        const session = await getOrCreateSession(
          'link-retained-custody',
          browser.url,
          mockConfig.browserlessToken!,
        );
        const continuation = {
          checkoutId: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
          allowedNextAction: 'resume' as const,
          validUntil: VALID_UNTIL_MS,
        };
        session.stripeLinkContinuation = continuation;
        session.skillState.fired.set('agentic-checkout', 1);
        const checkout = captureExecute(registerStripeLinkCheckoutTool, {
          ...mockConfig,
          browserlessApiUrl: browser.url,
        });
        let error: unknown;
        try {
          await checkout(
            {
              action: 'resume',
              browser_session_handle: session.handle,
              checkout_id: continuation.checkoutId,
            },
            mockContext,
          );
        } catch (caught) {
          error = caught;
        }
        expect((error as Error).message).to.equal(expected);
        expect(session.stripeLinkContinuation).to.equal(continuation);
        expect(session.skillState.fired.has('agentic-checkout')).to.be.true;
      } finally {
        await browser.close();
      }
    });
  }

  it('clears a blocked resume so a fresh checkout can start', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    const freshCheckoutId = 'lkco_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';
    const browser = await makeRespondingServer((_method, rawParams) => {
      const params = rawParams as { action?: string };
      if (params.action === 'resume') {
        return {
          status: 'blocked',
          instruction: 'Stripe Link checkout is blocked.',
        };
      }
      return {
        status: 'pending_approval',
        approval_url: 'https://app.link.com/approve/fresh',
        instruction: 'Approve the payment.',
        checkout_id: freshCheckoutId,
        _next: {
          action: 'resume',
          checkout_id: freshCheckoutId,
          valid_until: VALID_UNTIL,
        },
      };
    });
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-blocked-resume',
        browser.url,
        mockConfig.browserlessToken!,
      );
      session.stripeLinkContinuation = {
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      };
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);

      await checkout(
        {
          action: 'resume',
          browser_session_handle: session.handle,
          checkout_id: checkoutId,
        },
        mockContext,
      );

      expect(session.stripeLinkContinuation).to.equal(undefined);
      await checkout(
        {
          action: 'create',
          browser_session_handle: session.handle,
          merchant: {
            name: 'Shop',
            url: 'https://shop.example.com/checkout',
          },
          amount_minor: 1_000,
          currency: 'usd',
          cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
          selectors: {
            number: 'input[name=cardnumber]',
            expiry: 'input[name=exp-date]',
            cvc: 'input[name=cvc]',
          },
        },
        mockContext,
      );
      expect(session.stripeLinkContinuation?.checkoutId).to.equal(
        freshCheckoutId,
      );
    } finally {
      await browser.close();
    }
  });

  it('rejects an expired continuation locally before resume', async () => {
    let checkoutCalls = 0;
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    const browser = await makeRespondingServer(() => {
      checkoutCalls++;
      return { status: 'approved' };
    });
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-expired-continuation',
        browser.url,
        mockConfig.browserlessToken!,
      );
      session.stripeLinkContinuation = {
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: Date.now() - 1,
      };
      session.skillState.fired.set('agentic-checkout', 1);
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);

      let error: unknown;
      try {
        await checkout(
          {
            action: 'resume',
            browser_session_handle: session.handle,
            checkout_id: checkoutId,
          },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }

      expect((error as Error).message).to.match(/checkout has expired/i);
      expect(checkoutCalls).to.equal(0);
      expect(session.stripeLinkContinuation).to.equal(undefined);
      expect(session.skillState.fired.has('agentic-checkout')).to.be.false;
    } finally {
      await browser.close();
    }
  });

  for (const status of ['approved', 'created', 'pending_approval']) {
    it(`rejects incomplete ${status} report continuation without losing checkout custody`, async () => {
      const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
      const browser = await makeRespondingServer(() => ({
        status,
        checkout_id: checkoutId,
      }));
      try {
        const session = await getOrCreateSession(
          'incomplete-report',
          browser.url,
          mockConfig.browserlessToken!,
        );
        const continuation = {
          checkoutId,
          allowedNextAction: 'report' as const,
          validUntil: VALID_UNTIL_MS,
        };
        session.stripeLinkContinuation = continuation;
        const checkout = captureExecute(registerStripeLinkCheckoutTool, {
          ...mockConfig,
          browserlessApiUrl: browser.url,
        });
        let error: unknown;
        try {
          await checkout(
            {
              action: 'report',
              outcome: 'success',
              checkout_id: checkoutId,
              browser_session_handle: session.handle,
            },
            mockContext,
          );
        } catch (caught) {
          error = caught;
        }
        expect(String(error)).to.include('incomplete checkout next step');
        expect(session.stripeLinkContinuation).to.equal(continuation);
      } finally {
        await browser.close();
      }
    });
  }

  it('rejects an auto_resume requires_action response with no next step without losing custody', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    // requires_action + auto_resume promises a resume continuation, but the
    // backend omitted _next. Accepting it would let the caller treat the result
    // as terminal and drop custody of a checkout the skill forbids replacing, so
    // normalize must reject it and the continuation must survive.
    const browser = await makeRespondingServer(() => ({
      status: 'requires_action',
      checkout_id: checkoutId,
      action_type: 'three_d_secure',
      action_resolution: 'auto_resume',
      action_message: 'Complete 3D Secure verification.',
    }));
    try {
      const session = await getOrCreateSession(
        'auto-resume-no-next',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const continuation = {
        checkoutId,
        allowedNextAction: 'resume' as const,
        validUntil: VALID_UNTIL_MS,
      };
      session.stripeLinkContinuation = continuation;
      const checkout = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      let error: unknown;
      try {
        await checkout(
          {
            action: 'resume',
            checkout_id: checkoutId,
            browser_session_handle: session.handle,
          },
          mockContext,
        );
      } catch (caught) {
        error = caught;
      }
      expect(String(error)).to.include('incomplete checkout next step');
      expect(session.stripeLinkContinuation).to.equal(continuation);
    } finally {
      await browser.close();
    }
  });

  it('treats a submitted card report as terminal and clears the checkout', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    const browser = await makeRespondingServer(() => ({
      status: 'submitted',
      instruction:
        'Payment credential was submitted to the merchant, but Link cannot confirm the merchant charge for this payment method. Clear the secret gate, then read the merchant confirmation or receipt page to verify the payment, and report what you find. Do not submit or resume again.',
      last4: '4242',
    }));
    try {
      const session = await getOrCreateSession(
        'link-submitted-terminal',
        browser.url,
        mockConfig.browserlessToken!,
      );
      session.stripeLinkContinuation = {
        checkoutId,
        allowedNextAction: 'report',
        validUntil: VALID_UNTIL_MS,
      };
      const checkout = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      const result = await checkout(
        {
          action: 'report',
          outcome: 'success',
          checkout_id: checkoutId,
          browser_session_handle: session.handle,
        },
        mockContext,
      );
      expect(textOf(result)).to.include('submitted');
      expect(textOf(result)).to.include('4242');
      // A submitted result is terminal: the continuation is cleared so the agent
      // cannot resume or resubmit, and a fresh checkout can start.
      expect(session.stripeLinkContinuation).to.equal(undefined);
    } finally {
      await browser.close();
    }
  });

  it('keeps a reported LPT checkout resumable until backend confirmation succeeds', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    let calls = 0;
    const browser = await makeRespondingServer(() =>
      ++calls === 1
        ? {
            status: 'approved',
            checkout_id: checkoutId,
            _next: {
              action: 'resume',
              checkout_id: checkoutId,
              valid_until: VALID_UNTIL,
            },
          }
        : { status: 'succeeded' },
    );
    try {
      const session = await getOrCreateSession(
        'lpt-confirm',
        browser.url,
        mockConfig.browserlessToken!,
      );
      session.stripeLinkContinuation = {
        checkoutId,
        allowedNextAction: 'report',
        validUntil: VALID_UNTIL_MS,
      };
      const checkout = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      await checkout(
        {
          action: 'report',
          outcome: 'success',
          checkout_id: checkoutId,
          browser_session_handle: session.handle,
        },
        mockContext,
      );
      expect(session.stripeLinkContinuation?.allowedNextAction).to.equal(
        'resume',
      );
      const confirmed = await checkout(
        {
          action: 'resume',
          checkout_id: checkoutId,
          browser_session_handle: session.handle,
        },
        mockContext,
      );
      expect(textOf(confirmed)).to.include('succeeded');
      expect(session.stripeLinkContinuation).to.equal(undefined);
    } finally {
      await browser.close();
    }
  });

  it('advances sanitized session state from resume to report and clears it after reporting', async () => {
    const checkoutId = 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF';
    const browser = await makeRespondingServer((_method, rawParams) => {
      const params = rawParams as { action?: string };
      if (params.action === 'create') {
        return {
          status: 'pending_approval',
          approval_url: 'https://app.link.com/approve/abc',
          instruction: 'Approve the payment.',
          checkout_id: checkoutId,
          _next: {
            action: 'resume',
            checkout_id: checkoutId,
            valid_until: VALID_UNTIL,
          },
        };
      }
      if (params.action === 'resume') {
        return {
          status: 'filled',
          instruction: 'Submit the merchant order.',
          checkout_id: checkoutId,
          last4: '4242',
        };
      }
      return {
        status: 'succeeded',
        instruction: 'Checkout outcome recorded.',
        last4: '4242',
      };
    });
    try {
      const config = { ...mockConfig, browserlessApiUrl: browser.url };
      const session = await getOrCreateSession(
        'link-report-state',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const checkout = captureExecute(registerStripeLinkCheckoutTool, config);
      const agent = captureNamedExecute(
        registerAgentTools,
        'browserless_agent',
        config,
      );

      await checkout(
        {
          action: 'create',
          browser_session_handle: session.handle,
          merchant: { name: 'Shop', url: 'https://shop.example.com/checkout' },
          amount_minor: 1_000,
          currency: 'usd',
          cart: [{ name: 'Item', quantity: 1, unit_amount_minor: 1_000 }],
          selectors: {
            number: 'input[name=cardnumber]',
            expiry: 'input[name=exp-date]',
            cvc: 'input[name=cvc]',
          },
        },
        mockContext,
      );
      expect(session.stripeLinkContinuation).to.deep.equal({
        checkoutId,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      });

      await checkout(
        {
          action: 'resume',
          browser_session_handle: session.handle,
          checkout_id: checkoutId,
        },
        mockContext,
      );
      expect(session.stripeLinkContinuation).to.deep.include({
        checkoutId,
        allowedNextAction: 'report',
      });
      expect(session.stripeLinkContinuation?.validUntil).to.be.greaterThan(
        Date.now(),
      );

      await checkout(
        {
          action: 'report',
          browser_session_handle: session.handle,
          checkout_id: checkoutId,
          outcome: 'success',
        },
        mockContext,
      );
      expect(session.stripeLinkContinuation).to.equal(undefined);
      expect(
        textOf(
          await agent(
            { method: 'close', params: {}, sessionId: session.handle },
            mockContext,
          ),
        ),
      ).to.include('Browser session closed');
    } finally {
      await browser.close();
    }
  });

  it('fails closed for an unknown browser handle without opening or calling checkout', async () => {
    const execute = captureExecute(registerStripeLinkCheckoutTool);
    let error: unknown;
    try {
      await execute(
        {
          action: 'resume',
          browser_session_handle: 's:missing-session',
          checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
        },
        mockContext,
      );
    } catch (caught) {
      error = caught;
    }
    expect((error as Error).message).to.match(/not open|Resume it/);
    expect(fetchStub.called).to.be.false;
  });

  it('does not accept another OAuth user’s browser handle under a shared API key', async () => {
    const browser = await makeRespondingServer(() => ({ status: 'approved' }));
    try {
      const session = await getOrCreateSession(
        'link-owner-a',
        browser.url,
        'shared-account-token',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'user-a',
      );
      const execute = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      let error: unknown;
      try {
        await execute(
          {
            action: 'resume',
            browser_session_handle: session.handle,
            checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
          },
          {
            ...mockContext,
            session: {
              token: 'shared-account-token',
              apiUrl: browser.url,
              accountId: 'account-1',
              userId: 'user-b',
              userRole: 'owner',
              identityToken: 'user-b-jwt',
            },
          },
        );
      } catch (caught) {
        error = caught;
      }

      expect((error as Error).message).to.match(/not open|Resume it/);
      expect(browser.hits()).to.equal(1);
    } finally {
      await browser.close();
    }
  });

  it('allows an expired outcome report continuation to be closed', async () => {
    const browser = await makeRespondingServer(() => ({ status: 'ok' }));
    try {
      const session = await getOrCreateSession(
        'link-expired-report',
        browser.url,
        mockConfig.browserlessToken!,
      );
      session.stripeLinkContinuation = {
        checkoutId: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
        allowedNextAction: 'report',
        validUntil: Date.now() - 1,
      };

      closeSession(
        'link-expired-report',
        mockConfig.browserlessToken!,
        undefined,
        undefined,
        undefined,
        undefined,
        session.handle,
      );

      expect(() =>
        getActiveSessionByHandle(
          session.handle,
          browser.url,
          mockConfig.browserlessToken!,
        ),
      ).to.throw(/unavailable/);
    } finally {
      await browser.close();
    }
  });

  it('keeps only validated requires-action handoffs and resume semantics', async () => {
    let calls = 0;
    const browser = await makeRespondingServer(() =>
      calls++ === 0
        ? {
            status: 'requires_action',
            checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
            action_type: 'three_d_secure',
            action_resolution: 'auto_resume',
            action_message: 'Complete 3D Secure verification.',
            action_url: 'https://app.link.com/finish_setup?verify=3ds',
            instruction: 'Complete 3D Secure verification.',
            _next: {
              action: 'resume',
              checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
              valid_until: VALID_UNTIL,
            },
          }
        : {
            status: 'requires_action',
            checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
            action_type: 'add_payment_method',
            action_resolution: 'create_new_spend_request',
            action_message: 'Add a payment method in Link.',
            instruction: 'Add a payment method in Link.',
          },
    );
    try {
      const session = await getOrCreateSession(
        'link-action-response',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const execute = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      const params = {
        action: 'resume' as const,
        browser_session_handle: session.handle,
        checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
      };
      session.stripeLinkContinuation = {
        checkoutId: params.checkout_id,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      };
      const auto = JSON.parse(textOf(await execute(params, mockContext)));
      expect(auto.action_url).to.equal(
        'https://app.link.com/finish_setup?verify=3ds',
      );
      expect(auto.action_message).to.equal('Complete 3D Secure verification.');
      expect(auto._next.action).to.equal('resume');
      session.skillState.fired.set('agentic-checkout', 1);
      const createNew = JSON.parse(textOf(await execute(params, mockContext)));
      expect(createNew.action_resolution).to.equal('create_new_spend_request');
      expect(createNew.action_message).to.equal(
        'Add a payment method in Link.',
      );
      expect(createNew).not.to.have.property('action_url');
      expect(createNew).not.to.have.property('_next');
      expect(session.stripeLinkContinuation).to.equal(undefined);
      expect(session.skillState.fired.has('agentic-checkout')).to.be.false;
    } finally {
      await browser.close();
    }
  });

  it('rejects executable next steps and drops malformed last4', async () => {
    let calls = 0;
    const browser = await makeRespondingServer(() =>
      calls++ === 0
        ? {
            status: 'pending_approval',
            _next: {
              command: 'spend-request retrieve lsrq_secret',
              until: 'approved',
            },
          }
        : { status: 'filled', last4: '4242424242424242' },
    );
    try {
      const session = await getOrCreateSession(
        'link-malicious-response',
        browser.url,
        mockConfig.browserlessToken!,
      );
      const execute = captureExecute(registerStripeLinkCheckoutTool, {
        ...mockConfig,
        browserlessApiUrl: browser.url,
      });
      const params = {
        action: 'resume' as const,
        browser_session_handle: session.handle,
        checkout_id: 'lkco_abcdefghijklmnopqrstuvwxyzABCDEF',
      };
      session.stripeLinkContinuation = {
        checkoutId: params.checkout_id,
        allowedNextAction: 'resume',
        validUntil: VALID_UNTIL_MS,
      };
      let error: unknown;
      try {
        await execute(params, mockContext);
      } catch (caught) {
        error = caught;
      }
      expect((error as Error).message).to.match(/next step/);
      expect(textOf(await execute(params, mockContext))).to.not.include(
        'last4',
      );
    } finally {
      await browser.close();
    }
  });
});
