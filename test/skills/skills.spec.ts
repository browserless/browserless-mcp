import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { SERVER_INSTRUCTIONS } from '../../src/skills/system-prompt.js';
import {
  createSkillState,
  detectSkills,
  isCloudApi,
  markFired,
  renderSkill,
  renderSkills,
  skillsRegistry,
} from '../../src/skills/index.js';
import type {
  SnapshotElement,
  SnapshotResult,
} from '../../src/@types/types.js';

const el = (overrides: Partial<SnapshotElement>): SnapshotElement => ({
  ref: 1,
  role: 'button',
  name: '',
  selector: 'button',
  tag: 'button',
  ...overrides,
});

const snapshot = (
  elements: SnapshotElement[],
  url = 'https://example.com',
): SnapshotResult => ({
  url,
  title: 'Example',
  elements,
  time: 0,
});

const CLOUD = 'https://production.browserless.io';
const SELF_HOSTED = 'https://browserless.example.com';

describe('skills/registry', () => {
  it('loads all fifteen skill bodies', () => {
    expect(skillsRegistry).to.have.lengthOf(15);
    const ids = skillsRegistry.map((s) => s.id);
    expect(ids).to.have.members([
      'shadow-dom',
      'cookie-consent',
      'modals',
      'captchas',
      'snapshot-misses',
      'dynamic-content',
      'screenshots',
      'tabs',
      'autonomous-login',
      'autonomous-registration',
      'auth-profile',
      'profile-import',
      'file-transfers',
      'vision-fallback',
      'agentic-checkout',
    ]);
    for (const skill of skillsRegistry) {
      expect(skill.body, `${skill.id} body`).to.be.a('string').and.not.empty;
      expect(skill.body.length, `${skill.id} body length`).to.be.greaterThan(
        100,
      );
    }
  });

  it('loads profile import manually and links from cloud profile guidance', () => {
    const skill = skillsRegistry.find((s) => s.id === 'profile-import');
    expect(skill).to.exist;
    expect(skill!.triggers).to.deep.equal([]);
    expect(renderSkill(skill!.id, false)).to.match(
      /^--- SKILL: profile-import \(src\/skills\/profile-import\.md\) ---/,
    );
    expect(renderSkill('auth-profile', false)).to.include('profile-import');
  });

  it('guides site-based profile reuse without assuming login expiry', () => {
    const reuse = renderSkill('auth-profile', false).split(
      '## Recipe — creating',
    )[0];
    expect(reuse)
      .to.include('`site`')
      .and.include('last seen signed in')
      .and.include('newest saved')
      .and.include('The dates are hints')
      .and.include('Save the login back')
      .and.not.to.match(/expir/i);
    expect(SERVER_INSTRUCTIONS).to.include(
      'browserless_profiles with `site` first',
    );
  });

  it('passes save advice on after autonomous login and confirms imported profile names', () => {
    expect(renderSkill('autonomous-login', false)).to.include(
      'Saved login works',
    );
    expect(renderSkill('profile-import', false))
      .to.include('browserless_profiles` with `site`')
      .and.include('confirm the exact saved profile name')
      .and.not.to.include('not host or origin metadata');
  });

  it('keeps credentials out of profile recipes and installation examples', () => {
    const texts = [
      SERVER_INSTRUCTIONS,
      renderSkill('profile-import', false),
      renderSkill('auth-profile', false),
      readFileSync('install.md', 'utf8'),
    ];
    for (const text of texts) {
      for (const pattern of [
        /token=[A-Za-z0-9._-]{8,}/,
        /--token\s+[A-Za-z0-9._-]{8,}/,
        /Bearer\s+[A-Za-z0-9._-]{20,}/,
        /eyJ[A-Za-z0-9_-]{10,}/,
      ])
        expect(text).not.to.match(pattern);
    }
  });

  it('keeps all eight import steps ordered and every capture example domain-scoped', () => {
    const body = renderSkill('profile-import', false);
    let previous = -1;
    for (const heading of [
      'Check existing profiles.',
      'Ensure the CLI.',
      'Resolve the token without exposing it.',
      'Pick the source profile.',
      'Consent (required).',
      'Upload.',
      'Use it.',
      'Dead login.',
    ]) {
      const index = body.indexOf(`**${heading}**`);
      expect(index, heading).to.be.greaterThan(previous);
      previous = index;
    }
    for (const line of body
      .split('\n')
      .filter((line) =>
        /browserless profile (upload|refresh) --browser/.test(line),
      ))
      expect(line).to.include('--only-domain <host> --only-domain <idp>');
    expect(body).to.include('**explicit yes**');
    expect(body).to.include('**verbatim**');
    expect(body).to.include('reportProfileAuthentication');
    expect(body).to.include('newLoginActivity');
    expect(body).to.include('confirm the exact saved profile name');
    const refresh = body
      .split('\n')
      .find((line) => line.includes('browserless profile refresh --browser'));
    expect(refresh).to.include('--name <saved-name>');
    const examples = [...body.matchAll(/```json\n([\s\S]*?)\n\s*```/g)].map(
      (match) => JSON.parse(match[1]),
    );
    const open = examples.find((example) => example.profile);
    expect(open.profile).to.equal('<saved-name>');
    expect(open.commands[0].params.url).to.equal('https://<host>');
    expect(open).not.to.have.property('sessionId');
    expect(examples).to.deep.include({
      sessionId: '<old-sessionId>',
      commands: [{ method: 'close' }],
    });
  });

  it('keeps an approval-pending checkout browser open for same-session resume', () => {
    const skill = skillsRegistry.find(
      (candidate) => candidate.id === 'agentic-checkout',
    );
    expect(skill?.body).to.include(
      'Do not close the browser while this checkout can still be resumed.',
    );
  });

  it('renderSkill wraps body with markers and the file path', () => {
    const out = renderSkill('shadow-dom', false);
    expect(out).to.match(
      /^--- SKILL: shadow-dom \(src\/skills\/shadow-dom\.md\) ---/,
    );
    expect(out).to.match(/--- END SKILL ---$/);
  });

  it('directs cross-origin iframe text reads to screenshots', () => {
    for (const compliant of [false, true]) {
      const screenshots = renderSkill('screenshots', compliant);
      expect(screenshots).not.to.include('never OCR');
      expect(screenshots).to.include('Text only inside cross-origin iframe');
      expect(screenshots).to.include('that is your answer');
    }
    const shadowDom = renderSkill('shadow-dom', false);
    expect(shadowDom).to.include('shadow root or same-origin iframe');
    expect(shadowDom).to.include('Cross-origin iframes return nothing here');
  });

  it('renderSkills joins multiple', () => {
    const out = renderSkills(['shadow-dom', 'modals'], false);
    expect(out).to.include('SKILL: shadow-dom');
    expect(out).to.include('SKILL: modals');
  });

  it('shares the emailed-code paragraph byte-for-byte with autonomous-login', () => {
    const registration = skillsRegistry.find(
      (s) => s.path === 'src/skills/autonomous-registration.md',
    );
    expect(registration, 'registration skill').not.to.equal(undefined);
    const body = registration!.body;
    const start = body.indexOf('**Emailed code.**');
    expect(start).to.be.at.least(0);
    const paragraph = body.slice(start, body.indexOf('\n\n', start));
    expect(paragraph.length).to.be.greaterThan(300);
    expect(paragraph).to.include('mail://<vault>/<item>/otp');
    expect(paragraph).to.include('clearSecrets');
    const login = renderSkill('autonomous-login', false);
    expect(login).to.include(paragraph);
    for (const heading of [
      '## Gate 0',
      '## Gate 1',
      '## Gate 2',
      '## Reach the form',
      '## Sanity check',
      '## Field selection',
      '## Submit',
      '## Verify success',
      '## After a `loadSecret` fill',
      '## Final response',
      "## Don't",
      '## Password and vault write',
      '## Verification branch',
    ]) {
      expect(body).to.include(heading);
    }
    expect(renderSkill(registration!.id, false)).to.match(
      /^--- SKILL: autonomous-registration \(src\/skills\/autonomous-registration\.md\) ---/,
    );
    expect(login).to.include('autonomous-registration');
    expect(login).to.include('user-menu toggle');
    expect(login).to.include(
      'keep the batch as fill → click submit → `waitForNavigation`',
    );
    expect(login).not.to.include('Never attempt SMS/email/WebAuthn');
  });

  it('renders hosted sign-in instructions without standalone clearance checks', () => {
    const hosted = renderSkill('autonomous-login', false, true);
    expect(hosted).to.include('In this session the server checks');
    expect(hosted).to.include('do not wait for filled fields to disappear');
    expect(hosted).to.include(
      'A read-only password display, such as a masked key, is not a reason to hold back.',
    );
    expect(hosted).to.include(
      'If your task gives no steps for `clearSecrets`, do not send it',
    );
    expect(hosted).not.to.match(
      /original-fill-selector|safe-clear|per-tab|gone from all tabs|enumerate|hosted-/,
    );
    for (const compliant of [false, true]) {
      const standalone = renderSkill('autonomous-login', compliant);
      expect(standalone).to.include('original-fill-selector');
      expect(standalone).not.to.match(
        /hosted-|In this session the server checks/,
      );
      for (const { id } of skillsRegistry) {
        if (id !== 'autonomous-login') {
          expect(renderSkill(id, compliant, true), id).to.equal(
            renderSkill(id, compliant),
          );
        }
      }
    }
  });

  it('allows markerless redirects to reach safe destination verification', () => {
    for (const id of ['autonomous-login', 'autonomous-registration'] as const) {
      const body = renderSkill(id, false);
      expect(body).to.include(
        'A completed redirect does not require a signed-in marker',
      );
      expect(body).to.include('getTabs');
      expect(body).to.include('switchTab');
      expect(body).to.include('including hidden fields');
      expect(body).to.include('do not clear');
    }
  });

  it('checks stalled vault submits before considering capture clearance', () => {
    const login = renderSkill('autonomous-login', false);
    const submit = login.split('## Submit')[1].split('\n## ')[0];
    expect(submit).to.include(
      'While capture protection is armed, send `{ method: "signInStatus" }` alone as your next call',
    );
    expect(submit).to.include('Treat a command error as `no_result`');
    expect(submit).to.match(
      /capture protection is not armed, take a fresh snapshot/,
    );
    expect(submit).to.match(
      /After an MFA code submit, take a fresh snapshot and re-verify instead of starting MFA again/,
    );
    expect(submit).not.to.include(
      'first use `waitForSelector` for a newly appeared post-submit marker',
    );
    expect(submit).to.include(
      '`credentials_rejected` → do not clear; outcome `INVALID_CREDENTIALS`',
    );
    expect(submit).to.include(
      '`signInStatus` never authorizes `clearSecrets` on its own.',
    );
    expect(submit).to.include('body:not(:has(<original-fill-selector>))');
    expect(submit).to.include(
      'Any match blocks clearing, including a hidden field or a read-only display.',
    );
    expect(submit).to.match(
      /`form_gone`[^\n]*require a newly visible signed-in control/,
    );
    expect(login).not.to.include('an in-place update requires a new marker');
    expect(renderSkill('autonomous-registration', false)).to.include(
      'for a newly appeared post-submit marker',
    );
  });

  it('checks verification before success and keeps confirmation optional', () => {
    const body = renderSkill('autonomous-registration', false);
    const verify = body
      .split('## Verify success')[1]
      .split('## Verification branch')[0];
    expect(verify.indexOf('→ Verification branch')).to.be.at.least(0);
    expect(verify.indexOf('→ Verification branch')).to.be.lessThan(
      verify.indexOf('1. Signed-in element'),
    );
    expect(body).to.include('Never infer authorization from list order');
    expect(body).to.include('is **not** success on its own');
    expect(body).to.include('do not `clearSecrets` to peek');
    expect(body).to.include('only when the form has a confirm field');
    expect(body).to.include('`loadSecret` confirm (when present)');
    expect(body).not.to.include('Submit before both password fields');
    const login = renderSkill('autonomous-login', false);
    expect(login).to.include('it may follow `clearSecrets`');
    expect(login).not.to.include('`clearSecrets` and before any `close`');
  });

  it('preserves existing vault passwords during registration', () => {
    const body = renderSkill('autonomous-registration', false);
    expect(body).not.to.include('`updateSecret`');
    expect(body).to.match(
      /Write it to the vault first[^\n]*rejectDuplicate: true/,
    );
    expect(body).to.match(
      /ItemExists[^\n]*separate item[^\n]*STOP this turn[^\n]*rejectDuplicate: true/,
    );
  });
});

