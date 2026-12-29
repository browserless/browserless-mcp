import { expect } from 'chai';
import { z } from 'zod';
import {
  AgentCommandSchema,
  AgentToolParamsSchema,
  CompliantAgentToolParamsSchema,
  CompliantAgentCommandSchema,
  COMPLIANT_AGENT_METHODS,
  GenericCommandSchema,
  TypedAgentCommandSchema,
  basicAgentSurface,
  isTypedAgentMethod,
  profileField,
} from '../../src/tools/schemas.js';
import { AgentParamsSchema } from '../../src/tools/agent.js';
import { FunctionParamsSchema } from '../../src/tools/function.js';
import {
  PERSONA_FIELDS,
  ProxyOptionsSchema,
  PROXY_FIELDS,
} from '../../src/lib/agent-client.js';

describe('liveURL tab selection', () => {
  for (const schema of [AgentCommandSchema, CompliantAgentCommandSchema]) {
    it('retains optional target and mode and rejects unsupported values', () => {
      for (const mode of ['follow', 'tab']) {
        const command = { method: 'liveURL', params: { targetId: 'T1', mode } };
        expect(schema.parse(command)).to.deep.equal(command);
      }
      expect(schema.safeParse({ method: 'liveURL' }).success).to.equal(true);
      expect(
        schema.safeParse({ method: 'liveURL', params: { mode: 'full' } })
          .success,
      ).to.equal(false);
      expect(
        schema.safeParse({ method: 'liveURL', params: { targetId: '' } })
          .success,
      ).to.equal(false);
    });
  }
});

describe('agent session identifier validation', () => {
  it('trims session IDs before rejecting remaining unsafe characters on both surfaces', () => {
    for (const schema of [
      AgentToolParamsSchema,
      CompliantAgentToolParamsSchema,
    ]) {
      for (const char of [
        '\u0000',
        '\n',
        '\r',
        '\t',
        '\u001b',
        '\u0085',
        '\u202e',
        '\u2066',
        '\u200b',
        '\ufeff',
        '\u2028',
        '\u2029',
        '\u{e0001}',
      ]) {
        for (const sessionId of [
          char + 's:valid',
          's:bad' + char + 'id',
          's:valid' + char,
        ]) {
          expect(
            schema.safeParse({ commands: [{ method: 'close' }], sessionId })
              .success,
          ).to.equal(sessionId.trim() === 's:valid');
        }
      }
      for (const sessionId of [
        's:12345678-1234-1234-1234-123456789abc',
        'attach:browser-1',
        's:café😀',
        undefined,
      ]) {
        expect(
          schema.safeParse({ commands: [{ method: 'close' }], sessionId })
            .success,
        ).to.equal(true);
      }
      for (const sessionId of [
        's:12345678-1234-1234-1234-123456789abc\n',
        's:valid\t',
      ]) {
        expect(
          schema.parse({ commands: [{ method: 'close' }], sessionId })
            .sessionId,
        ).to.equal(sessionId.trim());
      }
    }
  });
});

describe('credential command schema dispatch', () => {
  it('points saved profile users at profile import', () => {
    expect(profileField('x').description).to.include('profile-import');
  });

  it('distinguishes typed, unknown and reserved methods', () => {
    expect(isTypedAgentMethod('saveSecret')).to.equal(true);
    expect(isTypedAgentMethod('fooBar')).to.equal(false);
    expect(isTypedAgentMethod('stripeLinkCheckout')).to.equal(false);
    const result = TypedAgentCommandSchema.safeParse({
      method: 'saveSecret',
      params: {},
    });
    expect(result.success).to.equal(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).to.deep.equal([
        ['params', 'title'],
        ['params', 'username'],
        ['params', 'password'],
      ]);
    }
    for (const schema of [GenericCommandSchema, AgentCommandSchema]) {
      expect(
        schema.parse({ method: 'fooBar', params: { a: 1 } }),
      ).to.deep.equal({ method: 'fooBar', params: { a: 1 } });
      expect(
        schema.safeParse({ method: 'stripeLinkCheckout', params: {} }).success,
      ).to.equal(false);
    }
  });

  it('points clients at the integration discovery tool', () => {
    const description = AgentToolParamsSchema.shape.integrationId.description;
    expect(description).to.include(
      'browserless_sessions { action: "integrations" }',
    );
    expect(description).not.to.include('GET /integrations/onepassword');
  });

  it('documents id-or-label on integrationId', () => {
    expect(AgentToolParamsSchema.shape.integrationId.description).to.include(
      "or the integration's label",
    );
  });

  it('documents the mail reference with a vault segment', () => {
    const loadSecret = TypedAgentCommandSchema.options.find(
      (option) => option.shape.method.value === 'loadSecret',
    )! as Extract<
      (typeof TypedAgentCommandSchema.options)[number],
      { shape: { method: { value: 'loadSecret' } } }
    >;
    expect(loadSecret.shape.params.shape.ref.description).to.include(
      'mail://<vault>/<item>/otp',
    );
  });
});

