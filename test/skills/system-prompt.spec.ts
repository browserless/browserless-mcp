import { expect } from 'chai';
import { renderSkill } from '../../src/skills/index.js';

import {
  AGENT_SYSTEM_PROMPT,
  COMPLIANT_AGENT_SYSTEM_PROMPT,
  HOSTED_AGENT_SYSTEM_PROMPT,
  SKILL_TOOL_DESCRIPTION,
  SERVER_INSTRUCTIONS,
  serverInstructions,
} from '../../src/skills/system-prompt.js';

it('asks for missing task details before tool use and still allows explicit searches', () => {
  const server = serverInstructions(false)!.split('\n')[2];
  expect(server).to.match(/ask the user before calling any tool/i);
  expect(server).to.match(
    /do not guess websites.*localhost.*existing browser sessions/i,
  );
  expect(server).to.match(
    /if the user asks you to search or recommend options/i,
  );

  for (const prompt of [AGENT_SYSTEM_PROMPT, HOSTED_AGENT_SYSTEM_PROMPT]) {
    const opening = prompt.split('\n## ')[0];
    expect(opening).to.match(/ask the user before opening a browser/i);
    expect(opening).to.match(/do not open guessed urls/i);
    expect(opening).to.match(/unless the user asks you to search/i);
  }
});

it('documents liveURL tab selection and handoff in both prompt variants', () => {
  for (const prompt of [AGENT_SYSTEM_PROMPT, COMPLIANT_AGENT_SYSTEM_PROMPT]) {
    const bullet = prompt
      .split('\n')
      .find((line) => line.startsWith('- **liveURL**'));
    for (const text of [
      '{ targetId?, mode?, timeout?, instructions? }',
      'streams the active tab',
      'pass targetId from getTabs to stream another without switching',
      'five minutes',
      'remaining browser time',
      'what to do and when to click Done',
      'generic instructions',
      'an empty string disables the card and Done button',
      'does not extend the browser deadline',
    ]) {
      expect(bullet).to.include(text);
    }
    expect(prompt).to.include('tab stays on one tab (default with targetId)');
    expect(prompt).to.include(
      'follow follows new tabs (default without targetId)',
    );
  }
});

describe('profile import discovery', () => {
  it('provides bounded full-only initialization instructions', () => {
    const text = serverInstructions(false)!;
    expect(text).to.equal(SERVER_INSTRUCTIONS);
    expect(text).to.include('profile-import');
    expect(text).to.include('browserless_profiles');
    expect(text).to.match(
      /If the task needs sign-in[^\n]+browserless_profiles/,
    );
    expect(text).to.match(/If the task needs sign-in[^\n]+profile-import/);
    expect(text.split('\n').filter(Boolean).length).to.be.at.most(10);
    expect(text.length).to.be.at.most(1500);
    expect(serverInstructions(true)).to.equal(undefined);
    expect(SKILL_TOOL_DESCRIPTION).to.include('**profile-import**');
  });
});

describe('registration and credential guidance', () => {
  it('requires the registration skill in the full Auth section', () => {
    const auth = AGENT_SYSTEM_PROMPT.split('## Auth')[1].split('\n## ')[0];
    expect(auth).to.include('autonomous-registration');
    expect(auth).to.include('Never log in or register by default');
  });

  it('advertises credential methods and the complete mailbox reference', () => {
    const methods =
      AGENT_SYSTEM_PROMPT.split('## Commands')[1].split('\n## ')[0];
    for (const text of [
      '**loadSecret** { ref, selector? }',
      '**signInStatus** { timeout? } — after a loadSecret submit',
      'while captures stay locked; outcomes: form_gone · credentials_rejected · verification_required · challenge · no_result',
      '**saveSecret** { title, username, password, website?, vault?, rejectDuplicate? }',
      '**findSecrets** { query, vault?, limit? }',
      '**updateSecret** { vaultId, itemId, title?, username?, password?, website? }',
      '**clearSecrets** {}',
      'mail://<vault>/<inbox item>/otp',
    ]) {
      expect(methods).to.include(text);
    }
  });

  it('advertises save-first registration in both full skill lists', () => {
    expect(SKILL_TOOL_DESCRIPTION).to.include('**autonomous-registration**');
    expect(SKILL_TOOL_DESCRIPTION).to.include('save-first-then-loadSecret');
    const skills = AGENT_SYSTEM_PROMPT.split('## Skills')[1].split('\n## ')[0];
    expect(skills).to.include('autonomous-registration');
    expect(skills).to.include('save-first-then-loadSecret');
  });
});

