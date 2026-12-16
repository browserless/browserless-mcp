import assert from 'node:assert/strict';
import test from 'node:test';

import { updateMergePermission } from './merge-permission.mjs';

const repo = { owner: 'browserless', repo: 'browserless-mcp' };
const fullName = `${repo.owner}/${repo.repo}`;
const sha = 'a'.repeat(40);
const pull = (number, title) => ({
  number,
  title,
  state: 'open',
  html_url: `https://github.com/${fullName}/pull/${number}`,
  head: { sha, repo: { full_name: fullName } },
});

function fixture(...pulls) {
  const statuses = [];
  const runs = [];
  const github = {
    paginate: async (method, args, map) => {
      const { data } = await method(args);
      // Octokit flattens workflow-run pages before calling the mapper.
      const page = { data: data.workflow_runs ?? data };
      return map ? map(page) : page.data;
    },
    rest: {
      pulls: {
        list: async () => ({ data: pulls.filter((p) => p.state === 'open') }),
        get: async ({ pull_number }) => ({
          data: pulls.find((p) => p.number === pull_number),
        }),
      },
      repos: {
        createCommitStatus: async (status) => statuses.unshift(status),
        getCombinedStatusForRef: async ({ ref }) => ({
          data: { statuses: statuses.filter((s) => s.sha === ref).slice(0, 1) },
        }),
        listCommitStatusesForRef: async ({ ref }) => ({
          data: statuses.filter((s) => s.sha === ref),
        }),
        listPullRequestsAssociatedWithCommit: async () => ({ data: pulls }),
      },
      actions: {
        listWorkflowRuns: async ({ head_sha }) => ({
          data: {
            workflow_runs: runs.filter((run) => run.head_sha === head_sha),
          },
        }),
      },
    },
  };
  return {
    runs,
    statuses,
    update: (payload) =>
      updateMergePermission({ github, context: { repo, payload } }),
    state: () =>
      statuses.find((s) => s.sha === sha && s.context === 'Merge permission')
        ?.state,
  };
}

test('holds #630 and case-insensitive markers until the live title is clean', async () => {
  const pr = pull(630, 'feat: add browserless_feedback tool [DO NOT MERGE]');
  const { state, update } = fixture(pr);
  for (const title of [
    pr.title,
    'feat: add feedback [do not merge]',
    'feat: add feedback dNm',
  ]) {
    pr.title = title;
    await update({ pull_request: { ...pr, title: 'feat: old clean title' } });
    assert.equal(state(), 'pending');
  }
  pr.title = 'feat: add browserless_feedback tool';
  await update({ pull_request: pr });
  assert.equal(state(), 'success');
});

test('a clean PR cannot clear a peer title hold on the same commit', async () => {
  const hold = pull(630, 'feat: add feedback [DO NOT MERGE]');
  const clean = pull(631, 'feat: add feedback');
  const { state, update } = fixture(hold, clean);
  await update({});
  assert.equal(state(), 'pending');
  await update({ pull_request: clean });
  assert.equal(state(), 'pending');
  hold.state = 'closed';
  await update({ pull_request: hold });
  assert.equal(state(), 'success');
});

test('only same-repository titles hold a shared commit', async () => {
  const clean = pull(631, 'feat: add feedback');
  const forks = Array.from({ length: 40 }, (_, i) => {
    const pr = pull(700 + i, 'dnm');
    pr.head.repo =
      i === 0 ? null : { full_name: 'contributor/browserless-mcp' };
    return pr;
  });
  for (const peers of [[forks[0]], [forks[1]], forks]) {
    const { state, statuses, update } = fixture(clean, ...peers);
    await update({ pull_request: clean });
    assert.equal(state(), 'success');
    for (const pr of peers) {
      await update({ pull_request: pr });
      assert.equal(state(), 'success');
    }
    assert.ok(statuses.every(({ state }) => state === 'success'));
  }
});

test('release-please requires readiness and passing Test for the current head', async () => {
  const pr = pull(684, 'chore(main): release 1.56.1');
  const branch =
    'release-please--branches--main--components--@browserless.io/mcp';
  Object.assign(pr, {
    draft: true,
    user: { login: 'browserless-actions-bot[bot]' },
    base: { ref: 'main' },
  });
  Object.assign(pr.head, { ref: branch, repo: { full_name: fullName } });
  const { runs, state, update } = fixture(pr);
  const pass = {
    id: 1,
    created_at: '2026-12-16T12:00:00Z',
    head_sha: sha,
    event: 'pull_request',
    path: '.github/workflows/test.yml@refs/pull/684/merge',
    status: 'completed',
    conclusion: 'success',
    pull_requests: [{ number: pr.number }],
    head_repository: { full_name: fullName },
    html_url: 'https://github.com/example/run',
  };
  runs.push(pass);
  await update({ pull_request: pr });
  assert.equal(state(), 'pending');
  pr.draft = false;
  runs[0] = { ...pass, head_sha: 'b'.repeat(40) };
  await update({ pull_request: pr });
  assert.equal(state(), 'pending');
  runs.push(pass);
  await update({ workflow_run: pass });
  assert.equal(state(), 'success');
  runs.push({
    ...pass,
    id: 2,
    created_at: '2026-12-16T12:10:00Z',
    conclusion: 'failure',
  });
  await update({ workflow_run: runs.at(-1) });
  assert.equal(state(), 'pending');
  runs.pop();
  pr.draft = true;
  await update({ pull_request: pr });
  assert.equal(state(), 'pending');
});

test('a Test event for a clean PR opened manually does not strand its status', async () => {
  const pr = pull(685, 'chore: prepare release');
  const { state, update } = fixture(pr);
  await update({
    workflow_run: { head_sha: sha, html_url: 'https://github.com/example/run' },
  });
  assert.equal(state(), 'success');
});