describe('reportProfileAuthentication schema', () => {
  const command = {
    method: 'reportProfileAuthentication',
    params: {
      targetId: 'T1',
      checkpointId: 'example.com:first-page',
      outcome: 'login_required',
      newLoginActivity: false,
    },
  };

  it('documents sign-in links without signed-in evidence as signed out', () => {
    const report = TypedAgentCommandSchema.options.find(
      (option) => option.shape.method.value === 'reportProfileAuthentication',
    )! as Extract<
      (typeof TypedAgentCommandSchema.options)[number],
      { shape: { method: { value: 'reportProfileAuthentication' } } }
    >;
    expect(report.shape.params.shape.outcome.description).to.include(
      'Log in or Sign in link',
    );
  });

  it('accepts all outcomes, optional targets and the checkpoint boundary', () => {
    expect(isTypedAgentMethod(command.method)).to.equal(true);
    for (const outcome of [
      'authenticated',
      'login_required',
      'challenge',
      'unknown',
    ]) {
      for (const targetId of ['T1', undefined]) {
        const input = {
          ...command,
          params: {
            ...command.params,
            outcome,
            targetId,
            checkpointId: 'a'.repeat(128),
          },
        };
        expect(TypedAgentCommandSchema.safeParse(input).success).to.equal(true);
        expect(AgentCommandSchema.safeParse(input).success).to.equal(true);
      }
    }
  });

  it('rejects malformed fields without falling through to generic commands', () => {
    for (const invalid of [
      { targetId: '' },
      { checkpointId: '' },
      { checkpointId: 'a'.repeat(129) },
      { outcome: 'logged_in' },
      { newLoginActivity: undefined },
      { newLoginActivity: 'yes' },
    ]) {
      const input = { ...command, params: { ...command.params, ...invalid } };
      expect(TypedAgentCommandSchema.safeParse(input).success).to.equal(false);
      expect(AgentCommandSchema.safeParse(input).success).to.equal(false);
    }
  });

  it('does not expose profile reporting on the compliant surface', () => {
    expect(CompliantAgentCommandSchema.safeParse(command).success).to.equal(
      false,
    );
    expect(COMPLIANT_AGENT_METHODS.has(command.method)).to.equal(false);
  });
});

describe('reportSkillOutcome schema', () => {
  it('preserves legacy reports, each bounded reason and attribution metadata', () => {
    for (const failure_reason of [
      undefined,
      'authentication_required',
      'site_changed',
      'blocked',
      'timeout',
      'missing_data',
      'incorrect_result',
      'unknown',
    ]) {
      const command = {
        method: 'reportSkillOutcome',
        params: {
          domain: 'example.com',
          task: 'search',
          success: false,
          ...(failure_reason ? { failure_reason } : {}),
          run_id: 'a'.repeat(64),
          skill_use_id: 'b'.repeat(64),
          loaded_version: 3,
        },
      };
      expect(AgentCommandSchema.parse(command)).to.deep.equal(command);
    }
    expect(
      AgentCommandSchema.safeParse({
        method: 'reportSkillOutcome',
        params: { domain: 'example.com', task: 'search', success: true },
      }).success,
    ).to.equal(true);
  });

  it('rejects malformed reports without falling through to generic commands', () => {
    for (const changes of [
      { failure_reason: null },
      { failure_reason: 1 },
      { failure_reason: {} },
      { failure_reason: 'https://private.example/?token=secret' },
      { success: true, failure_reason: 'timeout' },
      { success: 'false' },
      { domain: 1 },
      { task: {} },
      { domain: '' },
      { task: '' },
    ]) {
      expect(
        AgentCommandSchema.safeParse({
          method: 'reportSkillOutcome',
          params: {
            domain: 'example.com',
            task: 'search',
            success: false,
            ...changes,
          },
        }).success,
        JSON.stringify(changes),
      ).to.equal(false);
    }
  });
});

for (const [name, schema] of [
  ['AgentCommandSchema', AgentCommandSchema],
  ['CompliantAgentCommandSchema', CompliantAgentCommandSchema],
] as const) {
  describe(`${name} reportOutcome`, () => {
    it('accepts boolean verdicts and each fixed reason', () => {
      for (const success of [true, false]) {
        for (const reason of [
          undefined,
          'completed',
          'blocked_by_site',
          'captcha',
          'login_required',
          'timeout',
          'other',
        ]) {
          const command = {
            method: 'reportOutcome',
            params: { success, ...(reason ? { reason } : {}) },
          };
          expect(schema.parse(command)).to.deep.equal(command);
        }
      }
    });

    it('rejects malformed verdicts rather than using generic passthrough', () => {
      for (const params of [
        {},
        { success: 'yes' },
        { success: 1 },
        { success: true, reason: 'https://example.com?token=secret' },
      ]) {
        expect(
          schema.safeParse({ method: 'reportOutcome', params }).success,
        ).to.equal(false);
      }
    });
  });

  describe(`${name} navigation URLs`, () => {
    it('preserves HTTP and HTTPS URLs for navigation and new tabs', () => {
      for (const method of ['goto', 'createTab'] as const) {
        for (const url of ['http://example.com', 'https://example.com']) {
          expect(schema.parse({ method, params: { url } })).to.deep.equal({
            method,
            params: { url },
          });
        }
      }
    });

    it('rejects unsupported schemes and malformed goto URLs', () => {
      for (const url of [
        'file:///etc/passwd',
        'chrome://settings',
        'javascript:alert(1)',
        'ftp://host/',
        'ws://host/',
        'about:blank',
        'data:text/html,x',
        '//example.com',
        'not a url',
        '',
        '   ',
        'https://[',
      ]) {
        expect(
          schema.safeParse({ method: 'goto', params: { url } }).success,
          `should reject ${JSON.stringify(url)}`,
        ).to.equal(false);
      }
    });

    it('reports the expected schemes without echoing the rejected URL', () => {
      const result = schema.safeParse({
        method: 'goto',
        params: { url: 'file:///etc/passwd' },
      });
      expect(result.success).to.equal(false);
      if (!result.success) {
        // The extensible command union nests typed-command validation errors.
        expect(result.error.message).to.include(
          'url must be an http:// or https:// URL',
        );
        expect(result.error.message).not.to.include('file:///etc/passwd');
      }
    });

    it('preserves explicit about:blank and omitted new-tab URLs', () => {
      expect(
        schema.parse({ method: 'createTab', params: { url: 'about:blank' } }),
      ).to.deep.equal({ method: 'createTab', params: { url: 'about:blank' } });
      expect(schema.parse({ method: 'createTab', params: {} })).to.deep.equal({
        method: 'createTab',
        params: {},
      });
      expect(schema.parse({ method: 'createTab' })).to.deep.equal({
        method: 'createTab',
        params: {},
      });
    });

    it('rejects unsupported URLs in background tabs', () => {
      for (const url of [
        'file:///etc/passwd',
        'chrome://settings',
        'javascript:alert(1)',
        'about:blank#fragment',
        ' about:blank ',
      ]) {
        expect(
          schema.safeParse({
            method: 'createTab',
            params: { url, activate: false },
          }).success,
          `should reject ${JSON.stringify(url)}`,
        ).to.equal(false);
      }
    });

    it('trims navigation URLs without changing credentials, ports, or paths', () => {
      const url = '  https://user:pw@example.com:8443/a/b?c=1#d  ';
      expect(schema.parse({ method: 'goto', params: { url } })).to.deep.equal({
        method: 'goto',
        params: { url: 'https://user:pw@example.com:8443/a/b?c=1#d' },
      });
    });

    it('returns a validation failure rather than throwing for an unparseable URL', () => {
      expect(
        schema.safeParse({ method: 'goto', params: { url: 'ht!tp://[' } })
          .success,
      ).to.equal(false);
    });

    it('leaves private-address policy to the runtime', () => {
      // This schema validates URL schemes, not destination addresses.
      const url = 'http://169.254.169.254/';
      expect(schema.parse({ method: 'goto', params: { url } })).to.deep.equal({
        method: 'goto',
        params: { url },
      });
    });
  });
}