describe('skills/isCloudApi', () => {
  it('returns true for production cloud hostnames', () => {
    expect(isCloudApi('https://production.browserless.io')).to.be.true;
    expect(isCloudApi('https://chrome.browserless.io')).to.be.true;
  });

  it('returns false for self-hosted and bad input', () => {
    expect(isCloudApi('https://browserless.example.com')).to.be.false;
    expect(isCloudApi(undefined)).to.be.false;
    expect(isCloudApi('not-a-url')).to.be.false;
  });
});

describe('skills/detectSkills - shadow-dom', () => {
  it('fires when the snapshot contains a deep-ref selector', () => {
    const state = createSkillState();
    const ctx = {
      snapshot: snapshot([el({ selector: '< button#deny', name: 'Deny' })]),
    };
    expect(detectSkills(ctx, state)).to.include('shadow-dom');
  });

  it('does not fire on a snapshot with only normal selectors', () => {
    const state = createSkillState();
    const ctx = {
      snapshot: snapshot([el({ selector: 'button#go', name: 'Go' })]),
    };
    expect(detectSkills(ctx, state)).to.not.include('shadow-dom');
  });

  it('fires on SELECTOR_NOT_FOUND for a non-deep selector', () => {
    const state = createSkillState();
    const ctx = {
      error: { code: 'SELECTOR_NOT_FOUND', message: 'no such element' },
      cmd: { method: 'click', params: { selector: 'button#missing' } },
    };
    expect(detectSkills(ctx, state)).to.include('shadow-dom');
  });

  it('does not fire on SELECTOR_NOT_FOUND when the selector is already deep', () => {
    const state = createSkillState();
    const ctx = {
      error: { code: 'SELECTOR_NOT_FOUND', message: 'no such element' },
      cmd: { method: 'click', params: { selector: '< button#missing' } },
    };
    expect(detectSkills(ctx, state)).to.not.include('shadow-dom');
  });

  it('does not fire on an expired waitForSelector — dynamic-content covers it', () => {
    const state = createSkillState();
    const ctx = {
      error: {
        code: 'SELECTOR_NOT_FOUND',
        message: 'waiting for selector ".never" failed: timeout 30000ms',
      },
      cmd: { method: 'waitForSelector', params: { selector: '.never' } },
    };
    const fired = detectSkills(ctx, state);
    expect(fired).to.not.include('shadow-dom');
    expect(fired).to.include('dynamic-content');
  });
});