it('guides saved-login reporting only in the full Auth section', () => {
  const auth = AGENT_SYSTEM_PROMPT.split('## Auth')[1].split('\n## ')[0];
  for (const surface of [auth, renderSkill('auth-profile', false)]) {
    for (const text of [
      'keepSessionAlive: true',
      'initial',
      'before any login actions',
      'not with `close`',
      'end that first page-load batch with `snapshot`',
    ]) {
      expect(surface.toLowerCase()).to.include(text.toLowerCase());
    }
    expect(surface).to.match(/first command of (?:your|the) next.*?batch/i);
  }
  for (const text of [
    'reportProfileAuthentication',
    'newLoginActivity',
    'authenticated',
    'login_required',
    'challenge',
    'unknown',
    'FIRST command',
    'Never send it on sessions without',
    'session handle retains the profile',
    'before any login actions',
    'peek',
  ])
    expect(auth).to.include(text);
  expect(COMPLIANT_AGENT_SYSTEM_PROMPT).not.to.include(
    'reportProfileAuthentication',
  );
});

it('keeps profile reporting evidence and ordering explicit in login guidance', () => {
  expect(renderSkill('auth-profile', false)).to.include(
    'before any login actions',
  );
  for (const id of ['auth-profile', 'autonomous-login'] as const) {
    const skill = renderSkill(id, false);
    expect(skill).to.include('peek');
    expect(skill).to.include('signed-in element');
  }
  const login = renderSkill('autonomous-login', false);
  expect(login).to.include('"challenge"');
  expect(login).to.include('"unknown"');
  expect(login).not.to.include('when a signal held');
});

it('treats sign-in links without signed-in evidence as signed out', () => {
  const auth = AGENT_SYSTEM_PROMPT.split('## Auth')[1].split('\n## ')[0];
  for (const id of [
    'auth-profile',
    'autonomous-login',
    'profile-import',
  ] as const) {
    expect(renderSkill(id, false)).to.include('Log in or Sign in link');
  }
  expect(auth).to.include('Log in or Sign in link');
  expect(auth).not.to.include('non-login URL alone is `unknown`');
});

describe('outcome reporting guidance', () => {
  for (const [name, prompt] of [
    ['full', AGENT_SYSTEM_PROMPT],
    ['compliant', COMPLIANT_AGENT_SYSTEM_PROMPT],
  ]) {
    it(`asks the ${name} agent to report before close with bounded failure reasons`, () => {
      const ending = prompt
        .split(
          name === 'full' ? '## Reporting' : '## Ending the session (REQUIRED)',
        )[1]
        .split('\n## ')[0];
      for (const text of [
        'reportOutcome',
        'blocked_by_site',
        'captcha',
        'login_required',
        'timeout',
        'other',
        "**Report the outcome after you've seen the results.**",
        'which opens no browser',
      ]) {
        expect(ending).to.include(text);
      }
      expect(ending).not.to.include('**Report the outcome, then close.**');
      expect(ending).not.to.include('completed`');
    });
  }
  it('orders recipe reporting before task reporting and close', () => {
    const ending =
      AGENT_SYSTEM_PROMPT.split('## Reporting')[1].split('\n## ')[0];
    expect(ending).to.include('reportSkillOutcome');
    expect(ending.indexOf('reportSkillOutcome')).to.be.lessThan(
      ending.indexOf("**Report the outcome after you've seen the results.**"),
    );
    expect(ending).to.include(
      'false if a step in this recipe failed as written',
    );
    expect(ending).to.include('even if you finished another way');
    expect(ending).to.include("Cosmetic differences that didn't break a step");
    expect(ending).to.include('failure_reason');
    expect(ending).to.include('site_changed');
    for (const field of ['run_id', 'skill_use_id', 'loaded_version'])
      expect(ending).to.include(field);
    expect(ending).to.include('exactly as shown');
    expect(ending).to.include('never send `attribution_status`');
    expect(AGENT_SYSTEM_PROMPT.split('## Site recipes')[1]).not.to.include(
      '**Report the outcome (only if',
    );
    expect(COMPLIANT_AGENT_SYSTEM_PROMPT).not.to.include('reportSkillOutcome');
    expect(ending.indexOf('reportSkillOutcome')).to.be.lessThan(
      ending.indexOf('reportOutcome'),
    );
    expect(ending.indexOf('reportOutcome')).to.be.lessThan(
      ending.indexOf('`close`'),
    );
    expect(AGENT_SYSTEM_PROMPT).not.to.include(
      'As your final command in the run',
    );
    expect(AGENT_SYSTEM_PROMPT).not.to.include(
      'Send it as your last command **before** any `close`',
    );
  });
});