describe('ProxyOptionsSchema', () => {
  describe('proxyCountry', () => {
    it('normalizes uppercase ISO-2 to lowercase', () => {
      const parsed = ProxyOptionsSchema.parse({
        proxy: 'residential',
        proxyCountry: 'US',
      });
      expect(parsed.proxyCountry).to.equal('us');
    });

    it('accepts mixed case', () => {
      const parsed = ProxyOptionsSchema.parse({
        proxy: 'residential',
        proxyCountry: 'De',
      });
      expect(parsed.proxyCountry).to.equal('de');
    });

    it('rejects non-letter characters', () => {
      expect(() =>
        ProxyOptionsSchema.parse({
          proxy: 'residential',
          proxyCountry: 'u1',
        }),
      ).to.throw();
    });

    it('rejects length != 2', () => {
      expect(() =>
        ProxyOptionsSchema.parse({
          proxy: 'residential',
          proxyCountry: 'usa',
        }),
      ).to.throw();
      expect(() =>
        ProxyOptionsSchema.parse({
          proxy: 'residential',
          proxyCountry: 'u',
        }),
      ).to.throw();
    });
  });

  describe('externalProxyServer', () => {
    it('accepts http:// upstreams', () => {
      const parsed = ProxyOptionsSchema.parse({
        externalProxyServer: 'http://user:pass@host:8080',
      });
      expect(parsed.externalProxyServer).to.equal('http://user:pass@host:8080');
    });

    it('accepts https:// upstreams', () => {
      const parsed = ProxyOptionsSchema.parse({
        externalProxyServer: 'https://proxy.example.com',
      });
      expect(parsed.externalProxyServer).to.equal('https://proxy.example.com');
    });

    it('rejects non-http schemes', () => {
      for (const v of [
        'ftp://host/',
        'javascript:alert(1)',
        'ws://host/',
        'file:///etc/passwd',
      ]) {
        expect(
          () => ProxyOptionsSchema.parse({ externalProxyServer: v }),
          `should reject ${v}`,
        ).to.throw();
      }
    });
  });

  describe('dependent-field refinement', () => {
    const tierCases: Array<[string, Record<string, unknown>, boolean]> = [
      ['residential preset', { proxy: 'residential', proxyPreset: 'px' }, true],
      ['datacenter geo', { proxy: 'datacenter', proxyCountry: 'us' }, true],
      ['datacenter sticky', { proxy: 'datacenter', proxySticky: true }, true],
      ['datacenter preset', { proxy: 'datacenter', proxyPreset: 'px' }, false],
      [
        'external preset',
        { externalProxyServer: 'http://host', proxyPreset: 'px' },
        false,
      ],
      ['orphan preset', { proxyPreset: 'px' }, false],
    ];

    for (const [name, value, accepted] of tierCases) {
      it(`${accepted ? 'accepts' : 'rejects'} ${name}`, () => {
        expect(ProxyOptionsSchema.safeParse(value).success).to.equal(accepted);
      });
    }

    it('accepts an empty object', () => {
      expect(() => ProxyOptionsSchema.parse({})).to.not.throw();
    });

    it('accepts proxy alone', () => {
      expect(() =>
        ProxyOptionsSchema.parse({ proxy: 'residential' }),
      ).to.not.throw();
    });

    it('accepts datacenter with geo and sticky fields', () => {
      expect(() =>
        ProxyOptionsSchema.parse({
          proxy: 'datacenter',
          proxyCountry: 'us',
          proxySticky: true,
        }),
      ).to.not.throw();
    });

    it('accepts externalProxyServer alone', () => {
      expect(() =>
        ProxyOptionsSchema.parse({
          externalProxyServer: 'http://host/',
        }),
      ).to.not.throw();
    });

    it('accepts proxy + geo fields', () => {
      expect(() =>
        ProxyOptionsSchema.parse({
          proxy: 'residential',
          proxyCountry: 'us',
          proxySticky: true,
        }),
      ).to.not.throw();
    });

    it('accepts externalProxyServer + geo fields', () => {
      expect(() =>
        ProxyOptionsSchema.parse({
          externalProxyServer: 'http://host/',
          proxyCountry: 'us',
        }),
      ).to.not.throw();
    });

    it('rejects geo field without proxy or externalProxyServer', () => {
      expect(() => ProxyOptionsSchema.parse({ proxyCountry: 'us' })).to.throw();
      expect(() =>
        ProxyOptionsSchema.parse({ proxyState: 'new_york' }),
      ).to.throw();
      expect(() =>
        ProxyOptionsSchema.parse({ proxyCity: 'denver' }),
      ).to.throw();
      expect(() => ProxyOptionsSchema.parse({ proxySticky: true })).to.throw();
      expect(() =>
        ProxyOptionsSchema.parse({ proxyLocaleMatch: true }),
      ).to.throw();
      expect(() =>
        ProxyOptionsSchema.parse({ proxyPreset: 'px_amazon01' }),
      ).to.throw();
    });
  });

  describe('PROXY_FIELDS', () => {
    it('exposes every field declared on the schema', () => {
      expect(PROXY_FIELDS).to.have.members([
        'proxy',
        'proxyCountry',
        'proxyState',
        'proxyCity',
        'proxySticky',
        'proxyLocaleMatch',
        'proxyPreset',
        'externalProxyServer',
      ]);
    });
  });
});

