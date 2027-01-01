import { expect } from 'chai';
import RedisMock from 'ioredis-mock';
import type { Redis } from 'ioredis';
import sinon from 'sinon';
import {
  OAuthProxy,
  OAuthProxyError,
  type OAuthProxyConfig,
} from 'fastmcp/auth';
import { getConfig } from '../../src/config.js';
import {
  BrowserlessOAuthProxy,
  isAllowedOAuthRedirectUri,
} from '../../src/lib/oauth-redirect-uri.js';
import { RedisTokenStorage } from '../../src/lib/redis-token-storage.js';

const TEAMS_CALLBACK =
  'https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect';
const POWER_PLATFORM_CALLBACK =
  'https://global.consent.azure-apim.net/redirect/connector-123';

const POSTHOG_CALLBACKS = [
  'https://us.posthog.com/api/mcp_store/oauth_redirect/',
  'https://eu.posthog.com/api/mcp_store/oauth_redirect/',
];

const MUSE_CALLBACK = 'https://muse.ai/api/hatch/oauth/callback';
const MUSE_CREDENTIAL_TEST_CALLBACK =
  'https://platform.muse.ai/oauth/credential-test/callback';

const EXACT_CALLBACKS = [
  'http://127.0.0.1/',
  'https://vscode.dev/redirect',
  'https://insiders.vscode.dev/redirect',
  'https://claude.ai/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://grok.com/connectors/oauth/callback',
  'https://grok.com/connectors/oauth/callback/',
  'cursor://anysphere.cursor-mcp/oauth/callback',
  'https://www.cursor.com/agents/mcp/oauth/callback',
  'https://api.devin.ai/mcp/oauth/callback',
  'https://api.beta.devin.ai/mcp/oauth/callback',
  'https://api.itsdev.in/mcp/oauth/callback',
  'https://www.make.com/oauth/cb/mcp',
  'https://us1.make.celonis.com/oauth/cb/mcp',
  'https://eu1.make.celonis.com/oauth/cb/mcp',
  'https://replit.com/connectors/oauth/callback',
  'https://bolt.new/mcp/oauth/callback',
  ...POSTHOG_CALLBACKS,
  TEAMS_CALLBACK,
  MUSE_CALLBACK,
  MUSE_CREDENTIAL_TEST_CALLBACK,
];

const WILDCARD_CALLBACKS = [
  'http://localhost:31337/callback',
  'http://127.0.0.1:4567/callback',
  'https://chatgpt.com/connector/oauth/browserless',
  POWER_PLATFORM_CALLBACK,
];

const NOTION_CALLBACKS = [
  'https://app.notion.com/workflows/mcp/oauth/callback',
  'https://app.stg.notion.com/workflows/mcp/oauth/callback',
  'https://app.dev.notion.com/workflows/mcp/oauth/callback',
];