describe('skills/detectSkills - vision-fallback', () => {
  it('fires on a click whose deep selector missed', () => {
    const state = createSkillState();
    const ctx = {
      error: { code: 'SELECTOR_NOT_FOUND', message: 'no such element' },
      cmd: { method: 'click', params: { selector: '< button#missing' } },
    };
    expect(detectSkills(ctx, state)).to.include('vision-fallback');
  });

  it('does not fire for a non-click command — the skill is coordinate-click', () => {
    const state = createSkillState();
    const ctx = {
      error: { code: 'SELECTOR_NOT_FOUND', message: 'no such element' },
      cmd: {
        method: 'type',
        params: { selector: '< input#missing', text: 'x' },
      },
    };
    expect(detectSkills(ctx, state)).to.not.include('vision-fallback');
  });

  it('does not fire when the click selector is not yet deep — shadow-dom is rung 1', () => {
    const state = createSkillState();
    const ctx = {
      error: { code: 'SELECTOR_NOT_FOUND', message: 'no such element' },
      cmd: { method: 'click', params: { selector: 'button#missing' } },
    };
    expect(detectSkills(ctx, state)).to.not.include('vision-fallback');
  });
});

describe('skills/detectSkills - cookie-consent', () => {
  it('fires when a button name matches the consent regex', () => {
    const state = createSkillState();
    for (const name of [
      'Accept all',
      'Reject all',
      'Cookie settings',
      'Consent',
    ]) {
      const ctx = { snapshot: snapshot([el({ role: 'button', name })]) };
      expect(detectSkills(ctx, createSkillState()), name).to.include(
        'cookie-consent',
      );
    }
    expect(state.fired.size).to.equal(0);
  });

  it('does not fire on an unrelated button', () => {
    const ctx = {
      snapshot: snapshot([el({ role: 'button', name: 'Submit' })]),
    };
    expect(detectSkills(ctx, createSkillState())).to.not.include(
      'cookie-consent',
    );
  });
});

