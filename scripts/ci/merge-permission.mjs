export const MERGE_HOLD =
  /\b(?:do[\s\p{P}]*not[\s\p{P}]*merge|don['’]?t[\s\p{P}]*merge|dnm)\b/iu;

const isReleasePR = (pr, repository) =>
  pr?.user?.login === 'browserless-actions-bot[bot]' &&
  pr.base.ref === 'main' &&
  pr.head.repo?.full_name === repository &&
  pr.head.ref ===
    'release-please--branches--main--components--@browserless.io/mcp';

export const updateMergePermission = async ({ github, context }) => {
  const repository = `${context.repo.owner}/${context.repo.repo}`;
  const targetURL = (pr) =>
    isReleasePR(pr, repository) ? `${pr.html_url}/checks` : pr.html_url;
  const eventPR = context.payload.pull_request;
  const workflowRun = context.payload.workflow_run;
  // Revoke success BEFORE reads that could fail. Record a known PR immediately;
  // completion events without PR metadata retain older inventories in history.
  const pendingSha =
    (eventPR && MERGE_HOLD.test(eventPR.title)) ||
    isReleasePR(eventPR, repository)
      ? eventPR.head.sha
      : workflowRun?.head_sha;
  if (pendingSha) {
    await github.rest.repos.createCommitStatus({
      ...context.repo,
      sha: pendingSha,
      context: 'Merge permission',
      state: 'pending',
      description: eventPR
        ? `Held PRs: ${eventPR.number}`
        : 'Checking release validation.',
      target_url: eventPR ? targetURL(eventPR) : workflowRun.html_url,
    });
  }
  let number = eventPR?.number;
  if (!number) {
    const open = await github.paginate(github.rest.pulls.list, {
      ...context.repo,
      state: 'open',
      per_page: 100,
    });
    number = (
      open.find((other) => isReleasePR(other, repository)) ??
      open.find((other) => other.head.sha === pendingSha) ??
      open[0]
    )?.number;
    if (!number) return;
  }
  // Events can be queued or rerun after a rename/push. Never grant permission
  // using the title or head SHA from an old webhook payload.
  const { data: pr } = await github.rest.pulls.get({
    ...context.repo,
    pull_number: number,
  });
  const isHeld = async (other) => {
    if (MERGE_HOLD.test(other.title)) return true;
    if (!isReleasePR(other, repository)) return false;
    if (other.draft) return true;
    let held = true;
    try {
      // Only the latest Test run for this PR and exact head clears the hold.
      const runs = await github.paginate(
        github.rest.actions.listWorkflowRuns,
        {
          ...context.repo,
          workflow_id: 'test.yml',
          event: 'pull_request',
          head_sha: other.head.sha,
          branch: other.head.ref,
          per_page: 100,
        },
        (response) => response.data.workflow_runs,
      );
      const run = runs
        .filter(
          (item) =>
            item.event === 'pull_request' &&
            item.path.split('@')[0] === '.github/workflows/test.yml' &&
            item.head_sha === other.head.sha &&
            item.head_repository?.full_name === repository &&
            item.pull_requests.some((pull) => pull.number === other.number),
        )
        .sort(
          (a, b) =>
            Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id,
        )[0];
      held = run?.status !== 'completed' || run.conclusion !== 'success';
    } catch {
      // Unavailable or unreadable evidence is a hold, never stale success.
    }
    return held;
  };
  const status = {
    ...context.repo,
    context: 'Merge permission',
    target_url: targetURL(pr),
  };
  const shas = new Set([pr.head.sha]);
  const writeStatus = async (
    desired,
    preservePending = false,
    holders = [],
  ) => {
    const numbers = new Set(holders.map((holder) => holder.number));
    const pending = () => {
      const description = numbers.size
        ? `Held PRs: ${[...numbers].sort((a, b) => a - b).join(',')}`
        : 'Checking review holds.';
      return {
        ...desired,
        state: 'pending',
        // Never truncate an inventory: overflow requires explicit recovery.
        description:
          description.length <= 140
            ? description
            : 'Holder inventory overflow; manual recovery required.',
      };
    };
    // Combined statuses contain only the latest entry for each context.
    let statuses;
    try {
      statuses = await github.paginate(
        github.rest.repos.getCombinedStatusForRef,
        { ...context.repo, ref: desired.sha, per_page: 100 },
        (response) => response.data.statuses,
      );
    } catch (error) {
      // Never leave an old success effective merely because reads failed.
      // History retains prior holder inventories behind this recovery marker.
      await github.rest.repos.createCommitStatus(pending());
      throw error;
    }
    const previous = statuses.find((s) => s.context === status.context);
    if (previous?.state === 'pending') {
      if (preservePending && holders.length === 0) return;
      // A failed read cannot copy the old inventory. Union pending snapshots,
      // newest first, stopping at the last completed hold episode.
      let records;
      try {
        records = await github.paginate(
          github.rest.repos.listCommitStatusesForRef,
          { ...context.repo, ref: desired.sha, per_page: 100 },
        );
      } catch (error) {
        // Preserve newly observed holders even when old history is unavailable.
        await github.rest.repos.createCommitStatus(pending());
        throw error;
      }
      for (const record of [previous, ...records]) {
        if (record.context !== status.context) continue;
        if (record.state === 'success') break;
        if (record.state !== 'pending') continue;
        if (record.description?.startsWith('Held PRs: ')) {
          const inventory = record.description.slice('Held PRs: '.length);
          if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(inventory)) return;
          for (const number of inventory.split(','))
            numbers.add(Number(number));
        } else {
          if (record.description === 'Checking release validation.') {
            // A completion can lack PR metadata, and its first lookup can fail.
            // An ordinary peer must resolve that holder rather than erase it.
            const related =
              isReleasePR(pr, repository) && pr.head.sha === desired.sha
                ? [pr]
                : await github.paginate(
                    github.rest.repos.listPullRequestsAssociatedWithCommit,
                    { ...context.repo, commit_sha: desired.sha, per_page: 100 },
                  );
            const releases = related.filter((other) =>
              isReleasePR(other, repository),
            );
            // An empty lookup cannot disprove the holder recorded before an
            // outage. Keep pending until it can be positively resolved.
            if (!releases.length) return;
            for (const release of releases) numbers.add(release.number);
            continue;
          }
          if (
            record.description ===
            'Holder inventory overflow; manual recovery required.'
          )
            return;
          const prefix = `https://github.com/${context.repo.owner}/${context.repo.repo}/pull/`;
          const number = record.target_url?.startsWith(prefix)
            ? record.target_url.slice(prefix.length).replace(/\/checks$/, '')
            : '';
          if (!/^[1-9]\d*$/.test(number)) return;
          numbers.add(Number(number));
        }
      }
      if (desired.state === 'success') {
        for (const number of numbers) {
          const holder =
            number === pr.number
              ? pr
              : (
                  await github.rest.pulls.get({
                    ...context.repo,
                    pull_number: number,
                  })
                ).data;
          if (
            holder.state === 'open' &&
            holder.head.sha === desired.sha &&
            (await isHeld(holder))
          )
            return;
        }
      }
    }
    if (desired.state === 'pending' && numbers.size) {
      // One atomic status stores ALL observed holders; never truncate this list.
      desired = pending();
    }
    if (
      previous?.state === desired.state &&
      previous.description === desired.description &&
      previous.target_url === desired.target_url
    )
      return;
    await github.rest.repos.createCommitStatus(desired);
  };

  // Commit statuses are shared by every PR using that SHA. A ready PR must
  // not clear a hold on another open PR pointing at the same commit.
  let listedPRs;
  try {
    listedPRs = await github.paginate(github.rest.pulls.list, {
      ...context.repo,
      state: 'open',
      per_page: 100,
    });
  } catch (error) {
    await writeStatus(
      {
        ...status,
        sha: pr.head.sha,
        state: 'pending',
        description: 'Checking review holds.',
      },
      true,
      pr.state === 'open' && (await isHeld(pr)) ? [pr] : [],
    );
    throw error;
  }
  // The list can omit or lag the triggering PR. Use its direct lookup instead.
  const openPRs = listedPRs.filter((other) => other.number !== pr.number);
  if (pr.state === 'open') openPRs.push(pr);
  // Workflow concurrency can replace queued events. Reconcile every open head
  // so a dropped synchronize event cannot strand a peer on an old held commit.
  // Ignore webhook `before` SHAs with no open PR: force-push can remove them.
  for (const other of openPRs) shas.add(other.head.sha);
  const failures = [];
  for (const sha of shas) {
    try {
      const holders = [];
      for (const other of openPRs) {
        if (other.head.sha === sha && (await isHeld(other)))
          holders.push(other);
      }
      const held =
        holders.find((other) => isReleasePR(other, repository)) ?? holders[0];
      await writeStatus(
        {
          ...status,
          sha,
          target_url:
            (held && targetURL(held)) ??
            openPRs.find((other) => other.head.sha === sha)?.html_url ??
            pr.html_url,
          state: held ? 'pending' : 'success',
          description: held
            ? 'Review welcome. Remove the title hold when this commit is ready to merge.'
            : 'No open PR title holds for this commit.',
        },
        false,
        holders,
      );
    } catch (error) {
      failures.push(new Error(`Could not reconcile ${sha}`, { cause: error }));
    }
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      'Merge permission reconciliation failed',
    );
};