const LOOKALIKE_CALLBACKS = [
  'https://vscodexdev/redirect',
  'https://insidersxvscode.dev/redirect',
  'https://vscode.dev.evil.example/redirect',
  'https://vscode.dev/other',
  'https://insiders.vscode.dev/redirect?next=evil',
  'https://vscode.dev/redirect#fragment',
  'http://127.0.0.1/other',
  'https://wwwxcursor.com/agents/mcp/oauth/callback',
  'https://appxnotion.com/workflows/mcp/oauth/callback',
  'https://app.notion.com.evil.example/workflows/mcp/oauth/callback',
  'https://app.other.notion.com/workflows/mcp/oauth/callback',
  'https://app.notion.com/workflows/mcp/oauth/callback/',
  'https://app.notion.com/workflows/mcp/oauth/callback?next=evil',
  'http://app.notion.com/workflows/mcp/oauth/callback',
  'http://app.stg.notion.com/workflows/mcp/oauth/callback',
  'http://app.dev.notion.com/workflows/mcp/oauth/callback',
  'https://apixdevin.ai/mcp/oauth/callback',
  'https://api.betaxdevin.ai/mcp/oauth/callback',
  'https://wwwxmake.com/oauth/cb/mcp',
  'https://us1.makexcelonis.com/oauth/cb/mcp',
  'https://eu1.makexcelonis.com/oauth/cb/mcp',
  'https://replitxcom/connectors/oauth/callback',
  'https://replit.com.evil.example/connectors/oauth/callback',
  'https://replit.com/connectors/oauth/callback/',
  'https://replit.com/connectors/oauth/callback?next=evil',
  'http://replit.com/connectors/oauth/callback',
  'https://connectors.replit.com/connect/callback',
  'https://boltxnew/mcp/oauth/callback',
  'https://bolt.new.evil.example/mcp/oauth/callback',
  'https://evil.bolt.new/mcp/oauth/callback',
  'https://bolt.new/mcp/oauth/callback/',
  'https://bolt.new/mcp/oauth/callback?next=evil',
  'http://bolt.new/mcp/oauth/callback',
  'https://bolt.new/mcp/oauth/other',
  'https://us.posthog.com/api/mcp_store/oauth_redirect',
  'https://us.posthog.com/api/mcp_store/oauth_redirect/?next=evil',
  'https://usposthog.com/api/mcp_store/oauth_redirect/',
  'https://us.posthog.com.evil.example/api/mcp_store/oauth_redirect/',
  'https://evil.us.posthog.com/api/mcp_store/oauth_redirect/',
  'http://us.posthog.com/api/mcp_store/oauth_redirect/',
  'http://eu.posthog.com/api/mcp_store/oauth_redirect/',
  'https://teamsxmicrosoft.com/api/platform/v1.0/oAuthRedirect',
  'https://teams.microsoft.com.evil.example/api/platform/v1.0/oAuthRedirect',
  'https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect/',
  'https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect?next=evil',
  'http://teams.microsoft.com/api/platform/v1.0/oAuthRedirect',
  'https://globalxconsent.azure-apim.net/redirect/abc',
  'https://global.consent.azure-apim.net.evil.example/redirect/abc',
  'https://global.consent.azure-apim.net/redirect/abc/def',
  'https://global.consent.azure-apim.net/redirect/abc?next=evil',
  'http://global.consent.azure-apim.net/redirect/abc',
  'https://global.consent.azure-apim.net/redirect',
  'https://musexai/api/hatch/oauth/callback',
  'https://muse.ai.evil.example/api/hatch/oauth/callback',
  'https://evil.muse.ai/api/hatch/oauth/callback',
  'https://muse.ai/api/hatch/oauth/callback/',
  'https://muse.ai/api/hatch/oauth/callback?next=evil',
  'http://muse.ai/api/hatch/oauth/callback',
  'https://muse.ai/api/hatch/oauth/other',
  'https://platformxmuse.ai/oauth/credential-test/callback',
  'https://platform.muse.ai.evil.example/oauth/credential-test/callback',
  'https://platform.muse.ai/oauth/credential-test/callback/',
  'https://platform.muse.ai/oauth/credential-test/callback?next=evil',
  'http://platform.muse.ai/oauth/credential-test/callback',
  'https://platform.muse.ai/api/hatch/oauth/callback',
];

const LOOPBACK_CONFUSION_CALLBACKS = [
  'http://localhost.evil.example:31337/callback',
  'http://127.0.0.1.evil.example:31337/callback',
  'http://localhost:31337@evil.example/callback',
  'http://@localhost:31337/callback',
  'http://user@localhost:31337/callback',
  'http://user:password@127.0.0.1:31337/callback',
];

const HOST_POLICY = 'https://*.corp.example.com/cb';
const AMBIGUOUS_HOST_CALLBACKS = [
  'https://outside\\.corp.example.com/cb',
  'https://outside%2eother.corp.example.com/cb',
  'https://outside%2Eother.corp.example.com/cb',
  'https://outside\t.corp.example.com/cb',
  'https://outside\n.corp.example.com/cb',
  'https://outside\r.corp.example.com/cb',
];
const NORMALIZED_PATH_CALLBACKS = [
  '.',
  '..',
  '%2e',
  '%2e%2e',
  '.%2E',
  '%2e.',
].map((segment) => `https://chatgpt.com/connector/oauth/${segment}`);

function buildConfig(
  overrides: Partial<OAuthProxyConfig> = {},
): OAuthProxyConfig {
  return {
    allowedRedirectUriPatterns: getConfig().oauthAllowedRedirectUriPatterns,
    baseUrl: 'http://127.0.0.1:18081',
    consentRequired: false,
    enableTokenSwap: false,
    scopes: ['email'],
    upstreamAuthorizationEndpoint: 'http://127.0.0.1:9/oauth/authorize',
    upstreamClientId: 'upstream-client-id',
    upstreamClientSecret: 'upstream-client-secret',
    upstreamTokenEndpoint: 'http://127.0.0.1:9/oauth/token',
    ...overrides,
  };
}