describe('AgentParamsSchema.proxy', () => {
  it('passes a valid proxy object through unchanged (case-normalized)', () => {
    const parsed = AgentParamsSchema.parse({
      method: 'goto',
      params: { url: 'https://example.com' },
      proxy: {
        proxy: 'residential',
        proxyCountry: 'US',
        proxySticky: true,
      },
    });
    expect(parsed.proxy).to.deep.equal({
      proxy: 'residential',
      proxyCountry: 'us',
      proxySticky: true,
    });
  });

  it('accepts omitted proxy', () => {
    const parsed = AgentParamsSchema.parse({
      method: 'goto',
      params: { url: 'https://example.com' },
    });
    expect(parsed.proxy).to.be.undefined;
  });

  it('accepts explicit plan capability requirements', () => {
    const parsed = AgentParamsSchema.parse({
      method: 'snapshot',
      requiredCapabilities: ['vision', 'os-spoofing'],
    });

    expect(parsed.requiredCapabilities).to.deep.equal([
      'vision',
      'os-spoofing',
    ]);
  });
});

describe('AgentParamsSchema persona', () => {
  it('accepts every persona option on the top-level Agent surface', () => {
    const desktop = AgentParamsSchema.parse({
      method: 'goto',
      params: { url: 'https://example.com' },
      emulationOs: 'windows',
      screen: '1920x1080',
      deviceScaleFactor: 1.25,
      deviceSlot: 3,
    });
    const android = AgentParamsSchema.parse({
      method: 'goto',
      params: { url: 'https://example.com' },
      emulationOs: 'android',
      emulatedDevice: 'pixel-8',
    });
    const ipad = AgentParamsSchema.parse({
      method: 'goto',
      params: { url: 'https://example.com' },
      emulationOs: 'ios',
      deviceType: 'tablet',
    });
    expect(desktop.deviceSlot).to.equal(3);
    expect(android.emulatedDevice).to.equal('pixel-8');
    expect(ipad.emulationOs).to.equal('ios');
    expect(ipad.deviceType).to.equal('tablet');
    expect(PERSONA_FIELDS).to.have.members([
      'emulationOs',
      'emulatedDevice',
      'deviceType',
      'screen',
      'deviceScaleFactor',
      'deviceSlot',
    ]);
  });

  it('advertises ios and the phone/tablet device kind in the tool JSON schema', () => {
    const json = z.toJSONSchema(AgentToolParamsSchema, { io: 'input' }) as {
      properties: Record<string, { enum?: string[] }>;
    };
    expect(json.properties.emulationOs.enum).to.include('ios');
    expect(json.properties.deviceType.enum).to.deep.equal(['phone', 'tablet']);
  });

  it('advertises rationale as required but still accepts calls without it', () => {
    const json = z.toJSONSchema(AgentToolParamsSchema, { io: 'input' }) as {
      required?: string[];
    };
    expect(json.required).to.deep.equal(['rationale']);
    for (const schema of [AgentParamsSchema, AgentToolParamsSchema]) {
      const parsed = schema.safeParse({ method: 'goto', params: {} });
      expect(parsed.success).to.equal(true);
      expect(parsed.data?.rationale).to.equal('');
    }
  });

  it('enforces iOS and device-kind persona relationships on both agent surfaces', () => {
    const cases: Array<[string, Record<string, unknown>, boolean, string?]> = [
      ['iOS device', { emulationOs: 'ios', emulatedDevice: 'iphone-16' }, true],
      ['iOS tablet', { emulationOs: 'ios', deviceType: 'tablet' }, true],
      [
        'iOS tablet named iPad',
        {
          emulationOs: 'ios',
          emulatedDevice: 'ipad-pro-11',
          deviceType: 'tablet',
        },
        true,
      ],
      ['iOS phone explicit', { emulationOs: 'ios', deviceType: 'phone' }, true],
      [
        'Android phone (no-op)',
        { emulationOs: 'android', deviceType: 'phone' },
        true,
      ],
      [
        'Android tablet',
        { emulationOs: 'android', deviceType: 'tablet' },
        false,
        'Android accepts only "phone"',
      ],
      [
        'kind without OS',
        { deviceType: 'phone' },
        false,
        'deviceType requires emulationOs',
      ],
      [
        'kind on desktop',
        { emulationOs: 'windows', deviceType: 'phone' },
        false,
      ],
      [
        'kind with desktop alias',
        { os: 'windows', deviceType: 'tablet' },
        false,
      ],
      ['unknown kind', { emulationOs: 'ios', deviceType: 'laptop' }, false],
      ['wrong case kind', { emulationOs: 'ios', deviceType: 'Tablet' }, false],
      [
        'non-string kind',
        { emulationOs: 'ios', deviceType: ['tablet'] },
        false,
      ],
      [
        'device on desktop',
        { emulationOs: 'windows', emulatedDevice: 'pixel-8' },
        false,
      ],
      ['screen on iOS', { emulationOs: 'ios', screen: '1920x1080' }, false],
      ['slot on iOS', { emulationOs: 'ios', deviceSlot: 2 }, false],
      ['os alias iOS', { os: 'ios' }, false],
    ];
    for (const schema of [AgentParamsSchema, AgentToolParamsSchema]) {
      for (const [name, extra, accepted, message] of cases) {
        const result = schema.safeParse({ method: 'snapshot', ...extra });
        expect(result.success, name).to.equal(accepted);
        if (message) {
          expect(
            result.error?.issues.map((issue) => issue.message).join('\n'),
            name,
          ).to.include(message);
        }
      }
    }
  });

  it('accepts only the OS alongside profile creation for iOS personas', () => {
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      [
        'profile creation with OS only',
        { createProfile: { name: 'demo' }, emulationOs: 'ios' },
        true,
      ],
      [
        'profile creation with kind',
        {
          createProfile: { name: 'demo' },
          emulationOs: 'ios',
          deviceType: 'tablet',
        },
        false,
      ],
    ];
    for (const schema of [AgentParamsSchema, AgentToolParamsSchema]) {
      for (const [name, extra, accepted] of cases) {
        expect(
          schema.safeParse({
            commands: [
              { method: 'goto', params: { url: 'https://example.com' } },
            ],
            ...extra,
          }).success,
          name,
        ).to.equal(accepted);
      }
    }
  });

  it('normalizes surrounding whitespace in a desktop screen', () => {
    const parsed = AgentParamsSchema.parse({
      method: 'snapshot',
      emulationOs: 'windows',
      screen: ' 1920x1080 ',
    });

    expect(parsed.screen).to.equal('1920x1080');
  });

  it('enforces device and slot persona relationships locally', () => {
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      [
        'Android device',
        { emulationOs: 'android', emulatedDevice: 'pixel-8' },
        true,
      ],
      ['device without OS', { emulatedDevice: 'pixel-8' }, false],
      [
        'device on desktop',
        { emulationOs: 'windows', emulatedDevice: 'pixel-8' },
        false,
      ],
      ['desktop slot', { emulationOs: 'windows', deviceSlot: 2 }, true],
      ['slot without OS', { deviceSlot: 2 }, false],
      ['slot on Android', { emulationOs: 'android', deviceSlot: 2 }, false],
      ['desktop screen', { emulationOs: 'windows', screen: '1920x1080' }, true],
      [
        'desktop screen with OS alias',
        { os: 'windows', screen: '1920x1080' },
        true,
      ],
      [
        'malformed desktop screen',
        { emulationOs: 'windows', screen: 'wide' },
        false,
      ],
      [
        'undersized desktop screen',
        { emulationOs: 'windows', screen: '320x200' },
        false,
      ],
      [
        'oversized desktop screen',
        { emulationOs: 'windows', screen: '8000x8000' },
        false,
      ],
      ['screen without OS', { screen: '1920x1080' }, false],
      [
        'screen on Android',
        { emulationOs: 'android', screen: '1920x1080' },
        false,
      ],
      [
        'desktop screen with DPR',
        {
          emulationOs: 'windows',
          screen: '1920x1080',
          deviceScaleFactor: 1.25,
        },
        true,
      ],
      [
        'DPR without screen',
        { emulationOs: 'windows', deviceScaleFactor: 1.25 },
        false,
      ],
      [
        'DPR without OS',
        { screen: '1920x1080', deviceScaleFactor: 1.25 },
        false,
      ],
    ];
    for (const [name, extra, accepted] of cases) {
      expect(
        AgentParamsSchema.safeParse({ method: 'snapshot', ...extra }).success,
        name,
      ).to.equal(accepted);
    }
  });

  it('rejects unknown operating systems, DPRs, and invalid slots', () => {
    for (const extra of [
      { emulationOs: 'plan9' },
      { deviceScaleFactor: 2 },
      { deviceSlot: -1 },
      { deviceSlot: 1.5 },
    ]) {
      expect(() =>
        AgentParamsSchema.parse({
          method: 'goto',
          params: { url: 'https://example.com' },
          ...extra,
        }),
      ).to.throw();
    }
  });

  it('enforces the persona creation relationship matrix', () => {
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ['persona launch', { emulationOs: 'windows' }, true],
      ['profile creation', { createProfile: { name: 'demo' } }, true],
      [
        'profile creation with OS alias',
        { createProfile: { name: 'demo' }, emulationOs: 'windows' },
        true,
      ],
      [
        'profile creation with additional persona state',
        {
          createProfile: { name: 'demo' },
          emulationOs: 'windows',
          screen: '1920x1080',
        },
        false,
      ],
    ];
    for (const [name, extra, accepted] of cases) {
      expect(
        AgentParamsSchema.safeParse({
          commands: [
            { method: 'goto', params: { url: 'https://example.com' } },
          ],
          ...extra,
        }).success,
        name,
      ).to.equal(accepted);
    }
  });

  it('accepts matching OS aliases and rejects conflicting aliases', () => {
    expect(
      AgentParamsSchema.safeParse({
        method: 'snapshot',
        os: 'windows',
        emulationOs: 'windows',
      }).success,
    ).to.equal(true);
    expect(
      AgentParamsSchema.safeParse({
        method: 'snapshot',
        os: 'macos',
        emulationOs: 'windows',
      }).success,
    ).to.equal(false);
  });
});