it('describes bounded recipe failure reasons and agent-reported provenance', () => {
  for (const reason of [
    'authentication_required',
    'site_changed',
    'blocked',
    'timeout',
    'missing_data',
    'incorrect_result',
    'unknown',
  ]) {
    expect(AGENT_SYSTEM_PROMPT).to.include(reason);
  }
  expect(AGENT_SYSTEM_PROMPT).to.include('failure_reason');
  expect(AGENT_SYSTEM_PROMPT).to.include('agent-reported');
  expect(AGENT_SYSTEM_PROMPT).to.include('not independent validation');
  expect(AGENT_SYSTEM_PROMPT).to.include('omit');
});

describe('agent system prompt contextual snapshot guidance', () => {
  for (const [name, prompt] of [
    ['full', AGENT_SYSTEM_PROMPT],
    ['compliant', COMPLIANT_AGENT_SYSTEM_PROMPT],
  ] as const) {
    it(`teaches the ${name} agent one-shot and safe multi-step lifetimes`, () => {
      expect(prompt).to.include('one-shot by default');
      expect(prompt).to.match(/snapshot[^\n]+keepSessionAlive: true/);
      expect(prompt).to.match(/Unsure[^\n]+keepSessionAlive: true/);
      expect(prompt).to.include('FIRST call');
      expect(prompt).to.include('no need to repeat the flag');
    });

    it(`keeps the ${name} prompt aware of context and destructive controls`, () => {
      expect(prompt).to.include('desc="..."');
      expect(prompt).to.include('action=METHOD URL');
      expect(prompt).to.include('autocomplete=...');
      expect(prompt).to.include('⚠ destructive');
      expect(prompt).to.include('⚠ sign-out');
      expect(prompt).to.include(
        'Before activating or navigating to a control marked',
      );
      expect(prompt).to.not.include('Before clicking a control marked');
      expect(prompt).to.include('confirm that the action is actually intended');
      expect(prompt).to.include(
        'an unlabeled destructive control is a common trap',
      );
    });
  }

  it('guides full-mode agents through safe capture recovery after loadSecret', () => {
    expect(AGENT_SYSTEM_PROMPT).to.include('clearSecrets');
    expect(AGENT_SYSTEM_PROMPT).to.include(
      'Navigation alone does not unlock backend captures',
    );
    expect(AGENT_SYSTEM_PROMPT).to.include(
      'secret-bearing content is gone from all tabs, including hidden fields',
    );
    expect(AGENT_SYSTEM_PROMPT).to.include(
      'request a new snapshot after unlocking',
    );
    expect(AGENT_SYSTEM_PROMPT).to.include('screenshot');
    expect(AGENT_SYSTEM_PROMPT).to.include('liveURL');
    expect(AGENT_SYSTEM_PROMPT).to.include('PDF');
  });

  it('does not advertise registration or credential commands on the compliant surface', () => {
    for (const text of [
      'autonomous-registration',
      'loadSecret',
      'signInStatus',
      'saveSecret',
      'findSecrets',
      'updateSecret',
      'clearSecrets',
    ]) {
      expect(COMPLIANT_AGENT_SYSTEM_PROMPT).to.not.include(text);
    }
  });
});

describe('full Agent persona and proxy guidance', () => {
  it('names the persona contract, timing, block signals, and proxy trade-off', () => {
    for (const field of [
      'emulationOs',
      'emulatedDevice',
      'deviceType',
      'screen',
      'deviceScaleFactor',
      'deviceSlot',
    ]) {
      expect(AGENT_SYSTEM_PROMPT).to.include(field);
    }
    for (const personaOnlyField of [
      'emulationOs',
      'emulatedDevice',
      'deviceType',
      'deviceScaleFactor',
      'deviceSlot',
    ]) {
      expect(COMPLIANT_AGENT_SYSTEM_PROMPT).to.not.include(personaOnlyField);
    }
    expect(AGENT_SYSTEM_PROMPT).to.match(/"ios"/);
    expect(AGENT_SYSTEM_PROMPT).to.match(/iPad/);
    expect(AGENT_SYSTEM_PROMPT).to.match(/"tablet"/);
    expect(AGENT_SYSTEM_PROMPT).to.match(/very first call|first call/i);
    expect(AGENT_SYSTEM_PROMPT).to.match(/Cloudflare|hard block/i);
    expect(AGENT_SYSTEM_PROMPT).to.match(/datacenter/i);
    expect(AGENT_SYSTEM_PROMPT).to.match(/lower-cost/i);
    expect(AGENT_SYSTEM_PROMPT).to.match(/residential.*block/i);
  });
});

describe('auth skill summaries', () => {
  it('summarize both auth skills as reporting the outcome, not a JSON shape', () => {
    const skills = AGENT_SYSTEM_PROMPT.split('## Skills')[1].split('\n## ')[0];
    for (const text of [skills, SKILL_TOOL_DESCRIPTION]) {
      expect(text).not.to.include('final JSON');
      expect(text.split('how to report the outcome').length - 1).to.equal(2);
    }
  });
});