describe('Browserless OAuth redirect URI validation', () => {
  let originalAdditionalPatterns: string | undefined;
  let patterns: string[];

  it('bounds serialized UTF-8 registration metadata before persistence', async () => {
    const redis = new RedisMock() as unknown as Redis;
    const proxy = new BrowserlessOAuthProxy(
      buildConfig({
        encryptionKey: false,
        tokenStorage: new RedisTokenStorage(redis),
      }),
    );
    const request = {
      redirect_uris: ['http://localhost:1/cb'],
      client_name: '',
    };
    const overhead = Buffer.byteLength(JSON.stringify(request));
    const keysBefore = await redis.keys('mcp:oauth:client:*');
    const createdKeys: string[] = [];
    try {
      for (const name of ['x'.repeat(1000), 'x'.repeat(8192 - overhead)]) {
        const registration = await proxy.registerClient({
          ...request,
          client_name: name,
        });
        expect(registration.client_id).to.be.a('string');
        createdKeys.push(`mcp:oauth:client:${registration.client_id}`);
      }
      for (const name of [
        'x'.repeat(9000),
        'x'.repeat(8193 - overhead),
        'é'.repeat(4096),
      ]) {
        try {
          await proxy.registerClient({ ...request, client_name: name });
          expect.fail('accepted oversized metadata');
        } catch (error) {
          expect(error).to.be.instanceOf(OAuthProxyError);
          expect((error as OAuthProxyError).code).to.equal(
            'invalid_client_metadata',
          );
        }
      }
      expect(await redis.keys('mcp:oauth:client:*')).to.have.members([
        ...keysBefore,
        ...createdKeys,
      ]);
    } finally {
      proxy.destroy();
      if (createdKeys.length) await redis.del(...createdKeys);
      await redis.quit();
    }
  });

  it('bounds the client cache during registration and storage rehydration', async () => {
    const proxy = new BrowserlessOAuthProxy(
      buildConfig({ encryptionKey: false }),
    );
    const internals = proxy as unknown as {
      registeredClientsByClientId: Map<string, unknown>;
      stateStore: {
        getRegisteredClientByClientId(
          id: string,
        ): Promise<{ redirectUris: string[] }>;
      };
    };
    try {
      expect(internals.registeredClientsByClientId).to.be.instanceOf(Map);
      const ids: string[] = [];
      const redirect_uris = ['http://localhost:1/cb'];
      for (let i = 0; i < 5010; i++) {
        ids.push((await proxy.registerClient({ redirect_uris })).client_id);
      }
      expect(internals.registeredClientsByClientId.size).to.equal(5000);
      expect(internals.registeredClientsByClientId.has(ids[0])).to.equal(false);
      for (const id of ids.slice(0, 10)) {
        expect(
          (await internals.stateStore.getRegisteredClientByClientId(id))
            .redirectUris,
        ).to.deep.equal(redirect_uris);
        expect(internals.registeredClientsByClientId.size).to.equal(5000);
      }
    } finally {
      proxy.destroy();
    }
  });

  before(() => {
    originalAdditionalPatterns =
      process.env.OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS;
    delete process.env.OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS;
    patterns = getConfig().oauthAllowedRedirectUriPatterns;
  });

  after(() => {
    if (originalAdditionalPatterns === undefined) {
      delete process.env.OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS;
    } else {
      process.env.OAUTH_ADDITIONAL_REDIRECT_URI_PATTERNS =
        originalAdditionalPatterns;
    }
  });

  for (const redirectUri of [
    ...EXACT_CALLBACKS,
    ...WILDCARD_CALLBACKS,
    ...NOTION_CALLBACKS,
  ]) {
    it(`accepts configured callback ${redirectUri}`, () => {
      expect(isAllowedOAuthRedirectUri(redirectUri, patterns)).to.equal(true);
    });
  }

  for (const redirectUri of [
    ...LOOKALIKE_CALLBACKS,
    ...LOOPBACK_CONFUSION_CALLBACKS,
    'https://evil.example/callback',
    'not a URI',
  ]) {
    it(`rejects unsafe callback ${redirectUri}`, () => {
      expect(isAllowedOAuthRedirectUri(redirectUri, patterns)).to.equal(false);
    });
  }

  it('treats only * and ? as glob metacharacters', () => {
    expect(
      isAllowedOAuthRedirectUri('https://client.example/cb/a+b', [
        'https://client.example/cb/a+b',
      ]),
    ).to.equal(true);
    expect(
      isAllowedOAuthRedirectUri('https://client.example/cb/axb', [
        'https://client.example/cb/a+b',
      ]),
    ).to.equal(false);
    expect(
      isAllowedOAuthRedirectUri('https://client.example/cb/one', [
        'https://client.example/cb/*',
      ]),
    ).to.equal(true);
    expect(
      isAllowedOAuthRedirectUri('https://client.example/cb/one/two', [
        'https://client.example/cb/*',
      ]),
    ).to.equal(false);
    expect(
      isAllowedOAuthRedirectUri('https://client.example/cb/x', [
        'https://client.example/cb/?',
      ]),
    ).to.equal(true);
  });

  for (const redirectUri of AMBIGUOUS_HOST_CALLBACKS) {
    it(`rejects ambiguous hostname ${JSON.stringify(redirectUri)}`, () => {
      expect(isAllowedOAuthRedirectUri(redirectUri, [HOST_POLICY])).to.equal(
        false,
      );
    });
  }

  it('rejects dot segments that normalize a restricted callback path', () => {
    for (const redirectUri of NORMALIZED_PATH_CALLBACKS) {
      expect(
        isAllowedOAuthRedirectUri(redirectUri, patterns),
        redirectUri,
      ).to.equal(false);
    }
  });

  it('preserves configured hosts and raw path and port constraints', () => {
    for (const [redirectUri, pattern, expected] of [
      ['https://client.corp.example.com/cb', HOST_POLICY, true],
      ['https://cl%69ent.corp.example.com/cb', HOST_POLICY, true],
      [
        'https://CLIENT.corp.example.com/cb',
        'https://CLIENT.corp.example.com/cb',
        true,
      ],
      ['https://client.exämple.com/cb', 'https://*.exämple.com/cb', true],
      ['https://café.example/cb', 'https://*é.example/cb', true],
      ['https://xn--caf-dma.example/cb', 'https://xn--*.example/cb', true],
      [
        'https://xn--caf-dma%2eevil.example/cb',
        'https://xn--*.example/cb',
        false,
      ],
      ['http://127.0.0.1:3000/cb', 'http://127.0.*.1:*/cb', true],
      ['https://cl%69ent.example/cb', 'https://cl%69ent.example/cb', true],
      ['http://[::1]:3000/cb', 'http://[::1]:*/cb', true],
      ['https://client.example:443/cb', 'https://client.example:443/cb', true],
      ['https://client.example:443/cb', 'https://client.example/cb', false],
      ['https://client.example/cb/a%2Fb', 'https://client.example/cb/*', true],
      ['https://client.example/café/*', 'https://client.example/café/*', true],
      ['https://client.example/cb/é', 'https://client.example/cb/?', true],
      ['https://client.example/cb/[x]', 'https://client.example/cb/*', true],
      ['https://client.example/cb/%3F', 'https://client.example/cb/%3F', true],
      ['https://client.example/cb/a b', 'https://client.example/cb/a ?', true],
      ['https://client.example/cb/ ', 'https://client.example/cb/?', false],
      [
        'https://client.example/cb/.well-known',
        'https://client.example/cb/*',
        true,
      ],
      [
        'https://client.example/cb/../other',
        'https://client.example/other',
        false,
      ],
      ['https://client.example/cb\u0000', 'https://client.example/cb*', false],
      ['https://client.example/cb\u007f', 'https://client.example/cb*', false],
    ] as const) {
      expect(
        isAllowedOAuthRedirectUri(redirectUri, [pattern]),
        redirectUri,
      ).to.equal(expected);
    }
  });

  it('rejects ambiguous destinations at registration and when authorizing stored clients', async () => {
    const redis = new RedisMock() as unknown as Redis;
    const config = buildConfig({
      allowedRedirectUriPatterns: [
        HOST_POLICY,
        'https://chatgpt.com/connector/oauth/*',
      ],
      encryptionKey: false,
      tokenStorage: new RedisTokenStorage(redis),
    });
    // Populate Redis as an older deployment would have left it. Current
    // FastMCP also rejects some of these registrations before saving them.
    const storage = new RedisTokenStorage(redis);
    const hardened = new BrowserlessOAuthProxy(config);
    const originalKeys = new Set(await redis.keys('mcp:oauth:*'));
    try {
      for (const redirectUri of [
        ...AMBIGUOUS_HOST_CALLBACKS,
        ...NORMALIZED_PATH_CALLBACKS,
      ]) {
        const keysBefore = await redis.keys('mcp:oauth:client:*');
        try {
          await hardened.registerClient({ redirect_uris: [redirectUri] });
          expect.fail('accepted an ambiguous registration');
        } catch (error) {
          expect(error).to.be.instanceOf(OAuthProxyError);
          expect((error as OAuthProxyError).code).to.equal(
            'invalid_redirect_uri',
          );
        }
        expect(await redis.keys('mcp:oauth:client:*')).to.have.members(
          keysBefore,
        );

        const clientId = `legacy-${keysBefore.length}`;
        await storage.save(`client:${clientId}`, {
          callbackUrl: redirectUri,
          clientId,
          redirectUris: [redirectUri],
          registeredAt: new Date(),
        });
        try {
          await hardened.authorize({
            client_id: clientId,
            redirect_uri: redirectUri,
            response_type: 'code',
            state: 'client-state',
          });
          expect.fail('authorized an ambiguous stored callback');
        } catch (error) {
          expect(error).to.be.instanceOf(OAuthProxyError);
          expect((error as OAuthProxyError).code).to.equal('invalid_request');
        }
      }
      expect(await redis.keys('mcp:oauth:transaction:*')).to.deep.equal([]);
    } finally {
      hardened.destroy();
      const createdKeys = (await redis.keys('mcp:oauth:*')).filter(
        (key) => !originalKeys.has(key),
      );
      if (createdKeys.length) await redis.del(...createdKeys);
      await redis.quit();
    }
  });

  it('completes a configured wildcard callback without rewriting registration', async () => {
    const proxy = new BrowserlessOAuthProxy(
      buildConfig({ allowedRedirectUriPatterns: [HOST_POLICY] }),
    );
    const upstream = sinon.stub(globalThis, 'fetch').resolves(
      new Response(
        JSON.stringify({
          access_token: 'local-test-token',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );
    try {
      const redirectUri = 'https://cl%69ent.corp.example.com/cb';
      const registration = await proxy.registerClient({
        redirect_uris: [redirectUri],
      });
      expect(registration.redirect_uris).to.deep.equal([redirectUri]);
      const authorization = await proxy.authorize({
        client_id: registration.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        state: 'client-state',
      });
      const transactionId = new URL(
        authorization.headers.get('location')!,
      ).searchParams.get('state');
      const response = await proxy.handleCallback(
        new Request(
          `http://127.0.0.1:18081/oauth/callback?code=local-test-code&state=${transactionId}`,
        ),
      );
      expect(response.status).to.equal(302);
      const destination = new URL(response.headers.get('location')!);
      expect(destination.origin + destination.pathname).to.equal(
        'https://client.corp.example.com/cb',
      );
      expect(destination.searchParams.get('code')).to.be.a('string').and.not
        .empty;
      expect(destination.searchParams.get('state')).to.equal('client-state');
    } finally {
      upstream.restore();
      proxy.destroy();
    }
  });

  it('keeps wildcards inside their URL component boundaries', () => {
    const cases = [
      {
        redirectUri: 'https://client.corp.example.com/cb',
        pattern: 'https://*.corp.example.com/cb',
        expected: true,
      },
      {
        redirectUri: 'https://evil.example/a.corp.example.com/cb',
        pattern: 'https://*.corp.example.com/cb',
        expected: false,
      },
      {
        redirectUri: 'https://one.two.corp.example.com/cb',
        pattern: 'https://*.corp.example.com/cb',
        expected: false,
      },
      {
        redirectUri: 'https://client.example/cb/value',
        pattern: 'https://client.example/cb/*',
        expected: true,
      },
      {
        redirectUri: 'https://client.example/cb/one/two',
        pattern: 'https://client.example/cb/*',
        expected: false,
      },
      {
        redirectUri: 'https://client.example/cb/x',
        pattern: 'https://client.example/cb/?',
        expected: true,
      },
      {
        redirectUri: 'https://client.example/cb//',
        pattern: 'https://client.example/cb/?',
        expected: false,
      },
      {
        redirectUri: 'https://client.example/cb/value?next=attacker.example',
        pattern: 'https://client.example/cb/*',
        expected: false,
      },
      {
        redirectUri: 'https://client.example/cb/value#fragment',
        pattern: 'https://client.example/cb/*',
        expected: false,
      },
      {
        redirectUri: 'https://client.example/cb',
        pattern: '*',
        expected: false,
      },
      {
        redirectUri: 'https://client.example/cb',
        pattern: 'https://client.example:/cb',
        expected: false,
      },
    ];

    for (const { redirectUri, pattern, expected } of cases) {
      expect(
        isAllowedOAuthRedirectUri(redirectUri, [pattern]),
        `${pattern} against ${redirectUri}`,
      ).to.equal(expected);
    }
  });

  it('does not let a path glob reach the query or fragment', () => {
    // The shipped allowlist's only path wildcard. A glob that swallowed '?' or
    // '#' would widen it past the connector id it is meant to stand in for.
    expect(
      isAllowedOAuthRedirectUri(
        'https://chatgpt.com/connector/oauth/browserless',
        patterns,
      ),
    ).to.equal(true);

    for (const redirectUri of [
      'https://chatgpt.com/connector/oauth/x?code=stolen',
      'https://chatgpt.com/connector/oauth/x#fragment',
      'https://chatgpt.com/connector/oauth/#@evil.example',
      'https://chatgpt.com/connector/oauth/x?a=1#b',
    ]) {
      expect(
        isAllowedOAuthRedirectUri(redirectUri, patterns),
        redirectUri,
      ).to.equal(false);
    }
  });

  it('still allows loopback clients their own path, query, and fragment', () => {
    // hasExpectedLoopbackHost pins the host here, so the broad loopback path
    // costs nothing and desktop clients keep working.
    for (const redirectUri of [
      'http://localhost:3000/cb?state=1',
      'http://localhost:3000/cb#done',
      'http://127.0.0.1:8976/oauth/callback?x=1',
      // Root callback with no path at all — legal, and some clients use it.
      'http://localhost:3000',
      'http://localhost:3000?state=1',
      'http://localhost:3000#done',
      'http://127.0.0.1:8976?state=1',
      'http://localhost:3000/cb?x=a\\b',
      'http://127.0.0.1:8976/cb?x=a\tb',
    ]) {
      expect(
        isAllowedOAuthRedirectUri(redirectUri, patterns),
        redirectUri,
      ).to.equal(true);
    }
  });

  it('refuses a pattern whose glob would extend the host', () => {
    // The suffix is a path only when it starts with '/'. A glob placed straight
    // after the authority extends the HOST, so these patterns are ambiguous and
    // are dropped rather than honoured.
    expect(
      isAllowedOAuthRedirectUri('https://client.examplex', [
        'https://client.example?',
      ]),
    ).to.equal(false);
    expect(
      isAllowedOAuthRedirectUri('https://foo.comX/cb', ['https://foo.com?/cb']),
    ).to.equal(false);

    // A host glob is honoured, but it stops at every authority delimiter,
    // including the ones that start the query and the fragment.
    expect(
      isAllowedOAuthRedirectUri('https://client.example#fragment', [
        'https://client.example*',
      ]),
    ).to.equal(false);
    expect(
      isAllowedOAuthRedirectUri('https://client.example?next=1', [
        'https://client.example*',
      ]),
    ).to.equal(false);
    expect(
      isAllowedOAuthRedirectUri('https://client.exampleXYZ', [
        'https://client.example*',
      ]),
    ).to.equal(true);
  });

  it('refuses a non-loopback pattern that spells a fragment', () => {
    // RFC 6749 3.1.2 forbids a fragment on a redirect endpoint, so a pattern
    // carrying one describes no valid client and is dropped, not honoured.
    for (const pattern of [
      'https://client.example/cb#done',
      'https://client.example/cb*#done',
      'https://client.example/#',
    ]) {
      expect(
        isAllowedOAuthRedirectUri('https://client.example/cb#done', [pattern]),
        pattern,
      ).to.equal(false);
    }

    // Dropping the pattern must not drop the rest of the allowlist.
    expect(
      isAllowedOAuthRedirectUri('https://client.example/cb', [
        'https://client.example/cb#done',
        'https://client.example/cb',
      ]),
    ).to.equal(true);
  });

  it('keeps the loopback host pinned however permissive its path is', () => {
    // The permissive loopback suffix must not become a way past the host.
    for (const redirectUri of [
      'http://localhost:3000@evil.example/cb',
      'http://localhost.evil.example:3000?state=1',
      'http://localhost:3000.evil.example/cb',
    ]) {
      expect(
        isAllowedOAuthRedirectUri(redirectUri, patterns),
        redirectUri,
      ).to.equal(false);
    }
  });

  it('rejects an empty allowlist', () => {
    expect(isAllowedOAuthRedirectUri('http://localhost:3000', [])).to.equal(
      false,
    );
  });

  it('uses safe loopback defaults when patterns are undefined', () => {
    expect(
      isAllowedOAuthRedirectUri('http://localhost:3000/callback', undefined),
    ).to.equal(true);
    expect(
      isAllowedOAuthRedirectUri(
        'http://localhost.evil.example:3000/callback',
        undefined,
      ),
    ).to.equal(false);
  });

  it('does not let glob metacharacters extend a loopback hostname', () => {
    expect(
      isAllowedOAuthRedirectUri('http://localhost', ['http://localhost']),
    ).to.equal(true);
    expect(
      isAllowedOAuthRedirectUri('http://localhost.evil.example/callback', [
        'http://localhost*/callback',
      ]),
    ).to.equal(false);
    expect(
      isAllowedOAuthRedirectUri('http://127.0.0.1.evil.example/callback', [
        'http://127.0.0.1*/callback',
      ]),
    ).to.equal(false);
  });

  it('rejects empty userinfo even when a configured glob would match it', () => {
    expect(
      isAllowedOAuthRedirectUri('http://@localhost:31337/callback', [
        'http://*@localhost:*',
      ]),
    ).to.equal(false);
  });

  it('rejects every unsafe callback through the public DCR seam', async () => {
    const proxy = new BrowserlessOAuthProxy(buildConfig());
    try {
      for (const redirectUri of [
        ...LOOKALIKE_CALLBACKS,
        ...LOOPBACK_CONFUSION_CALLBACKS,
      ]) {
        try {
          await proxy.registerClient({ redirect_uris: [redirectUri] });
          expect.fail(`accepted ${redirectUri}`);
        } catch (error) {
          expect(error).to.be.instanceOf(OAuthProxyError);
          expect((error as OAuthProxyError).code).to.equal(
            'invalid_redirect_uri',
          );
        }
      }
    } finally {
      proxy.destroy();
    }
  });

  it('returns invalid_client_metadata for malformed redirect lists', async () => {
    const proxy = new BrowserlessOAuthProxy(buildConfig());
    const requests = [
      {},
      { redirect_uris: null },
      { redirect_uris: {} },
      { redirect_uris: 'https://api.devin.ai/mcp/oauth/callback' },
      { redirect_uris: [] },
    ];

    try {
      for (const request of requests) {
        try {
          await proxy.registerClient(
            request as unknown as Parameters<
              BrowserlessOAuthProxy['registerClient']
            >[0],
          );
          expect.fail(`accepted ${JSON.stringify(request)}`);
        } catch (error) {
          expect(error).to.be.instanceOf(OAuthProxyError);
          expect((error as OAuthProxyError).code).to.equal(
            'invalid_client_metadata',
          );
        }
      }
    } finally {
      proxy.destroy();
    }
  });

  it('registers the full VS Code redirect set and authorizes each callback', async () => {
    const proxy = new BrowserlessOAuthProxy(buildConfig());
    const redirectUris = [
      'https://insiders.vscode.dev/redirect',
      'https://vscode.dev/redirect',
      'http://127.0.0.1/',
      'http://127.0.0.1:33418/',
    ];
    try {
      const registration = await proxy.registerClient({
        client_name: 'VS Code test',
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
      expect(registration.redirect_uris).to.deep.equal(redirectUris);
      for (const redirectUri of redirectUris) {
        const response = await proxy.authorize({
          client_id: registration.client_id,
          code_challenge: 'pEBxCafD9QGkNN6MEtL_JBmM8tP-5jcOlDwInA2IYdc',
          code_challenge_method: 'S256',
          redirect_uri: redirectUri,
          response_type: 'code',
          state: 'client-state',
        });
        expect(response.status).to.equal(302);
        expect(response.headers.get('location')).to.include(
          '127.0.0.1:9/oauth/authorize',
        );
      }
    } finally {
      proxy.destroy();
    }
  });

  it("registers Replit's captured DCR request and authorizes its callback", async () => {
    const proxy = new BrowserlessOAuthProxy(buildConfig());
    const redirectUri = 'https://replit.com/connectors/oauth/callback';
    try {
      const registration = await proxy.registerClient({
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_name: 'Replit MCP Connector',
        client_uri: 'https://replit.com',
        logo_uri: 'https://cdn.replit.com/dotcom/favicon-rb-48.png',
        scope: '',
      });
      expect(registration.redirect_uris).to.deep.equal([redirectUri]);
      const response = await proxy.authorize({
        client_id: registration.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        code_challenge: 'pEBxCafD9QGkNN6MEtL_JBmM8tP-5jcOlDwInA2IYdc',
        code_challenge_method: 'S256',
        resource: 'http://127.0.0.1:18081/mcp',
        state: 'replit-state',
      });
      expect(response.status).to.equal(302);
      expect(response.headers.get('location')).to.include(
        '127.0.0.1:9/oauth/authorize',
      );
    } finally {
      proxy.destroy();
    }
  });

  for (const [client, redirectUri] of [
    ['Bolt', 'https://bolt.new/mcp/oauth/callback'],
    ['Claude', 'https://claude.ai/api/mcp/auth_callback'],
    ['Cursor', 'https://www.cursor.com/agents/mcp/oauth/callback'],
    ['Teams', TEAMS_CALLBACK],
    ['Power Platform', POWER_PLATFORM_CALLBACK],
    ['Muse', MUSE_CALLBACK],
    ['Muse credential test', MUSE_CREDENTIAL_TEST_CALLBACK],
  ]) {
    it(`registers and authorizes the ${client} callback with PKCE`, async () => {
      const proxy = new BrowserlessOAuthProxy(buildConfig());
      try {
        const registration = await proxy.registerClient({
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        });
        expect(registration.redirect_uris).to.deep.equal([redirectUri]);
        const response = await proxy.authorize({
          client_id: registration.client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: 'pEBxCafD9QGkNN6MEtL_JBmM8tP-5jcOlDwInA2IYdc',
          code_challenge_method: 'S256',
          resource: 'http://127.0.0.1:18081/mcp',
          state: 'client-state',
        });
        expect(response.status).to.equal(302);
        expect(response.headers.get('location')).to.include(
          '127.0.0.1:9/oauth/authorize',
        );
      } finally {
        proxy.destroy();
      }
    });
  }

  for (const redirectUri of POSTHOG_CALLBACKS) {
    it(`registers and authorizes the PostHog callback ${redirectUri}`, async () => {
      const proxy = new BrowserlessOAuthProxy(buildConfig());
      try {
        const registration = await proxy.registerClient({
          client_name: 'MCP Store by PostHog',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        });
        expect(registration.redirect_uris).to.deep.equal([redirectUri]);
        const response = await proxy.authorize({
          client_id: registration.client_id,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: 'pEBxCafD9QGkNN6MEtL_JBmM8tP-5jcOlDwInA2IYdc',
          code_challenge_method: 'S256',
          state: 'posthog-state',
        });
        expect(response.status).to.equal(302);
        expect(response.headers.get('location')).to.include(
          '127.0.0.1:9/oauth/authorize',
        );
      } finally {
        proxy.destroy();
      }
    });
  }

  it('does not persist a mixed valid and unsafe redirect list', async () => {
    const redis = new RedisMock() as unknown as Redis;
    const proxy = new BrowserlessOAuthProxy({
      ...buildConfig(),
      encryptionKey: false,
      tokenStorage: new RedisTokenStorage(redis),
    });

    try {
      try {
        await proxy.registerClient({
          redirect_uris: [EXACT_CALLBACKS[0], LOOKALIKE_CALLBACKS[0]],
        });
        expect.fail('accepted a mixed redirect list');
      } catch (error) {
        expect(error).to.be.instanceOf(OAuthProxyError);
        expect((error as OAuthProxyError).code).to.equal(
          'invalid_redirect_uri',
        );
      }
      expect(await redis.keys('mcp:oauth:client:*')).to.deep.equal([]);
    } finally {
      proxy.destroy();
      await redis.quit();
    }
  });

  for (const redirectUri of NOTION_CALLBACKS) {
    it(`registers and authorizes Notion's callback ${redirectUri} with PKCE`, async () => {
      const proxy = new BrowserlessOAuthProxy(buildConfig());
      try {
        const registration = await proxy.registerClient({
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        });
        expect(registration.redirect_uris).to.deep.equal([redirectUri]);
        const response = await proxy.authorize({
          client_id: registration.client_id,
          redirect_uri: redirectUri,
          code_challenge: 'pEBxCafD9QGkNN6MEtL_JBmM8tP-5jcOlDwInA2IYdc',
          code_challenge_method: 'S256',
          response_type: 'code',
          state: 'notion-state',
        });
        expect(response.status).to.equal(302);
        const location = new URL(response.headers.get('location')!);
        expect(location.origin + location.pathname).to.equal(
          'http://127.0.0.1:9/oauth/authorize',
        );
      } finally {
        proxy.destroy();
      }
    });
  }

  it('delegates valid and pre-existing loopback registrations with Redis storage', async () => {
    const redis = new RedisMock() as unknown as Redis;
    const proxy = new BrowserlessOAuthProxy({
      ...buildConfig(),
      encryptionKey: false,
      tokenStorage: new RedisTokenStorage(redis),
    });
    const previous = new OAuthProxy({
      ...buildConfig(),
      encryptionKey: false,
      tokenStorage: new RedisTokenStorage(redis),
    });

    try {
      const redirectUri = 'https://api.devin.ai/mcp/oauth/callback';
      const registration = await proxy.registerClient({
        redirect_uris: [redirectUri],
      });
      expect(
        await redis.get(`mcp:oauth:client:${registration.client_id}`),
      ).to.be.a('string');

      const response = await proxy.authorize({
        client_id: registration.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        state: 'client-state',
      });
      expect(response.status).to.equal(302);
      expect(response.headers.get('location')).to.include(
        '127.0.0.1:9/oauth/authorize',
      );
      for (const callback of [
        'http://localhost:3000/cb?x=a\\b',
        'http://127.0.0.1:8976/cb?x=a\tb',
      ]) {
        const stored = await previous.registerClient({
          redirect_uris: [callback],
        });
        const newlyRegistered = await proxy.registerClient({
          redirect_uris: [callback],
        });
        expect(newlyRegistered.redirect_uris).to.deep.equal([callback]);
        const authorized = await proxy.authorize({
          client_id: stored.client_id,
          redirect_uri: callback,
          response_type: 'code',
          state: 'client-state',
        });
        expect(authorized.status).to.equal(302);
        expect(new URL(authorized.headers.get('location')!).pathname).to.equal(
          '/oauth/authorize',
        );
      }
    } finally {
      proxy.destroy();
      previous.destroy();
      await redis.quit();
    }
  });

  it('revalidates a vulnerable pre-existing registration at authorize time', async () => {
    const redis = new RedisMock() as unknown as Redis;
    const storage = new RedisTokenStorage(redis);
    // Seed a client whose redirect URI the *current* hardened rules forbid, to
    // prove authorize() re-validates persisted records. Base fastmcp now escapes
    // the dot in its own allowlist glob, so it rejects this apix/api lookalike at
    // registerClient — model the pre-hardening (or looser-path) persistence by
    // configuring the seeding proxy to permit exactly this URI.
    const vulnerable = new OAuthProxy({
      ...buildConfig({
        allowedRedirectUriPatterns: ['https://apixdevin.ai/mcp/oauth/callback'],
      }),
      encryptionKey: false,
      tokenStorage: storage,
    });
    const hardened = new BrowserlessOAuthProxy({
      ...buildConfig(),
      encryptionKey: false,
      tokenStorage: storage,
    });

    try {
      const registration = await vulnerable.registerClient({
        redirect_uris: ['https://apixdevin.ai/mcp/oauth/callback'],
      });

      try {
        await hardened.authorize({
          client_id: registration.client_id,
          redirect_uri: 'https://apixdevin.ai/mcp/oauth/callback',
          response_type: 'code',
          state: 'client-state',
        });
        expect.fail('accepted a vulnerable persisted registration');
      } catch (error) {
        expect(error).to.be.instanceOf(OAuthProxyError);
        expect((error as OAuthProxyError).code).to.equal('invalid_request');
      }
    } finally {
      vulnerable.destroy();
      hardened.destroy();
      await redis.quit();
    }
  });
});