describe('AgentParamsSchema recording batches', () => {
  it('rejects recording during profile creation', () => {
    expect(
      AgentParamsSchema.safeParse({
        createProfile: { name: 'demo' },
        record: true,
        method: 'snapshot',
      }).success,
    ).to.equal(false);
    expect(
      AgentParamsSchema.safeParse({
        createProfile: { name: 'demo' },
        record: false,
        method: 'snapshot',
      }).success,
    ).to.equal(true);
  });

  it('requires stopRecording to be final except before close', () => {
    expect(
      AgentParamsSchema.safeParse({
        commands: [
          { method: 'stopRecording', params: {} },
          { method: 'snapshot', params: {} },
        ],
      }).success,
    ).to.equal(false);
    expect(
      AgentParamsSchema.safeParse({
        commands: [
          { method: 'stopRecording', params: {} },
          { method: 'close', params: {} },
        ],
      }).success,
    ).to.equal(true);
  });
});

// The shared `profileField` helper refines profile names to reject NUL
// characters — the session-key separator in agent-client.ts is '\u0000',
// so a profile containing NUL could collide with another key. These tests
// lock that refinement in across any schema that uses profileField.
describe('profile field (shared profileField helper)', () => {
  it('accepts a normal profile name', () => {
    const parsed = AgentParamsSchema.parse({
      method: 'goto',
      params: { url: 'https://example.com' },
      profile: 'user123',
    });
    expect(parsed.profile).to.equal('user123');
  });

  it('accepts a profile name omitted', () => {
    const parsed = FunctionParamsSchema.parse({ code: 'x' });
    expect(parsed.profile).to.be.undefined;
  });

  it('rejects a profile name containing NUL (agent schema)', () => {
    const result = AgentParamsSchema.safeParse({
      method: 'goto',
      params: { url: 'https://example.com' },
      profile: 'bad\u0000name',
    });
    expect(result.success).to.equal(false);
  });

  it('rejects a profile name containing NUL (function schema)', () => {
    const result = FunctionParamsSchema.safeParse({
      code: 'x',
      profile: 'bad\u0000name',
    });
    expect(result.success).to.equal(false);
  });

  it('rejects an empty profile name', () => {
    const result = FunctionParamsSchema.safeParse({
      code: 'x',
      profile: '',
    });
    expect(result.success).to.equal(false);
  });

  it('trims surrounding whitespace from a profile name', () => {
    const parsed = AgentParamsSchema.parse({
      method: 'goto',
      params: { url: 'https://example.com' },
      profile: '  my-login  ',
    });
    expect(parsed.profile).to.equal('my-login');
  });

  it('rejects a whitespace-only profile name', () => {
    // After .trim() a whitespace-only value is empty, so .min(1) rejects it.
    const result = AgentParamsSchema.safeParse({
      method: 'goto',
      params: { url: 'https://example.com' },
      profile: '   ',
    });
    expect(result.success).to.equal(false);
  });
});