describe('skills/detectSkills - modals', () => {
  it('fires when an element has role dialog', () => {
    const ctx = {
      snapshot: snapshot([el({ role: 'dialog', name: 'Sign in' })]),
    };
    expect(detectSkills(ctx, createSkillState())).to.include('modals');
  });

  it('fires when an element has role alertdialog', () => {
    const ctx = {
      snapshot: snapshot([el({ role: 'alertdialog', name: 'Confirm delete' })]),
    };
    expect(detectSkills(ctx, createSkillState())).to.include('modals');
  });

  it('does not fire when no dialog is present', () => {
    const ctx = { snapshot: snapshot([el({ role: 'button', name: 'OK' })]) };
    expect(detectSkills(ctx, createSkillState())).to.not.include('modals');
  });
});

describe('skills/detectSkills - file-transfers', () => {
  it('fires when a file input is present', () => {
    const ctx = {
      snapshot: snapshot([el({ type: 'file', selector: 'input[type=file]' })]),
    };
    expect(detectSkills(ctx, createSkillState())).to.include('file-transfers');
  });

  it('fires on an uploadFile command', () => {
    const ctx = {
      cmd: { method: 'uploadFile', params: { selector: 'input' } },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('file-transfers');
  });

  it('fires on a getDownloads command', () => {
    const ctx = { cmd: { method: 'getDownloads', params: {} } };
    expect(detectSkills(ctx, createSkillState())).to.include('file-transfers');
  });

  it('does not fire without a file input or transfer command', () => {
    const ctx = { snapshot: snapshot([el({ role: 'button', name: 'OK' })]) };
    expect(detectSkills(ctx, createSkillState())).to.not.include(
      'file-transfers',
    );
  });
});

describe('skills/detectSkills - captchas', () => {
  it('fires on a Cloudflare challenge URL when on cloud', () => {
    const ctx = {
      snapshot: snapshot([], 'https://challenges.cloudflare.com/foo'),
      apiUrl: CLOUD,
    };
    expect(detectSkills(ctx, createSkillState())).to.include('captchas');
  });

  it('fires on captcha-related element text', () => {
    const ctx = {
      snapshot: snapshot([
        el({ role: 'heading', name: 'Verify you are human' }),
      ]),
      apiUrl: CLOUD,
    };
    expect(detectSkills(ctx, createSkillState())).to.include('captchas');
  });

  it('fires on a 403 response from goto', () => {
    const ctx = {
      cmd: { method: 'goto', params: { url: 'https://example.com' } },
      error: { message: 'Navigation blocked: 403 Forbidden by Cloudflare' },
      apiUrl: CLOUD,
    };
    expect(detectSkills(ctx, createSkillState())).to.include('captchas');
  });

  it('does NOT fire on self-hosted (cloud-only gate)', () => {
    const ctx = {
      snapshot: snapshot([], 'https://challenges.cloudflare.com/foo'),
      apiUrl: SELF_HOSTED,
    };
    expect(detectSkills(ctx, createSkillState())).to.not.include('captchas');
  });

  it('fires on detectedChallenges regardless of URL or element heuristics', () => {
    const snap = snapshot([], 'https://example.com');
    snap.detectedChallenges = ['cloudflare'];
    const ctx = { snapshot: snap, apiUrl: CLOUD };
    expect(detectSkills(ctx, createSkillState())).to.include('captchas');
  });
});

describe('skills/detectSkills - snapshot-misses', () => {
  it('fires when the snapshot hits the default 500-element cap', () => {
    const elements = Array.from({ length: 500 }, (_, i) =>
      el({ ref: i, selector: `button#${i}`, name: `b${i}` }),
    );
    const ctx = {
      snapshot: snapshot(elements),
      cmd: { method: 'snapshot', params: {} },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('snapshot-misses');
  });

  it('fires when the snapshot is empty', () => {
    const ctx = {
      snapshot: snapshot([]),
      cmd: { method: 'snapshot', params: {} },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('snapshot-misses');
  });

  it('respects a higher requested maxElements (only fires when full)', () => {
    const ctx750NotFull = {
      snapshot: snapshot(
        Array.from({ length: 600 }, (_, i) =>
          el({ ref: i, selector: `b${i}` }),
        ),
      ),
      cmd: { method: 'snapshot', params: { maxElements: 1000 } },
    };
    expect(detectSkills(ctx750NotFull, createSkillState())).to.not.include(
      'snapshot-misses',
    );

    const ctx1000Full = {
      snapshot: snapshot(
        Array.from({ length: 1000 }, (_, i) =>
          el({ ref: i, selector: `b${i}` }),
        ),
      ),
      cmd: { method: 'snapshot', params: { maxElements: 1000 } },
    };
    expect(detectSkills(ctx1000Full, createSkillState())).to.include(
      'snapshot-misses',
    );
  });

  it('does not fire on a normal small snapshot', () => {
    const ctx = {
      snapshot: snapshot([el({ ref: 0, selector: 'button' })]),
      cmd: { method: 'snapshot', params: {} },
    };
    expect(detectSkills(ctx, createSkillState())).to.not.include(
      'snapshot-misses',
    );
  });
});

describe('skills/detectSkills - tabs', () => {
  const snapshotWithTabs = (tabCount: number): SnapshotResult => ({
    url: 'https://example.com',
    title: 'Example',
    elements: [],
    time: 0,
    tabs: Array.from({ length: tabCount }, (_, i) => ({
      targetId: `t${i}`,
      url: `https://example.com/${i}`,
      title: `Tab ${i}`,
      active: i === 0,
    })),
    activeTargetId: tabCount > 0 ? 't0' : null,
  });

  it('fires when more than one tab is present', () => {
    const ctx = { snapshot: snapshotWithTabs(2) };
    expect(detectSkills(ctx, createSkillState())).to.include('tabs');
  });

  it('does not fire when only one tab is present', () => {
    const ctx = { snapshot: snapshotWithTabs(1) };
    expect(detectSkills(ctx, createSkillState())).to.not.include('tabs');
  });

  it('fires on a TAB_NOT_FOUND error', () => {
    const ctx = {
      cmd: { method: 'switchTab', params: { targetId: 'gone' } },
      error: { code: 'TAB_NOT_FOUND', message: 'no such tab' },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('tabs');
  });

  it('fires on a TAB_LIMIT_EXCEEDED error', () => {
    const ctx = {
      cmd: { method: 'createTab', params: {} },
      error: { code: 'TAB_LIMIT_EXCEEDED', message: 'too many tabs' },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('tabs');
  });

  it('fires when an explicit tab command is issued', () => {
    const ctx = {
      cmd: { method: 'createTab', params: { url: 'https://example.com' } },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('tabs');
  });

  it('does not fire on unrelated commands', () => {
    const ctx = {
      cmd: { method: 'click', params: { selector: 'button' } },
    };
    expect(detectSkills(ctx, createSkillState())).to.not.include('tabs');
  });
});

describe('skills/detectSkills - screenshots', () => {
  it('fires on the first screenshot command', () => {
    const ctx = {
      cmd: { method: 'screenshot', params: { fullPage: true } },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('screenshots');
  });

  it('does not fire on snapshot or other commands', () => {
    const state = createSkillState();
    expect(
      detectSkills({ cmd: { method: 'snapshot', params: {} } }, state),
    ).to.not.include('screenshots');
    expect(
      detectSkills(
        { cmd: { method: 'click', params: { selector: 'button' } } },
        state,
      ),
    ).to.not.include('screenshots');
  });

  it('fires only once per session (no refireAfter)', () => {
    const state = createSkillState();
    const ctx = { cmd: { method: 'screenshot', params: {} } };
    state.cmdIndex = 1;
    markFired(state, detectSkills(ctx, state));

    state.cmdIndex = 100;
    expect(detectSkills(ctx, state)).to.not.include('screenshots');
  });
});

describe('skills/detectSkills - dynamic-content', () => {
  it('fires when waitForSelector times out', () => {
    const ctx = {
      cmd: {
        method: 'waitForSelector',
        params: { selector: '.results', timeout: 5000 },
      },
      error: {
        message:
          'waiting for selector ".results" failed: timeout 5000ms exceeded',
      },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('dynamic-content');
  });

  it('fires when waitForResponse times out', () => {
    const ctx = {
      cmd: { method: 'waitForResponse', params: { url: '*api/x*' } },
      error: { message: 'Timed out after 30000ms' },
    };
    expect(detectSkills(ctx, createSkillState())).to.include('dynamic-content');
  });

  it('does not fire on a non-wait command timing out', () => {
    const ctx = {
      cmd: { method: 'click', params: { selector: 'button#x' } },
      error: { message: 'click failed: timeout 30000ms' },
    };
    expect(detectSkills(ctx, createSkillState())).to.not.include(
      'dynamic-content',
    );
  });

  it('does not fire on a non-timeout wait error', () => {
    const ctx = {
      cmd: { method: 'waitForSelector', params: { selector: '.x' } },
      error: { code: 'INVALID_SELECTOR', message: 'malformed selector' },
    };
    expect(detectSkills(ctx, createSkillState())).to.not.include(
      'dynamic-content',
    );
  });
});

describe('skills/detectSkills - autonomous-login', () => {
  it('fires when the snapshot contains a password input', () => {
    const ctx = {
      snapshot: snapshot([
        el({
          ref: 1,
          role: 'textbox',
          tag: 'input',
          type: 'password',
          selector: 'input#pw',
          name: 'Password',
        }),
      ]),
    };
    expect(detectSkills(ctx, createSkillState())).to.include(
      'autonomous-login',
    );
  });

  it('does not fire when no password input is present', () => {
    const ctx = {
      snapshot: snapshot([
        el({
          ref: 1,
          role: 'textbox',
          tag: 'input',
          type: 'email',
          selector: 'input#email',
          name: 'Email',
        }),
        el({ ref: 2, role: 'button', name: 'Sign in', selector: 'button#go' }),
      ]),
    };
    expect(detectSkills(ctx, createSkillState())).to.not.include(
      'autonomous-login',
    );
  });

  it('fires only once per session (no refireAfter)', () => {
    const state = createSkillState();
    const ctx = {
      snapshot: snapshot([
        el({
          ref: 1,
          role: 'textbox',
          tag: 'input',
          type: 'password',
          selector: 'input#pw',
          name: 'Password',
        }),
      ]),
    };
    state.cmdIndex = 1;
    markFired(state, detectSkills(ctx, state));

    state.cmdIndex = 100;
    expect(detectSkills(ctx, state)).to.not.include('autonomous-login');
  });
});

describe('skills/detectSkills - autonomous-registration', () => {
  for (const path of [
    '/customer/account/create/',
    '/signup?ref=x',
    '/sign-up/',
    '/register',
  ]) {
    it(`fires on ${path}`, () => {
      expect(
        detectSkills(
          { snapshot: snapshot([], `https://shop.example${path}`) },
          createSkillState(),
        ),
      ).to.include('autonomous-registration');
    });
  }

  for (const path of ['/registered-products', '/joinery']) {
    it(`does not fire on ${path}`, () => {
      expect(
        detectSkills(
          { snapshot: snapshot([], `https://shop.example${path}`) },
          createSkillState(),
        ),
      ).not.to.include('autonomous-registration');
    });
  }

  it('leaves a login form to autonomous-login', () => {
    const ids = detectSkills(
      {
        snapshot: snapshot(
          [el({ tag: 'input', type: 'password' }), el({ name: 'Sign in' })],
          'https://shop.example/login',
        ),
      },
      createSkillState(),
    );
    expect(ids).not.to.include('autonomous-registration');
    expect(ids).to.include('autonomous-login');
  });

  for (const [role, name] of [
    ['button', 'Create account'],
    ['button', 'Create an account'],
    ['link', 'Sign up'],
    ['button', 'Register'],
  ]) {
    it(`fires on a ${name} ${role}`, () => {
      expect(
        detectSkills(
          { snapshot: snapshot([el({ role, name })]) },
          createSkillState(),
        ),
      ).to.include('autonomous-registration');
    });
  }

  for (const [role, name] of [
    ['button', 'Sign in'],
    ['link', 'Join'],
    ['button', 'Registered users'],
  ]) {
    it(`does not fire on a ${name} ${role}`, () => {
      expect(
        detectSkills(
          { snapshot: snapshot([el({ role, name })]) },
          createSkillState(),
        ),
      ).not.to.include('autonomous-registration');
    });
  }

  it('fires on saveSecret without a snapshot', () => {
    expect(
      detectSkills(
        { cmd: { method: 'saveSecret', params: {} } },
        createSkillState(),
      ),
    ).to.include('autonomous-registration');
  });

  it('does not fire on loadSecret', () => {
    expect(
      detectSkills(
        { cmd: { method: 'loadSecret', params: {} } },
        createSkillState(),
      ),
    ).not.to.include('autonomous-registration');
  });

  it('fires only once per session (no refireAfter)', () => {
    const state = createSkillState();
    const ctx = { cmd: { method: 'saveSecret', params: {} } };
    state.cmdIndex = 1;
    const ids = detectSkills(ctx, state);
    expect(ids).to.include('autonomous-registration');
    markFired(state, ids);
    state.cmdIndex = 100;
    expect(detectSkills(ctx, state)).not.to.include('autonomous-registration');
  });
});

describe('skills/detectSkills - agentic-checkout', () => {
  const paymentSnapshot = snapshot(
    [
      el({
        role: 'textbox',
        tag: 'input',
        name: 'Card number',
        selector: 'input[name="cardNumber"]',
      }),
      el({ role: 'button', name: 'Pay now', selector: 'button#pay' }),
    ],
    'https://shop.example.com/checkout/payment',
  );

  it('fires deterministically at an authenticated payment stage', () => {
    expect(
      detectSkills(
        { snapshot: paymentSnapshot, authenticated: true },
        createSkillState(),
      ),
    ).to.include('agentic-checkout');
  });

  it('does not fire on an unauthenticated Browserless transport', () => {
    expect(
      detectSkills(
        { snapshot: paymentSnapshot, authenticated: false },
        createSkillState(),
      ),
    ).to.not.include('agentic-checkout');
  });

  it('does not rearm from page text; terminal checkout state explicitly rearms it', () => {
    const state = createSkillState();
    state.cmdIndex = 1;
    const triggered = detectSkills(
      { snapshot: paymentSnapshot, authenticated: true },
      state,
    );
    expect(triggered).to.include('agentic-checkout');
    markFired(state, triggered);

    state.cmdIndex = 20;
    expect(
      detectSkills({ snapshot: paymentSnapshot, authenticated: true }, state),
    ).to.not.include('agentic-checkout');

    const approved = snapshot([
      el({ role: 'status', name: 'Payment approved', selector: '#status' }),
    ]);
    expect(
      detectSkills({ snapshot: approved, authenticated: true }, state),
    ).to.not.include('agentic-checkout');

    // browserless_link_checkout performs this only after a terminal
    // report/cancel/provider status, not from untrusted merchant page text.
    state.fired.delete('agentic-checkout');
    state.cmdIndex = 21;
    expect(
      detectSkills({ snapshot: paymentSnapshot, authenticated: true }, state),
    ).to.include('agentic-checkout');
  });
});

describe('skills/detectSkills - once-per-session and re-fire', () => {
  it('does not re-fire a non-refire skill', () => {
    const state = createSkillState();
    const ctx = {
      snapshot: snapshot([el({ role: 'dialog', name: 'Sign in' })]),
    };
    state.cmdIndex = 1;
    let triggered = detectSkills(ctx, state);
    expect(triggered).to.include('modals');
    markFired(state, triggered);

    state.cmdIndex = 10;
    triggered = detectSkills(ctx, state);
    expect(triggered).to.not.include('modals');
  });

  it('re-fires shadow-dom after 3+ commands have elapsed', () => {
    const state = createSkillState();
    const ctx = {
      snapshot: snapshot([el({ selector: '< button#x', name: 'x' })]),
    };
    state.cmdIndex = 1;
    let triggered = detectSkills(ctx, state);
    expect(triggered).to.include('shadow-dom');
    markFired(state, triggered);

    state.cmdIndex = 3;
    triggered = detectSkills(ctx, state);
    expect(triggered).to.not.include('shadow-dom');

    state.cmdIndex = 4;
    triggered = detectSkills(ctx, state);
    expect(triggered).to.include('shadow-dom');
  });

  it('re-fires captchas after 3+ commands when still on cloud', () => {
    const state = createSkillState();
    const ctx = {
      snapshot: snapshot([], 'https://challenges.cloudflare.com/foo'),
      apiUrl: CLOUD,
    };
    state.cmdIndex = 1;
    markFired(state, detectSkills(ctx, state));

    state.cmdIndex = 5;
    expect(detectSkills(ctx, state)).to.include('captchas');
  });
});

describe('auth skills: the final response is a reply to the user', () => {
  const finalResponse = (body: string) =>
    body.split('## Final response')[1].split('\n## ')[0];

  for (const id of ['autonomous-login', 'autonomous-registration'] as const) {
    it(`${id} answers in plain language and leaves machine formats to the caller`, () => {
      const body = renderSkill(id, false);
      const final = finalResponse(body);
      expect(body).not.to.include('nothing before or after, no prose');
      expect(body).not.to.include('emit the final JSON');
      expect(body).not.to.include('Emit anything but the final JSON');
      expect(final).to.include(
        'Your last message is a reply to the user, in plain language — never a status object.',
      );
      expect(final).to.include(
        'send `reportOutcome` as the system prompt describes, then `close`',
      );
      expect(final).to.include(
        'Only when your instructions or the task ask for a machine-readable final result',
      );
      expect(final).to.include('Otherwise never end with a JSON block.');
      expect(final).to.include('`reason_code` ∈ `SUCCESS`');
      expect(body).to.include(
        '- End your reply with a JSON block or a bare `reason_code` unless your instructions or the task ask for that format.',
      );
      expect(body).to.include(
        'Do NOT `close` — this turn is not your final response.',
      );
    });
  }

  it('maps a blocking login onto existing reportOutcome reasons', () => {
    const final = finalResponse(renderSkill('autonomous-login', false));
    expect(final).to.include('`captcha` for `CAPTCHA_BLOCKED`');
    expect(final).to.include(
      '`login_required` for `MISSING_CONTEXT` / `INVALID_CREDENTIALS` / `MFA_INPUT_MISSING` / `MFA_FAILED`, else `other`',
    );
  });

  it('names the account and vault item in the registration reply, never the password', () => {
    const body = renderSkill('autonomous-registration', false);
    const final = finalResponse(body);
    expect(final).to.include(
      "give the account email and the vault item's title and `op://` reference",
    );
    expect(final).to.include(
      'The password itself never appears in the final response.',
    );
    expect(final).to.include(
      "Ask-the-user turns aren't final — plain prose, stop, no `close`.",
    );
    expect(body).to.include(
      'do NOT `close`; this turn is not your final response and the session stays open.',
    );
  });
});

describe('auth skills: no references to the removed output fields', () => {
  for (const id of ['autonomous-login', 'autonomous-registration'] as const) {
    it(`${id} states a failed gate as the outcome, not as emitted output`, () => {
      const body = renderSkill(id, false);
      expect(body).not.to.include('emit the matching');
      expect(body).not.to.include('`evidence`');
      expect(body).to.include(
        'Gate 1 or 2 fails → stop; the matching `reason_code` is your outcome (see Final response).',
      );
    });
  }

  it('keeps the registration vault-item duty in the reply', () => {
    const body = renderSkill('autonomous-registration', false);
    expect(body).not.to.include('in `credential_ref`');
    expect(body).not.to.include('`success: false` and `evidence');
    expect(body).to.include('name the listed vault titles in your reply');
    expect(body).to.include('name the stale item in your reply');
    expect(body).to.include(
      "say the outcome is unverified and give the vault item's title and `op://` reference",
    );
    expect(body).to.include(
      'give its title and `op://` reference whatever the outcome',
    );
  });
});

describe('auth skills: caller-owned values and report ordering', () => {
  for (const id of ['autonomous-login', 'autonomous-registration'] as const) {
    it(`${id} keeps caller-owned values and reports before closing`, () => {
      const body = renderSkill(id, false);
      expect(body).to.include(
        'Where that format lists its own allowed values for a field, use those values; use the `reason_code` below only where it asks for a reason or result code without listing values.',
      );
      expect(body).not.to.include(
        'wherever it asks for a reason or result code',
      );
      expect(body).to.include(
        'send the applicable reports (`reportSkillOutcome` if you loaded a site recipe, then `reportOutcome` with `success: false`, `reason` `other`), then `close`',
      );
    });
  }

  it('lets a registration caller format without room for vault details win', () => {
    const body = renderSkill('autonomous-registration', false);
    expect(body).to.include(
      'when it has no place for them, follow it exactly anyway — the vault item stays findable by its title.',
    );
    expect(body).not.to.include('else in its answer text');
  });

  it('reports before closing on the login timeout path', () => {
    expect(renderSkill('autonomous-login', false)).not.to.include(
      'close with `SUBMIT_NO_FEEDBACK`',
    );
  });
});