describe('loadSecret command', () => {
  it('accepts a loadSecret command with ref + selector', () => {
    const parsed = AgentParamsSchema.parse({
      commands: [
        {
          method: 'loadSecret',
          params: {
            ref: 'op://Automation/imdb/password',
            selector: 'input#ap_password',
          },
        },
      ],
    });
    const cmd = parsed.commands?.[0];
    expect(cmd?.method).to.equal('loadSecret');
    expect((cmd?.params as { ref?: string })?.ref).to.equal(
      'op://Automation/imdb/password',
    );
  });

  it('accepts a loadSecret command with ref only (selector optional)', () => {
    const result = AgentParamsSchema.safeParse({
      commands: [
        {
          method: 'loadSecret',
          params: { ref: 'op://Automation/imdb/username' },
        },
      ],
    });
    expect(result.success).to.equal(true);
  });

  it('rejects a loadSecret command missing ref', () => {
    const result = AgentParamsSchema.safeParse({
      commands: [
        { method: 'loadSecret', params: { selector: 'input#ap_email' } },
      ],
    });
    expect(result.success).to.equal(false);
  });
});

describe('signInStatus command', () => {
  it('defaults omitted params and accepts integer timeouts at both bounds', () => {
    expect(
      TypedAgentCommandSchema.parse({ method: 'signInStatus' }),
    ).to.deep.equal({
      method: 'signInStatus',
      params: {},
    });
    for (const timeout of [0, 10000, 30000]) {
      const command = { method: 'signInStatus', params: { timeout } };
      expect(AgentCommandSchema.parse(command)).to.deep.equal(command);
    }
  });

  it('rejects invalid params without falling back to generic dispatch', () => {
    for (const params of [
      { timeout: -1 },
      { timeout: 30001 },
      { timeout: 0.5 },
      { timeout: '10000' },
      { selector: 'input' },
    ]) {
      const command = { method: 'signInStatus', params };
      expect(
        AgentCommandSchema.safeParse(command).success,
        JSON.stringify(params),
      ).to.equal(false);
    }
  });

  it('does not expose the vault sign-in check on the compliant surface', () => {
    expect(COMPLIANT_AGENT_METHODS.has('signInStatus')).to.equal(false);
    expect(
      CompliantAgentCommandSchema.safeParse({ method: 'signInStatus' }).success,
    ).to.equal(false);
  });
});

describe('clearSecrets command', () => {
  it('accepts clearSecrets with params omitted or empty', () => {
    for (const command of [
      { method: 'clearSecrets' },
      { method: 'clearSecrets', params: {} },
    ]) {
      expect(
        AgentParamsSchema.safeParse({ commands: [command] }).success,
        `batch: ${JSON.stringify(command)}`,
      ).to.equal(true);
      expect(
        AgentParamsSchema.safeParse(command).success,
        `single: ${JSON.stringify(command)}`,
      ).to.equal(true);
    }
  });

  it('rejects unexpected clearSecrets params through the typed command arm', () => {
    const result = AgentParamsSchema.safeParse({
      commands: [
        { method: 'clearSecrets', params: { unexpected: 'not-allowed' } },
      ],
    });
    expect(result.success).to.equal(false);
  });

  it('rejects unexpected clearSecrets params in single-command form', () => {
    for (const schema of [AgentParamsSchema, AgentToolParamsSchema]) {
      for (const commands of [undefined, []]) {
        const result = schema.safeParse({
          method: 'clearSecrets',
          params: { unexpected: 'not-allowed' },
          commands,
        });
        expect(result.success).to.equal(false);
      }
    }
  });

  it('describes when clearSecrets is needed in the published command schema', () => {
    const schema = JSON.stringify(AgentCommandSchema.toJSONSchema());
    expect(schema).to.include('clearSecrets');
    expect(schema).to.include('Re-enable snapshot');
    expect(schema).to.include('secret-bearing content is gone from all tabs');
    expect(schema).to.include('Navigation alone does not unlock captures');
    expect(schema).to.include('replay remains masked');
  });
});

describe('browserless_agent tool schema (OpenAI hosted-MCP import)', () => {
  // The tool advertises AgentToolParamsSchema, whose `commands` is a flat shape
  // rather than the rich per-command discriminated union. That union renders to
  // a JSON Schema too deep/large for OpenAI's hosted-MCP tool import, which
  // rejects the whole tools/list with 424 and takes down every hosted-agent
  // flow. run() re-validates against AgentParamsSchema, so the full per-command
  // contract is still enforced — these tests pin both halves of that split.
  const strictParamCase = {
    commands: [
      { method: 'clearSecrets', params: { unexpected: 'not-allowed' } },
    ],
  };

  it('advertises a flat commands schema (no inlined per-command union)', () => {
    expect(
      AgentToolParamsSchema.safeParse(strictParamCase).success,
      'tool schema must stay flat so OpenAI can import the tool list',
    ).to.equal(true);
    expect(
      AgentParamsSchema.safeParse(strictParamCase).success,
      'the full contract stays strict (enforced in run())',
    ).to.equal(false);
  });

  it('still enforces top-level invariants (profile vs createProfile)', () => {
    expect(
      AgentToolParamsSchema.safeParse({
        profile: 'github',
        createProfile: { name: 'github' },
      }).success,
    ).to.equal(false);
  });
});

describe('saveSecret command', () => {
  const requiredParams = {
    title: 'Example login',
    username: 'user@example.com',
    password: 'synthetic-password',
  };

  it('accepts a saveSecret command with all fields', () => {
    const parsed = AgentParamsSchema.parse({
      commands: [
        {
          method: 'saveSecret',
          params: {
            ...requiredParams,
            vault: 'Automation',
            website: 'https://example.com',
            rejectDuplicate: true,
          },
        },
      ],
    });
    const cmd = parsed.commands?.[0];
    expect(cmd?.method).to.equal('saveSecret');
    expect((cmd?.params as { vault?: string })?.vault).to.equal('Automation');
    expect(cmd?.params).to.have.property('rejectDuplicate', true);
  });

  it('accepts a saveSecret command without a website', () => {
    const result = AgentParamsSchema.safeParse({
      commands: [{ method: 'saveSecret', params: requiredParams }],
    });
    expect(result.success).to.equal(true);
  });

  it('accepts a saveSecret command without a vault', () => {
    const result = AgentParamsSchema.safeParse({
      commands: [{ method: 'saveSecret', params: requiredParams }],
    });
    expect(result.success).to.equal(true);
    if (result.success) {
      expect(result.data.commands?.[0].params).not.to.have.property('vault');
    }
  });

  for (const [name, vault] of [
    ['empty', ''],
    ['non-string', 42],
  ]) {
    it(`rejects an ${name} vault`, () => {
      expect(
        AgentParamsSchema.safeParse({
          commands: [
            { method: 'saveSecret', params: { ...requiredParams, vault } },
          ],
        }).success,
      ).to.equal(false);
    });
  }

  it('rejects missing required fields without falling back to the generic schema', () => {
    for (const field of ['title', 'username', 'password'] as const) {
      const params: Partial<typeof requiredParams> = { ...requiredParams };
      delete params[field];
      const result = AgentParamsSchema.safeParse({
        commands: [{ method: 'saveSecret', params }],
      });
      expect(result.success, `missing ${field}`).to.equal(false);
    }
  });

  it('rejects empty required fields', () => {
    for (const field of ['title', 'username', 'password'] as const) {
      const result = AgentParamsSchema.safeParse({
        commands: [
          {
            method: 'saveSecret',
            params: { ...requiredParams, [field]: '' },
          },
        ],
      });
      expect(result.success, `empty ${field}`).to.equal(false);
    }
  });

  it('rejects a non-string website', () => {
    const result = AgentParamsSchema.safeParse({
      commands: [
        {
          method: 'saveSecret',
          params: { ...requiredParams, website: 42 },
        },
      ],
    });
    expect(result.success).to.equal(false);
  });
});

describe('vault item commands', () => {
  it('accepts typed vault commands but excludes them from the compliant agent', () => {
    for (const command of [
      { method: 'findSecrets', params: { query: 'example', limit: 50 } },
      {
        method: 'updateSecret',
        params: { vaultId: 'v', itemId: 'i', website: 'https://example.test' },
      },
    ]) {
      expect(TypedAgentCommandSchema.parse(command)).to.deep.equal(command);
      expect(CompliantAgentCommandSchema.safeParse(command).success).to.equal(
        false,
      );
    }
  });

  it('rejects malformed vault commands without a generic fallback', () => {
    for (const command of [
      ...[0, 51].map((limit) => ({
        method: 'findSecrets',
        params: { query: 'example', limit },
      })),
      { method: 'updateSecret', params: { vaultId: 'v', title: 't' } },
      { method: 'updateSecret', params: { itemId: 'i', title: 't' } },
      { method: 'updateSecret', params: { vaultId: 'v', itemId: 'i' } },
      {
        method: 'updateSecret',
        params: { vaultId: 'v', itemId: 'i', website: '' },
      },
    ]) {
      expect(
        AgentCommandSchema.safeParse(command).success,
        JSON.stringify(command),
      ).to.equal(false);
    }
  });
});

describe('createProfile field', () => {
  it('accepts a createProfile object on its own', () => {
    const parsed = AgentParamsSchema.parse({
      createProfile: { name: 'github' },
      commands: [
        { method: 'goto', params: { url: 'https://github.com/login' } },
      ],
    });
    expect(parsed.createProfile?.name).to.equal('github');
  });

  it('rejects createProfile and profile together (mutually exclusive)', () => {
    const result = AgentParamsSchema.safeParse({
      profile: 'github',
      createProfile: { name: 'github' },
    });
    expect(result.success).to.equal(false);
  });

  it('rejects a createProfile name containing whitespace, /, ?, or #', () => {
    for (const name of ['has space', 'a/b', 'a?b', 'a#b']) {
      const result = AgentParamsSchema.safeParse({ createProfile: { name } });
      expect(result.success, name).to.equal(false);
    }
  });
});

describe('AgentParamsSchema click coordinates', () => {
  const parseClick = (params: Record<string, unknown>): boolean =>
    AgentParamsSchema.safeParse({
      rationale: 'test',
      commands: [{ method: 'click', params }],
    }).success;

  it('keeps waitUntil and timeout through per-command validation', () => {
    const command = {
      method: 'click',
      params: { selector: 'button#go', waitUntil: 'load', timeout: 10000 },
    };
    expect(TypedAgentCommandSchema.parse(command)).to.deep.equal(command);
  });

  it('rejects a waitUntil the server does not accept on click', () => {
    expect(
      parseClick({ selector: 'button#go', waitUntil: 'domcontentloaded' }),
    ).to.equal(false);
  });

  it('accepts a selector alone', () => {
    expect(parseClick({ selector: 'button#go' })).to.equal(true);
  });

  it('accepts both x and y without a selector', () => {
    expect(parseClick({ x: 10, y: 20 })).to.equal(true);
  });

  it('rejects x without y', () => {
    expect(parseClick({ x: 10 })).to.equal(false);
  });

  it('rejects a selector combined with a coordinate', () => {
    expect(parseClick({ selector: 'button#go', x: 10 })).to.equal(false);
    expect(parseClick({ selector: 'button#go', x: 10, y: 20 })).to.equal(false);
  });

  it('rejects an empty params object', () => {
    expect(parseClick({})).to.equal(false);
  });
});

describe('open source agent surface', () => {
  type Schema = {
    properties: {
      method: { enum: string[] };
      commands: { items: { properties: { method: { enum: string[] } } } };
    };
  };

  it('adds only liveURL when the endpoint has live URLs', () => {
    const base = basicAgentSurface(false);
    const live = basicAgentSurface(true);
    const line =
      '- liveURL { targetId?, timeout?, instructions?, interactable?, quality?, type? }';
    expect(base.parameterReference).not.to.include('liveURL');
    expect(live.parameterReference.split('\n')).to.include(line);
    expect(
      live.parameterReference.split('\n').filter((row) => row !== line),
    ).to.deep.equal(base.parameterReference.split('\n'));

    const { properties } = structuredClone(
      live.inputSchema as unknown as Schema,
    );
    for (const { method } of [
      properties,
      properties.commands.items.properties,
    ]) {
      expect(method.enum).to.include('liveURL');
      method.enum = method.enum.filter((name) => name !== 'liveURL');
    }
    expect({ ...live.inputSchema, properties }).to.deep.equal(base.inputSchema);
  });

  it('is computed once', () => {
    for (const available of [true, false])
      expect(basicAgentSurface(available)).to.equal(
        basicAgentSurface(available),
      );
  });
});
