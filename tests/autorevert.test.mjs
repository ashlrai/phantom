import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';
import {
  applyFix,
  assessParentGate,
  decideRevertGuard,
  findFlagIssue,
  flagAnnotation,
  flagTitle,
  collectGateHistory,
  gateChainArgs,
  gateStatesArgs,
  parseGateChain,
  parseGateStates,
  openIssuesArgs,
  openRevertPulls,
  openRevertRefsArgs,
  planFlag,
  pushGateState,
  flagBody,
  flagSummary,
  approveRunArgs,
  assertRunToken,
  assertSafeCommand,
  autoMergeArgs,
  enqueueArgs,
  executePlan,
  dispatchQueueArgs,
  headRunsArgs,
  isAutoRevertCommit,
  newerConclusionFromRuns,
  planAutorevert,
  queueChecksStarted,
  queueRefFor,
  queueRefsArgs,
  planFixFollowUp,
  pullStateArgs,
  revertGitArgs,
  revertPullBody,
  revertPullTitle,
  ROTATION_NOTICE,
  runsNeedingApproval,
  secretScanFailed,
  selectRevert,
  SETTLE_DELAYS,
  settleDecision,
  settlePull,
} from '../scripts/ci/autorevert.mjs';

const sha = (char) => char.repeat(40);
const failed = sha('a');
const master = sha('b');
const repo = 'ashlrai/phantom';
const runUrl = 'https://github.com/ashlrai/phantom/actions/runs/42';

const parent = sha('c');
const greenHistory = [
  { sha: failed, parent, state: 'failure' },
  { sha: parent, parent: sha('d'), state: 'success' },
];

const base = {
  mode: 'revert',
  repo,
  runUrl,
  failedSha: failed,
  masterSha: failed,
  parentCount: 1,
  message: 'fix: landing gear\n',
  originalTitle: 'fix: landing gear',
  pullHeadRefs: [],
  pullTitles: [],
  newerConclusion: null,
  originalPull: null,
  existingPullNumber: null,
  gateHistory: greenHistory,
  openReverts: [],
};

function commandsOf(plan) {
  const rows = [...plan.prepare];
  if (plan.pullArgs) rows.push(['gh', plan.pullArgs]);
  for (const args of plan.afterPull(7)) rows.push(['gh', args]);
  return rows;
}

test('loop guard recognizes an auto-revert subject, trailer, and revert branch title', () => {
  assert.equal(isAutoRevertCommit({ message: 'revert: fix: landing gear (auto)\n' }), true);
  assert.equal(isAutoRevertCommit({ message: 'fix: landing gear\n\nAutorevert-Of: ' + failed + '\n' }), true);
  assert.equal(isAutoRevertCommit({
    message: 'Merge pull request #9\n',
    pullHeadRefs: [`revert/${failed}`],
    pullTitles: ['revert: fix: landing gear (auto)'],
  }), true);
  assert.equal(isAutoRevertCommit({ message: 'Revert "fix: landing gear"\n\nThis reverts commit ' + failed + '.\n' }), false);
  assert.equal(isAutoRevertCommit({
    message: 'ci: autorevert selftest 9\n',
    pullHeadRefs: ['revert/selftest-9'],
    pullTitles: ['ci: autorevert selftest 9'],
  }), false);
});

test('commit selection reverts the failed sha unless it is an auto-revert or a green successor', () => {
  assert.deepEqual(selectRevert({ failedSha: failed, masterSha: failed, autoRevert: false }), {
    action: 'revert', sha: failed, reason: 'failed-sha-is-master',
  });
  assert.equal(selectRevert({ failedSha: failed, masterSha: master, newerConclusion: 'success' }).reason, 'superseded-by-green-master');
  for (const newerConclusion of ['failure', 'cancelled', 'in_progress', 'queued', null]) {
    assert.equal(selectRevert({ failedSha: failed, masterSha: master, newerConclusion }).action, 'revert', String(newerConclusion));
  }
  assert.equal(selectRevert({ failedSha: failed, masterSha: failed, autoRevert: true }).reason, 'auto-revert-loop');
  assert.equal(newerConclusionFromRuns(master, [
    { event: 'pull_request', headSha: master, status: 'completed', conclusion: 'failure' },
    { event: 'push', headSha: master, status: 'completed', conclusion: 'success' },
  ]), 'success');
  assert.equal(newerConclusionFromRuns(master, [
    { event: 'push', headSha: master, status: 'in_progress', conclusion: null },
  ]), 'in_progress');
  assert.equal(newerConclusionFromRuns(master, []), null);
});

test('squash reverts omit -m and merge commits pass -m 1', () => {
  assert.deepEqual(revertGitArgs(failed, 1), ['revert', '--no-edit', failed]);
  assert.deepEqual(revertGitArgs(failed, 2), ['revert', '--no-edit', '-m', '1', failed]);
  assert.throws(() => revertGitArgs(failed, 0));
  assert.equal(revertPullTitle('fix: landing gear'), 'revert: fix: landing gear (auto)');
  assert.equal(revertPullTitle('revert: fix: landing gear (auto)'), 'revert: fix: landing gear (auto)');
});

test('a red master plans revert and squash auto-merge with no bypass and no dispatch', () => {
  const plan = planAutorevert(base);
  assert.equal(plan.action, 'revert');
  assert.equal(plan.branch, `revert/${failed}`);
  const commands = commandsOf(plan);
  assert.deepEqual(commands.map(([tool, args]) => `${tool} ${args[0]}`), [
    'git checkout', 'git revert', 'git commit', 'git push',
    'gh pr', 'gh pr',
  ]);
  assert.deepEqual(commands[1][1], ['revert', '--no-edit', failed]);
  assert.equal(commands[3][1].at(-1), `HEAD:revert/${failed}`);
  assert.deepEqual(commands[5][1], autoMergeArgs(7, repo));
  assert.match(commands[4][1].join('\n'), /revert: fix: landing gear \(auto\)/);
  assert.match(commands[4][1].join('\n'), new RegExp(`Autorevert-Of: ${failed}`));
  assert.match(commands[4][1].join('\n'), /actions\/runs\/42/);
  for (const [tool, args] of commands) assertSafeCommand(tool, args);
  const flat = commands.flat(2).join(' ');
  assert.equal(flat.includes('--admin'), false);
  assert.equal(flat.includes('--force'), false);
  assert.equal(flat.includes('workflow'), false);
  assert.equal(flat.includes('HEAD:master'), false);
});

test('a merge commit plans -m 1 and an auto-revert commit is skipped', () => {
  const merge = planAutorevert({ ...base, parentCount: 2 });
  assert.deepEqual(merge.prepare[1][1], ['revert', '--no-edit', '-m', '1', failed]);
  const loop = planAutorevert({ ...base, message: 'revert: fix: landing gear (auto)\n' });
  assert.deepEqual(loop, {
    action: 'skip', reason: 'auto-revert-loop', prepare: [], pullArgs: null, afterPull: loop.afterPull, fix: { action: 'none' },
  });
  const moved = planAutorevert({ ...base, masterSha: master, newerConclusion: 'success' });
  assert.equal(moved.reason, 'superseded-by-green-master');
  const redder = planAutorevert({ ...base, masterSha: master, newerConclusion: 'failure' });
  assert.equal(redder.action, 'revert');
  assert.equal(redder.branch, `revert/${failed}`);
});

test('an existing revert pull request is reused without another push', () => {
  const plan = planAutorevert({ ...base, existingPullNumber: 15 });
  assert.equal(plan.action, 'reuse');
  assert.deepEqual(plan.prepare, []);
  assert.equal(plan.pullArgs, null);
  assert.deepEqual(plan.afterPull(15).map((args) => args.slice(0, 3)), [['pr', 'merge', '15']]);
  assert.equal(plan.afterPull(15)[0].includes('--squash'), true);
  assert.equal(plan.afterPull(15)[0].includes('--auto'), true);
});

test('selftest plans an empty commit on revert/selftest-<run_id> and enables auto-merge', () => {
  const plan = planAutorevert({ mode: 'selftest', repo, runUrl, runId: '99', masterSha: master });
  assert.equal(plan.branch, 'revert/selftest-99');
  assert.deepEqual(plan.prepare[1][1].slice(0, 2), ['commit', '--allow-empty']);
  assert.deepEqual(plan.afterPull(3), [autoMergeArgs(3, repo)]);
  assert.throws(() => planAutorevert({ mode: 'selftest', repo, runUrl, runId: 'abc' }));
});

test('fix follow-up reopens, opens a new pull request, or comments', () => {
  const ctx = { sha: failed, runUrl };
  const closed = planFixFollowUp({
    number: 4, state: 'closed', merged: false, sameRepository: true, branchExists: true, headRef: 'cursor/fix', title: 'fix: landing gear',
  }, ctx);
  assert.equal(closed.action, 'reopen');
  assert.equal(closed.fallback.action, 'open-new');
  assert.match(closed.comment, /^Fix PR/);
  const merged = planFixFollowUp({
    number: 4, state: 'closed', merged: true, sameRepository: false, branchExists: false, headRef: 'topic', title: 'fix: landing gear',
  }, ctx);
  assert.equal(merged.fallback.action, 'comment');
  const open = planFixFollowUp({ number: 4, state: 'open', title: 'fix: landing gear' }, ctx);
  assert.equal(open.action, 'comment');
  assert.equal(planFixFollowUp(null, ctx).action, 'none');
  const calls = [];
  return applyFix(closed, async (args) => {
    calls.push(args);
    if (args[1] === 'reopen') throw new Error('merged');
  }).then(() => {
    assert.equal(calls[0][1], 'reopen');
    assert.equal(calls[1][1], 'create');
    assert.equal(calls[1].includes('--head'), true);
    assert.equal(calls[1].includes('--admin'), false);
  });
});

test('the run token is GH_TOKEN or GITHUB_TOKEN', () => {
  assert.equal(assertRunToken({ GH_TOKEN: 'app-token' }), 'app-token');
  assert.equal(assertRunToken({ GITHUB_TOKEN: 'job-token' }), 'job-token');
  assert.equal(assertRunToken({ GH_TOKEN: 'preferred', GITHUB_TOKEN: 'other' }), 'preferred');
  assert.throws(() => assertRunToken({}), /GITHUB_TOKEN is required/);
  assert.throws(() => assertRunToken({ GH_TOKEN: '', GITHUB_TOKEN: '' }), /GITHUB_TOKEN is required/);
});

test('a failed secret scan tells the revert pull request that rotation is required', () => {
  const clean = revertPullBody({ sha: failed, runUrl, originalUrl: null, secretLeak: false });
  assert.equal(clean.includes(ROTATION_NOTICE), false);
  const leaked = revertPullBody({ sha: failed, runUrl, originalUrl: null, secretLeak: true });
  assert.equal(leaked.includes(ROTATION_NOTICE), true);
  assert.equal(secretScanFailed({ jobs: [
    { name: 'Secret-shape scan', conclusion: 'failure' },
    { name: 'Merge Gate', conclusion: 'failure' },
  ] }), true);
  assert.equal(secretScanFailed({ jobs: [
    { name: 'Secret scan (diff)', conclusion: 'failure' },
  ] }), true);
  assert.equal(secretScanFailed({ jobs: [
    { name: 'Secret-shape scan', conclusion: 'success' },
    { name: 'Secret scan (diff)', conclusion: 'success' },
    { name: 'Fast gate (typecheck + affected tests)', conclusion: 'failure' },
  ] }), false);
  const plan = planAutorevert({ ...base, secretLeak: true });
  assert.match(plan.pullArgs.join('\n'), /rotation required: a revert does not un-leak a key/);
  const quiet = planAutorevert(base);
  assert.equal(quiet.pullArgs.join('\n').includes(ROTATION_NOTICE), false);
});

test('executePlan runs push, create, then auto-merge with no dispatch', async () => {
  const plan = planAutorevert(base);
  const seen = [];
  const result = await executePlan(plan, async (tool, args) => {
    seen.push([tool, args[0]]);
    if (args[0] === 'pr' && args[1] === 'create') return 'https://github.com/ashlrai/phantom/pull/19\n';
    return '';
  });
  assert.equal(result.number, 19);
  assert.deepEqual(seen, [
    ['git', 'checkout'], ['git', 'revert'], ['git', 'commit'], ['git', 'push'],
    ['gh', 'pr'], ['gh', 'pr'],
  ]);
  await assert.rejects(() => executePlan(plan, async () => 'no url here'));
});

const headSha = sha('c');
const ownRun = { event: 'pull_request', head_branch: 'revert/selftest-9', head_repository: { full_name: repo }, repository: { full_name: repo }, actor: { login: 'github-actions[bot]' } };
const ownPull = { isCrossRepository: false, headRefName: 'revert/selftest-9', author: { login: 'github-actions' } };
const pullNode = 'PR_kwDOtest';

test('settle commands approve by run id, read the pull request, and enqueue by node id', () => {
  assert.deepEqual(approveRunArgs(repo, 5), ['api', '-X', 'POST', 'repos/ashlrai/phantom/actions/runs/5/approve']);
  assert.deepEqual(headRunsArgs(repo, headSha), ['api', 'repos/ashlrai/phantom/actions/runs?head_sha=' + headSha + '&per_page=100']);
  assert.throws(() => approveRunArgs(repo, 0));
  assert.throws(() => approveRunArgs(repo, '5; rm'));
  assert.throws(() => headRunsArgs(repo, 'main'));
  const enqueue = enqueueArgs(pullNode);
  assert.match(enqueue.join(' '), /enqueuePullRequest\(input:\{pullRequestId:\$id\}\)/);
  assert.equal(enqueue.includes('id=' + pullNode), true);
  assert.throws(() => enqueueArgs('PR x"'));
  assert.equal(pullStateArgs(9, repo).includes('number=9'), true);
  assert.throws(() => pullStateArgs(0, repo));
  for (const args of [approveRunArgs(repo, 5), enqueue, pullStateArgs(9, repo)]) assertSafeCommand('gh', args);
  assert.equal([...approveRunArgs(repo, 5), ...enqueue].some((arg) => /--admin|--force/.test(arg)), false);
});

test('only runs on the head sha that wait for approval are approved', () => {
  const runs = {
    workflow_runs: [
      { ...ownRun, id: 1, head_sha: headSha, status: 'completed', conclusion: 'action_required' },
      { ...ownRun, id: 2, head_sha: headSha, status: 'waiting', conclusion: null },
      { ...ownRun, id: 3, head_sha: headSha, status: 'completed', conclusion: 'success' },
      { ...ownRun, id: 4, head_sha: headSha, status: 'in_progress', conclusion: null },
      { ...ownRun, id: 5, head_sha: sha('d'), status: 'completed', conclusion: 'action_required' },
      { ...ownRun, id: 'x', head_sha: headSha, status: 'waiting' },
    ],
  };
  assert.deepEqual(runsNeedingApproval(runs, headSha, repo), [1, 2]);
  assert.deepEqual(runsNeedingApproval({}, headSha, repo), []);
  assert.deepEqual(runsNeedingApproval(null, headSha, repo), []);
});

test('settle decision waits until green, then enqueues, and stops on closed or conflicts', () => {
  const pull = (patch) => ({ ...ownPull, state: 'OPEN', merged: false, isInMergeQueue: false, mergeStateStatus: 'BLOCKED', ...patch });
  assert.equal(settleDecision(pull({})).action, 'wait');
  assert.equal(settleDecision(pull({ mergeStateStatus: 'BEHIND' })).action, 'wait');
  assert.equal(settleDecision(pull({ mergeStateStatus: 'CLEAN' })).action, 'enqueue');
  assert.equal(settleDecision(pull({ mergeStateStatus: 'UNSTABLE' })).action, 'enqueue');
  assert.deepEqual(settleDecision(pull({ mergeStateStatus: 'CLEAN', isInMergeQueue: true })), { action: 'done', reason: 'in-merge-queue' });
  assert.equal(settleDecision(pull({ state: 'MERGED', merged: true })).reason, 'merged');
  assert.equal(settleDecision(pull({ state: 'CLOSED' })).action, 'stop');
  assert.equal(settleDecision(pull({ mergeStateStatus: 'DIRTY' })).action, 'stop');
  assert.equal(settleDecision(null).action, 'wait');
  assert.equal(SETTLE_DELAYS.length <= 60, true);
});

test('runs from a fork, a pull_request_target event, or a non-bot actor are never approved', () => {
  const waiting = { head_sha: headSha, status: 'completed', conclusion: 'action_required' };
  const fork = { ...ownRun, ...waiting, id: 2, head_repository: { full_name: 'someone/phantom' } };
  const target = { ...ownRun, ...waiting, id: 3, event: 'pull_request_target' };
  const outsider = { ...ownRun, ...waiting, id: 4, actor: { login: 'outside-contributor' } };
  const own = { ...ownRun, ...waiting, id: 1 };
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [own, fork, target, outsider] }, headSha, repo), [1]);
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [fork] }, headSha, repo), []);
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [target] }, headSha, repo), []);
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [outsider] }, headSha, repo), []);
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [{ ...own, repository: { full_name: 'someone/phantom' } }] }, headSha, repo), []);
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [{ ...own, head_branch: 'feature/not-a-revert' }] }, headSha, repo), []);
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [{ ...waiting, id: 7 }] }, headSha, repo), []);
  assert.deepEqual(runsNeedingApproval({ workflow_runs: [own] }, headSha), []);
});

test('settle decision stops a cross-repo, non-revert, or non-bot pull request before enqueue', () => {
  const green = { ...ownPull, state: 'OPEN', merged: false, isInMergeQueue: false, mergeStateStatus: 'CLEAN' };
  assert.equal(settleDecision(green).action, 'enqueue');
  assert.equal(settleDecision({ ...green, author: { login: 'app/github-actions' } }).action, 'enqueue');
  assert.deepEqual(settleDecision({ ...green, isCrossRepository: true }), { action: 'stop', reason: 'cross-repository' });
  assert.equal(settleDecision({ ...green, isCrossRepository: undefined }).action, 'stop');
  assert.deepEqual(settleDecision({ ...green, headRefName: 'feature/not-a-revert' }), { action: 'stop', reason: 'not-revert-branch' });
  assert.deepEqual(settleDecision({ ...green, author: { login: 'outside-contributor' } }), { action: 'stop', reason: 'not-bot-author' });
  assert.equal(settleDecision({ ...green, author: null }).action, 'stop');
  assert.equal(settleDecision({ ...green, isInMergeQueue: true, isCrossRepository: true }).action, 'stop');
});

test('settle neither approves nor enqueues a pull request that is not the bot revert', async () => {
  for (const bad of [{ isCrossRepository: true }, { headRefName: 'feature/not-a-revert' }, { author: { login: 'outside-contributor' } }]) {
    const h = settleHarness([{ ...bad, mergeStateStatus: 'CLEAN' }], { runsByPoll: [pending(31)] });
    const result = await settlePull({ repo, number: 9, run: h.run, sleep: h.sleep, log: h.log, delays: [0, 1] });
    assert.equal(result.failed, true);
    assert.equal(result.enqueues, 0);
    assert.equal(h.calls.some((args) => args.join(' ').includes('/approve')), false);
    assert.equal(h.calls.some((args) => args.join(' ').includes('enqueuePullRequest')), false);
  }
});

function settleHarness(views, { runsByPoll = [], enqueueFails = false } = {}) {
  const calls = [];
  const logs = [];
  let poll = -1;
  const run = async (tool, args) => {
    assert.equal(tool, 'gh');
    calls.push(args);
    const text = args.join(' ');
    if (text.includes('enqueuePullRequest')) {
      if (enqueueFails) throw new Error('Resource not accessible by integration');
      return '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"E1","state":"QUEUED","position":1}}}}';
    }
    if (text.includes('refPrefix')) return JSON.stringify({ data: { repository: { refs: { nodes: [] } } } });
    if (args[0] === 'pr' && args[1] === 'close') return '';
    if (args[0] === 'api' && args[1] === 'graphql') {
      poll += 1;
      const view = views[Math.min(poll, views.length - 1)];
      return JSON.stringify({ data: { repository: { pullRequest: { ...ownPull, id: pullNode, headRefOid: headSha, state: 'OPEN', merged: false, isInMergeQueue: false, ...view } } } });
    }
    if (text.includes('/actions/runs?head_sha')) {
      return JSON.stringify({ workflow_runs: runsByPoll[Math.min(poll, runsByPoll.length - 1)] ?? [] });
    }
    if (text.includes('/approve')) return '{}';
    throw new Error('unexpected command ' + text);
  };
  return { run, calls, logs, log: (line) => logs.push(line), sleep: async () => {} };
}

const pending = (...ids) => ids.map((id) => ({ ...ownRun, id, head_sha: headSha, status: 'completed', conclusion: 'action_required' }));

test('settle approves pending runs, waits for green, then enqueues and logs the response', async () => {
  const h = settleHarness(
    [{ mergeStateStatus: 'BLOCKED' }, { mergeStateStatus: 'BLOCKED' }, { mergeStateStatus: 'CLEAN' }, { mergeStateStatus: 'CLEAN', isInMergeQueue: true }, { state: 'MERGED', merged: true }],
    { runsByPoll: [pending(11, 12), pending(), pending()] },
  );
  const result = await settlePull({ repo, number: 9, run: h.run, sleep: h.sleep, log: h.log, delays: [0, 1, 1, 1, 1], queuePoll: { fast: 0, slow: 0, watch: 0, passes: 10 } });
  assert.deepEqual(result, { result: 'merged', enqueues: 1, dispatches: 0 });
  const approved = h.calls.filter((args) => args.join(' ').includes('/approve')).map((args) => args.at(-1));
  assert.deepEqual(approved, [
    'repos/ashlrai/phantom/actions/runs/11/approve',
    'repos/ashlrai/phantom/actions/runs/12/approve',
  ]);
  assert.equal(h.calls.filter((args) => args.join(' ').includes('enqueuePullRequest')).length, 1);
  assert.equal(h.logs.some((line) => line.startsWith('enqueuePullRequest response: ') && line.includes('QUEUED')), true);
  assert.equal(h.calls.flat().some((arg) => /--admin|--force/.test(arg)), false);
});

test('settle does not enqueue a pull request that auto-merge already queued', async () => {
  const h = settleHarness([{ mergeStateStatus: 'BLOCKED' }, { mergeStateStatus: 'CLEAN', isInMergeQueue: true }, { state: 'MERGED', merged: true }]);
  const result = await settlePull({ repo, number: 9, run: h.run, sleep: h.sleep, log: h.log, delays: [0, 1], queuePoll: { fast: 0, slow: 0, watch: 0, passes: 10 } });
  assert.equal(result.result, 'merged');
  assert.equal(result.enqueues, 0);
  assert.equal(h.calls.some((args) => args.join(' ').includes('enqueuePullRequest')), false);
});

test('settle reports a refused enqueue and a timeout as failed', async () => {
  const h = settleHarness([{ mergeStateStatus: 'CLEAN' }], { enqueueFails: true });
  const result = await settlePull({ repo, number: 9, run: h.run, sleep: h.sleep, log: h.log, delays: [0, 1, 1] });
  assert.equal(result.result, 'timeout');
  assert.equal(result.failed, true);
  assert.equal(result.enqueues, 3);
  assert.equal(h.logs.filter((line) => line.startsWith('enqueuePullRequest failed: ')).length, 3);
  const blocked = settleHarness([{ mergeStateStatus: 'BLOCKED' }]);
  const never = await settlePull({ repo, number: 9, run: blocked.run, sleep: blocked.sleep, log: blocked.log, delays: [0, 1] });
  assert.deepEqual(never, { result: 'timeout', enqueues: 0, dispatches: 0, failed: true });
  assert.equal(blocked.calls.some((args) => args.join(' ').includes('enqueuePullRequest')), false);
  const closed = settleHarness([{ state: 'CLOSED' }]);
  assert.equal((await settlePull({ repo, number: 9, run: closed.run, sleep: closed.sleep, log: closed.log, delays: [0] })).failed, true);
});

test('settle survives a failed pull request read and keeps polling', async () => {
  let reads = 0;
  const logs = [];
  const run = async (tool, args) => {
    const text = args.join(' ');
    if (text.includes('/approve')) throw new Error('409 not pending');
    if (text.includes('/actions/runs?head_sha')) return JSON.stringify({ workflow_runs: pending(21) });
    reads += 1;
    if (reads === 1) throw new Error('502 bad gateway');
    return JSON.stringify({ data: { repository: { pullRequest: { ...ownPull, id: pullNode, headRefOid: headSha, state: 'MERGED', merged: true } } } });
  };
  const result = await settlePull({ repo, number: 9, run, sleep: async () => {}, log: (line) => logs.push(line), delays: [0, 1] });
  assert.equal(result.result, 'merged');
  assert.match(logs[0], /^pull request read failed: 502/);
});

test('executePlan enables auto-merge, then settles; a refused --auto falls through to settle', async () => {
  const plan = planAutorevert(base);
  const seen = [];
  const logs = [];
  let settledWith = null;
  const run = async (tool, args) => {
    seen.push(args.slice(0, 2).join(' '));
    if (args[0] === 'pr' && args[1] === 'create') return 'https://github.com/ashlrai/phantom/pull/19\n';
    if (args[0] === 'pr' && args[1] === 'merge') throw new Error('auto merge is not allowed');
    return '';
  };
  const result = await executePlan(plan, run, { log: (line) => logs.push(line), settle: async (number) => { settledWith = number; return { result: 'in-merge-queue', enqueues: 1 }; } });
  assert.equal(settledWith, 19);
  assert.deepEqual(result.settled, { result: 'in-merge-queue', enqueues: 1 });
  assert.equal(seen.at(-1), 'pr merge');
  assert.match(logs[0], /^auto-merge not enabled: /);
  await assert.rejects(() => executePlan(plan, run), /auto merge is not allowed/);
});

const queueSha = sha('e');
const queueRef = 'gh-readonly-queue/master/pr-9-' + sha('f');
// The real GraphQL shape: refs(refPrefix: 'refs/heads/gh-readonly-queue/master/') strips the prefix.
const queueName = 'pr-9-' + sha('f');
const refsPayload = (name = queueName, oid = queueSha) => ({ data: { repository: { refs: { nodes: [{ name, target: { oid } }] } } } });
const dispatchRun = (head, status, conclusion = null) => ({ head_sha: head, event: 'workflow_dispatch', path: '.github/workflows/ci.yml', status, conclusion });

test('the queue ref query prefix ends with a slash and names come back stripped', () => {
  const args = queueRefsArgs(repo, 9);
  assert.equal(args.includes('prefix=refs/heads/gh-readonly-queue/master/'), true);
  assert.equal(args.find((arg) => arg.startsWith('prefix=')).endsWith('/'), true);
  assert.match(args.find((arg) => arg.startsWith('query=')), /refs\(refPrefix:\$prefix,first:100\)/);
});

test('queue ref lookup matches only this pull request merge queue ref, in every name shape', () => {
  for (const name of [queueName, 'master/' + queueName, queueRef, 'refs/heads/' + queueRef]) {
    assert.deepEqual(queueRefFor(refsPayload(name), 9), { ref: queueRef, sha: queueSha }, name);
  }
  for (const name of ['pr-90-' + sha('f'), 'pr-8-' + sha('f'), 'master/pr-90-' + sha('f'), 'main/pr-9-' + sha('f'),
    'gh-readonly-queue/master/pr-90-' + sha('f'), 'gh-readonly-queue/master/pr-8-' + sha('f'), 'gh-readonly-queue/main/pr-9-' + sha('f'),
    'gh-readonly-queue/x', 'x', sha('f'), 'pr-9-zzz', 'master/pr-9-zzz', 'gh-readonly-queue/master/pr-9-zzz']) {
    assert.equal(queueRefFor(refsPayload(name), 9), null, name);
  }
  assert.equal(queueRefFor(refsPayload(queueName, 'short'), 9), null);
  assert.equal(queueRefFor({}, 9), null);
  assert.deepEqual(dispatchQueueArgs(repo, queueRef), ['workflow', 'run', 'ci.yml', '--repo', repo, '--ref', queueRef]);
  for (const bad of ['master', 'revert/selftest-9', 'gh-readonly-queue/x', 'gh-readonly-queue/master/pr-9-zzz', 'gh-readonly-queue/master/pr-0-' + sha('f'),
    'gh-readonly-queue/main/pr-9-' + sha('f'), 'refs/heads/gh-readonly-queue/master/pr-9-' + sha('f'), queueName, 'master/' + queueName, queueRef + ';x']) {
    assert.throws(() => dispatchQueueArgs(repo, bad), undefined, bad);
  }
});

test('only a merge_group run or a dispatched run that is queued, running or successful counts as started', () => {
  const ci = (event, head = queueSha, path = '.github/workflows/ci.yml') => ({ head_sha: head, event, path });
  assert.equal(queueChecksStarted({ workflow_runs: [ci('merge_group')] }, queueSha), true);
  assert.equal(queueChecksStarted({ workflow_runs: [{ ...ci('merge_group'), status: 'completed', conclusion: 'failure' }] }, queueSha), true);
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
    assert.equal(queueChecksStarted({ workflow_runs: [dispatchRun(queueSha, status)] }, queueSha), true, status);
  }
  assert.equal(queueChecksStarted({ workflow_runs: [dispatchRun(queueSha, 'completed', 'success')] }, queueSha), true);
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', 'startup_failure', null]) {
    assert.equal(queueChecksStarted({ workflow_runs: [dispatchRun(queueSha, 'completed', conclusion)] }, queueSha), false, String(conclusion));
  }
  assert.equal(queueChecksStarted({ workflow_runs: [ci('merge_group', queueSha, '.github/workflows/merge-queue-reaper.yml')] }, queueSha), false);
  assert.equal(queueChecksStarted({ workflow_runs: [ci('pull_request')] }, queueSha), false);
  assert.equal(queueChecksStarted({ workflow_runs: [ci('merge_group', sha('a'))] }, queueSha), false);
  assert.equal(queueChecksStarted({}, queueSha), false);
});

// A gh stub for a pull request that is already in the merge queue for queuedPolls
// polls, then merged. Each dispatch adds a ci.yml run on the current queue sha
// whose state comes from outcomes.
function queueHarness({ refs = [refsPayload()], runs = {}, outcomes = [{ status: 'in_progress' }], queuedPolls = 20, refError = null } = {}) {
  const calls = [];
  const logs = [];
  const dispatched = [];
  const closed = [];
  let refPoll = -1;
  let pullPoll = -1;
  let currentSha = queueSha;
  const run = async (tool, args) => {
    calls.push(args);
    const text = args.join(' ');
    if (text.includes('enqueuePullRequest')) return '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"state":"QUEUED"}}}}';
    if (text.includes('refPrefix')) {
      if (refError) throw new Error(refError);
      refPoll += 1;
      const payload = refs[Math.min(refPoll, refs.length - 1)];
      currentSha = payload.data.repository.refs.nodes[0].target.oid;
      return JSON.stringify(payload);
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      pullPoll += 1;
      const merged = pullPoll >= queuedPolls;
      return JSON.stringify({ data: { repository: { pullRequest: { ...ownPull, id: pullNode, headRefOid: headSha, state: merged ? 'MERGED' : 'OPEN', merged, isInMergeQueue: !merged, mergeStateStatus: 'CLEAN' } } } });
    }
    if (text.includes('/actions/runs?head_sha=')) {
      const requested = text.split('/actions/runs?head_sha=')[1].split('&')[0];
      const mine = dispatched.filter((entry) => entry.sha === requested)
        .map((entry) => dispatchRun(requested, outcomes[Math.min(entry.index, outcomes.length - 1)].status, outcomes[Math.min(entry.index, outcomes.length - 1)].conclusion ?? null));
      return JSON.stringify({ workflow_runs: [...(runs[requested] ?? []), ...mine] });
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      dispatched.push({ sha: currentSha, ref: args.at(-1), index: dispatched.length });
      return '';
    }
    if (args[0] === 'pr' && args[1] === 'close') {
      closed.push(args);
      return '';
    }
    throw new Error('unexpected command ' + text);
  };
  return { run, calls, logs, dispatched, closed, log: (line) => logs.push(line), sleep: async () => {} };
}
const dispatchesOf = (h) => h.dispatched.map((entry) => entry.ref);
const poll = (passes) => ({ fast: 0, slow: 0, watch: 0, passes });
const settleQueued = (h, passes = 12) => settlePull({ repo, number: 9, run: h.run, sleep: h.sleep, log: h.log, delays: [0, 0], queuePoll: poll(passes) });

test('a queued revert with no merge_group run gets ci.yml dispatched on the first poll, using the real ref shape', async () => {
  const h = queueHarness({ queuedPolls: 5 });
  const result = await settleQueued(h);
  assert.equal(result.result, 'merged');
  assert.equal(result.dispatches, 1);
  assert.deepEqual(dispatchesOf(h), [queueRef]);
  assert.equal(h.logs.some((line) => line.startsWith('queue ref read failed')), false);
  assert.equal(h.logs.some((line) => line.includes('dispatched ci.yml on ' + queueRef + ' at ' + queueSha + ' (attempt 1)')), true);
  assert.equal(h.closed.length, 0);
  // One pull read, one refs read, then the dispatch.
  const kinds = h.calls.map((args) => (args.join(' ').includes('refPrefix') ? 'refs' : args[0] === 'workflow' ? 'dispatch' : args[1] === 'graphql' ? 'pull' : 'other'));
  assert.deepEqual(kinds.filter((kind) => kind !== 'other').slice(0, 3), ['pull', 'refs', 'dispatch']);
});

test('a queued revert whose queue sha already has a merge_group run is not dispatched', async () => {
  const h = queueHarness({ queuedPolls: 3, runs: { [queueSha]: [{ head_sha: queueSha, event: 'merge_group', path: '.github/workflows/ci.yml' }] } });
  const result = await settleQueued(h);
  assert.equal(result.dispatches, 0);
  assert.equal(result.result, 'merged');
  assert.deepEqual(dispatchesOf(h), []);
});

test('a failed dispatched run is retried and a running one is left alone', async () => {
  const h = queueHarness({ queuedPolls: 12, outcomes: [{ status: 'completed', conclusion: 'failure' }, { status: 'in_progress' }] });
  const result = await settleQueued(h);
  assert.equal(result.dispatches, 2);
  assert.equal(result.result, 'merged');
  assert.deepEqual(dispatchesOf(h), [queueRef, queueRef]);
});

test('a cancelled dispatched run is retried, and a successful one is not', async () => {
  const cancelled = queueHarness({ queuedPolls: 12, outcomes: [{ status: 'completed', conclusion: 'cancelled' }, { status: 'completed', conclusion: 'success' }] });
  assert.equal((await settleQueued(cancelled)).dispatches, 2);
  const passed = queueHarness({ queuedPolls: 12, outcomes: [{ status: 'completed', conclusion: 'success' }] });
  assert.equal((await settleQueued(passed)).dispatches, 1);
});

test('retries are bounded at 3 per queue sha, then the bot closes its revert pull request and fails loudly', async () => {
  const h = queueHarness({ outcomes: [{ status: 'completed', conclusion: 'failure' }] });
  const result = await settleQueued(h, 40);
  assert.equal(result.dispatches, 3);
  assert.equal(result.failed, true);
  assert.equal(result.result, 'queue-checks-not-started');
  assert.equal(h.logs.some((line) => line.includes('(attempt 4)')), false);
  assert.equal(h.closed.length, 1);
  assert.deepEqual(h.closed[0].slice(0, 5), ['pr', 'close', '9', '--repo', repo]);
  assert.equal(h.closed[0].includes('--delete-branch'), false);
  assert.match(h.closed[0].at(-1), /^Auto-revert gave up and is closing this pull request: no ci\.yml run started/);
  assert.equal(h.closed[0].at(-1).includes('\u2014'), false);
});

test('a ref lookup that keeps failing is logged each time, then the bot gives up and closes the pull request', async () => {
  const h = queueHarness({ refError: 'gh api graphql failed: refPrefix must end with a /' });
  const result = await settleQueued(h, 40);
  assert.equal(result.result, 'queue-checks-not-started');
  assert.equal(result.failed, true);
  assert.equal(h.logs.some((line) => line.startsWith('queue ref read failed (1 in a row)')), true);
  assert.equal(h.logs.some((line) => line === 'queue ref read failed 6 times in a row, giving up'), true);
  assert.equal(h.dispatched.length, 0);
  assert.equal(h.closed.length, 1);
});

test('a pull request that drops out of the queue is re-enqueued twice at most, then closed', async () => {
  const clean = { mergeStateStatus: 'CLEAN' };
  const queuedView = { mergeStateStatus: 'CLEAN', isInMergeQueue: true };
  const h = settleHarness([clean, queuedView, clean, queuedView, clean, queuedView, clean]);
  const result = await settlePull({ repo, number: 9, run: h.run, sleep: h.sleep, log: h.log, delays: Array(10).fill(0), queuePoll: poll(30) });
  assert.equal(result.result, 'enqueue-cap');
  assert.equal(result.failed, true);
  assert.equal(h.calls.filter((args) => args.join(' ').includes('enqueuePullRequest')).length, 3);
  assert.equal(h.logs.some((line) => line.includes('left the merge queue without merging')), true);
  assert.equal(h.logs.some((line) => line.includes('(re-enqueue 2 of 2)')), true);
  assert.equal(h.logs.some((line) => line.startsWith('enqueue cap reached')), true);
  assert.equal(h.calls.filter((args) => args[0] === 'pr' && args[1] === 'close').length, 1);
});

test('a pull request stuck in the queue past the watch limit is closed', async () => {
  const h = queueHarness({ runs: { [queueSha]: [{ head_sha: queueSha, event: 'merge_group', path: '.github/workflows/ci.yml' }] } });
  const result = await settleQueued(h, 4);
  assert.equal(result.result, 'queue-watch-timeout');
  assert.equal(result.failed, true);
  assert.equal(h.closed.length, 1);
  const timed = queueHarness({ runs: { [queueSha]: [{ head_sha: queueSha, event: 'merge_group', path: '.github/workflows/ci.yml' }] } });
  const bySeconds = await settlePull({ repo, number: 9, run: timed.run, sleep: timed.sleep, log: timed.log, delays: [0], queuePoll: { fast: 5, slow: 20, watch: 60, passes: 400 } });
  assert.equal(bySeconds.result, 'queue-watch-timeout');
});

test('a rebuilt merge group with a new queue sha is checked and dispatched again', async () => {
  const nextSha = sha('b');
  const nextName = 'pr-9-' + sha('c');
  const nextRef = 'gh-readonly-queue/master/' + nextName;
  const h = queueHarness({ queuedPolls: 8, refs: [refsPayload(), refsPayload(nextName, nextSha)] });
  const result = await settleQueued(h);
  assert.equal(result.dispatches, 2);
  assert.deepEqual(dispatchesOf(h), [queueRef, nextRef]);
});

test('a queue ref of another pull request or a malformed one is never dispatched', async () => {
  for (const name of ['pr-10-' + sha('f'), 'master/pr-10-' + sha('f'), 'gh-readonly-queue/master/pr-10-' + sha('f'), 'gh-readonly-queue/x', 'x']) {
    const h = queueHarness({ queuedPolls: 3, refs: [refsPayload(name)] });
    const result = await settleQueued(h);
    assert.equal(result.dispatches, 0, name);
    assert.deepEqual(dispatchesOf(h), [], name);
  }
});

// ---- revert guard ------------------------------------------------------------

const suite = (event, conclusion, status = 'COMPLETED', name = 'Merge Gate', workflow = 'CI', resourcePath = '/ashlrai/phantom/actions/workflows/ci.yml') => ({
  workflowRun: { event, workflow: { name: workflow, resourcePath } },
  checkRuns: { nodes: [{ name, status, conclusion }] },
});
const node = (oid, parentOid, suites) => ({ oid, parents: { nodes: parentOid ? [{ oid: parentOid }] : [] }, checkSuites: { nodes: suites } });
// A fake gh over a commit list: the chain query returns oids and parents, the state query returns suites.
function fakeGh(nodes, calls = []) {
  return async (tool, args) => {
    assert.equal(tool, 'gh');
    const query = args.find((arg) => arg.startsWith('query='));
    calls.push(query);
    if (query.includes('history(first:')) {
      return JSON.stringify({ data: { repository: { object: { history: { nodes: nodes.map((n) => ({ oid: n.oid, parents: n.parents })) } } } } });
    }
    const repository = {};
    [...query.matchAll(/(c\d+):object\(oid:"([0-9a-f]{40})"\)/g)].forEach(([, alias, oid]) => {
      const found = nodes.find((n) => n.oid === oid);
      repository[alias] = found ? { oid, checkSuites: found.checkSuites } : null;
    });
    return JSON.stringify({ data: { repository } });
  };
}
const hist = (...rows) => rows.map(([s, p, state]) => ({ sha: s, parent: p, state }));

test('push gate state reads only the push run of the CI Merge Gate job', () => {
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'SUCCESS')])), 'success');
  assert.equal(pushGateState(node(sha('1'), null, [suite('merge_group', 'SUCCESS')])), 'missing');
  assert.equal(pushGateState(node(sha('1'), null, [suite('workflow_dispatch', 'SUCCESS')])), 'missing');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'SUCCESS', 'COMPLETED', 'Other job')])), 'missing');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'SUCCESS', 'COMPLETED', 'Merge Gate', 'Release')])), 'missing');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'SUCCESS', 'COMPLETED', 'Merge Gate', 'CI', '/ashlrai/phantom/actions/workflows/other.yml')])), 'missing');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'FAILURE')])), 'failure');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'TIMED_OUT')])), 'failure');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'CANCELLED')])), 'cancelled');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'SKIPPED')])), 'cancelled');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', null, 'IN_PROGRESS')])), 'pending');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', null, 'QUEUED')])), 'pending');
  assert.equal(pushGateState(node(sha('1'), null, [suite('push', 'FAILURE'), suite('push', 'SUCCESS')])), 'success');
  assert.equal(pushGateState({}), 'missing');
});

test('the parent gate must be a completed push success, each other state skips with its own reason', () => {
  const ok = assessParentGate({ failedSha: failed, history: hist([failed, parent, 'failure'], [parent, sha('d'), 'success']) });
  assert.deepEqual(ok, { ok: true, lastGreen: parent });
  for (const [state, reason] of [['failure', 'parent-gate-red'], ['missing', 'parent-gate-missing'], ['cancelled', 'parent-gate-cancelled'], ['pending', 'parent-gate-pending']]) {
    const got = assessParentGate({ failedSha: failed, history: hist([failed, parent, 'failure'], [parent, sha('d'), state]) });
    assert.equal(got.ok, false, state);
    assert.equal(got.reason, reason, state);
    assert.equal(got.flag, undefined, state + ' parent with no green ancestor in the window has no range to flag');
  }
  assert.equal(assessParentGate({ failedSha: failed, history: null }).reason, 'gate-history-unreadable');
  assert.equal(assessParentGate({ failedSha: failed, history: [] }).reason, 'gate-history-unreadable');
  assert.equal(assessParentGate({ failedSha: failed, history: hist([failed, parent, 'failure']) }).reason, 'gate-history-unreadable');
  assert.equal(assessParentGate({ failedSha: failed, history: hist([failed, null, 'failure']) }).reason, 'no-parent-commit');
});

test('a red parent over a green ancestor is master already red: skip, no flag', () => {
  const got = assessParentGate({ failedSha: failed, history: hist([failed, parent, 'failure'], [parent, sha('d'), 'failure'], [sha('d'), sha('e'), 'success']) });
  assert.deepEqual(got, { ok: false, reason: 'parent-gate-red', lastGreen: sha('d') });
});

test('a push run gap between the last green sha and the failure flags the range', () => {
  const got = assessParentGate({ failedSha: failed, history: hist([failed, parent, 'failure'], [parent, sha('d'), 'missing'], [sha('d'), sha('e'), 'success']) });
  assert.equal(got.reason, 'culprit-unclear');
  assert.deepEqual(got.flag, { lastGreen: sha('d'), sha: failed, suspects: [{ sha: parent, state: 'missing' }, { sha: failed, state: 'failed-here' }] });
  const cancelled = assessParentGate({ failedSha: failed, history: hist([failed, parent, 'failure'], [parent, sha('d'), 'cancelled'], [sha('d'), null, 'success']) });
  assert.equal(cancelled.reason, 'culprit-unclear');
});

test('the open revert cap counts every revert/ pull request except this commit own branch', () => {
  const history = greenHistory;
  assert.deepEqual(decideRevertGuard({ failedSha: failed, history, openReverts: [] }), { action: 'revert', lastGreen: parent });
  const capped = decideRevertGuard({ failedSha: failed, history, openReverts: [{ number: 9, headRefName: 'revert/' + sha('f') }] });
  assert.deepEqual(capped, { action: 'skip', reason: 'revert-pr-open', openNumbers: [9] });
  assert.equal(decideRevertGuard({ failedSha: failed, history, openReverts: [{ number: 9, headRefName: 'revert/selftest-5' }] }).reason, 'revert-pr-open');
  assert.equal(decideRevertGuard({ failedSha: failed, history, openReverts: [{ number: 9, headRefName: 'revert/' + failed }] }).action, 'revert');
  assert.equal(decideRevertGuard({ failedSha: failed, history, openReverts: null }).reason, 'open-reverts-unreadable');
  assert.equal(decideRevertGuard({ failedSha: failed, history: null, openReverts: [] }).reason, 'gate-history-unreadable');
});

test('the plan reverts only after a green parent push run and fails closed without the guard inputs', () => {
  assert.equal(planAutorevert(base).action, 'revert');
  const red = planAutorevert({ ...base, gateHistory: hist([failed, parent, 'failure'], [parent, sha('d'), 'failure']) });
  assert.deepEqual([red.action, red.reason, red.prepare], ['skip', 'parent-gate-red', []]);
  assert.equal(planAutorevert({ ...base, gateHistory: hist([failed, parent, 'failure'], [parent, sha('d'), 'pending']) }).reason, 'parent-gate-pending');
  assert.equal(planAutorevert({ ...base, gateHistory: undefined }).reason, 'gate-history-unreadable');
  assert.equal(planAutorevert({ ...base, openReverts: undefined }).reason, 'open-reverts-unreadable');
  const capped = planAutorevert({ ...base, openReverts: [{ number: 3, headRefName: 'revert/' + sha('f') }] });
  assert.deepEqual([capped.action, capped.reason, capped.pullArgs], ['skip', 'revert-pr-open', null]);
  const reuse = planAutorevert({ ...base, existingPullNumber: 15, openReverts: [{ number: 15, headRefName: 'revert/' + failed }] });
  assert.equal(reuse.action, 'reuse');
  const loop = planAutorevert({ ...base, message: 'revert: fix: landing gear (auto)\n', gateHistory: null });
  assert.equal(loop.reason, 'auto-revert-loop');
  const moved = planAutorevert({ ...base, masterSha: master, newerConclusion: 'success', gateHistory: null });
  assert.equal(moved.reason, 'superseded-by-green-master');
});

test('a culprit with no push run and four red commits after it gives 0 reverts and 1 flag', async () => {
  // Newest first: d4 d3 d2 d1 are red, culprit c never got a push run, g is the last green.
  const [g, c, d1, d2, d3, d4] = ['1', '2', '3', '4', '5', '6'].map(sha);
  const nodes = [
    node(d4, d3, [suite('merge_group', 'SUCCESS'), suite('push', 'FAILURE')]),
    node(d3, d2, [suite('merge_group', 'SUCCESS'), suite('push', 'FAILURE')]),
    node(d2, d1, [suite('merge_group', 'SUCCESS'), suite('push', 'FAILURE')]),
    node(d1, c, [suite('merge_group', 'SUCCESS'), suite('push', 'FAILURE')]),
    node(c, g, [suite('merge_group', 'SUCCESS')]),
    node(g, sha('0'), [suite('merge_group', 'SUCCESS'), suite('push', 'SUCCESS')]),
  ];
  const history = await collectGateHistory({ repo, failedSha: d4, run: fakeGh(nodes) });
  assert.deepEqual(history.map((row) => row.state), ['failure', 'failure', 'failure', 'failure', 'missing', 'success']);
  let reverts = 0;
  const issues = [];
  let opened = 0;
  for (const failedSha of [d1, d2, d3, d4]) {
    const plan = planAutorevert({ ...base, failedSha, masterSha: d4, newerConclusion: 'failure', gateHistory: history, openReverts: [] });
    if (plan.action === 'revert') reverts += 1;
    assert.equal(plan.action, 'skip', failedSha);
    assert.equal(plan.reason, 'culprit-unclear', failedSha);
    assert.equal(plan.flag.lastGreen, g);
    const outcome = planFlag(plan.flag, issues, runUrl);
    if (outcome.action === 'open') {
      opened += 1;
      issues.push({ number: 100 + opened, title: outcome.title });
    } else {
      assert.equal(outcome.number, 101);
    }
  }
  assert.equal(reverts, 0);
  assert.equal(opened, 1);
  assert.equal(issues[0].title, 'auto-revert: master red, culprit unclear (' + g.slice(0, 12) + '..' + d1.slice(0, 12) + ')');
  const plan = planAutorevert({ ...base, failedSha: d4, masterSha: d4, gateHistory: history, openReverts: [] });
  assert.deepEqual(plan.flag.suspects.map((row) => row.sha), [d3, d2, d1, c, d4]);
  assert.match(flagAnnotation(plan.flag), /^::error::auto-revert skipped, culprit unclear: last green push Merge Gate is 1{40}, suspect range 1{12}\.\.6{12} \(5 commits\)$/);
});

test('flag issue text names the last green sha and the suspects, and dedupes on the last green sha', () => {
  const flag = { lastGreen: sha('1'), sha: failed, suspects: [{ sha: parent, state: 'missing' }, { sha: failed, state: 'failed-here' }] };
  assert.equal(flagTitle(flag), 'auto-revert: master red, culprit unclear (111111111111..aaaaaaaaaaaa)');
  const body = flagBody(flag, runUrl);
  assert.match(body, new RegExp('Last green push Merge Gate: ' + sha('1')));
  assert.match(body, new RegExp('- ' + parent + ' push Merge Gate: missing'));
  assert.match(body, new RegExp('- ' + failed + ' failed in this run'));
  assert.match(body, /actions\/runs\/42/);
  const summary = flagSummary(flag, { action: 'exists', number: 7 });
  assert.match(summary, /issue #7 already open/);
  assert.match(flagSummary(flag, { action: 'open' }), /issue opened/);
  for (const text of [body, summary, flagAnnotation(flag), flagTitle(flag)]) assert.equal(text.includes('\u2014'), false);
  assert.equal(findFlagIssue([{ number: 5, title: 'other' }], flag), null);
  assert.equal(findFlagIssue([{ number: 9, title: flagTitle({ ...flag, sha: sha('9') }) }, { number: 6, title: flagTitle(flag) }], flag).number, 6);
  assert.equal(findFlagIssue([{ number: 9, title: flagTitle({ lastGreen: sha('2'), sha: failed }) }], flag), null);
  const open = planFlag(flag, [], runUrl);
  assert.deepEqual(open.args.slice(0, 3), ['issue', 'create', '--title']);
  assert.equal(planFlag(flag, [{ number: 4, title: flagTitle(flag) }], runUrl).action, 'exists');
  for (const args of [open.args]) assertSafeCommand('gh', args);
});

test('guard queries are GraphQL with a bounded window and the revert refs prefix', () => {
  const chain = gateChainArgs(repo, failed);
  assert.deepEqual(chain.slice(0, 3), ['api', 'graphql', '--raw-field']);
  assert.match(chain[3], /history\(first:\$n\)/);
  assert.equal(chain.includes('sha=' + failed), true);
  assert.equal(chain.includes('n=26'), true);
  assert.throws(() => gateChainArgs(repo, 'nothex'));
  const states = gateStatesArgs(repo, [failed, parent]);
  assert.match(states[3], /c0:object\(oid:"a{40}"\)/);
  assert.match(states[3], /c1:object\(oid:"c{40}"\)/);
  assert.match(states[3], /filterBy:\{checkName:"Merge Gate"\}/);
  assert.throws(() => gateStatesArgs(repo, []));
  assert.throws(() => gateStatesArgs(repo, Array(6).fill(failed)));
  assert.throws(() => gateStatesArgs(repo, ['x" ) { id }']));
  const refs = openRevertRefsArgs(repo);
  assert.match(refs[3], /refPrefix:"refs\/heads\/revert\/"/);
  assert.equal(refs.some((arg) => arg.startsWith('after=')), false);
  assert.equal(openRevertRefsArgs(repo, 'abc').includes('after=abc'), true);
  assert.match(openIssuesArgs(repo)[3], /issues\(states:OPEN/);
  for (const args of [chain, states, refs, openIssuesArgs(repo)]) {
    assert.equal(args.some((arg) => arg.startsWith('/') || arg.includes('repos/')), false);
    assertSafeCommand('gh', args);
  }
});

test('gate history reads the parent first and stops at the first green push gate', async () => {
  const mk = (n) => sha(String(n));
  const nodes = [
    node(mk(1), mk(2), [suite('push', 'FAILURE')]),
    node(mk(2), mk(3), [suite('push', 'SUCCESS')]),
    node(mk(3), mk(4), [suite('push', 'SUCCESS')]),
    node(mk(4), null, [suite('push', 'SUCCESS')]),
  ];
  const calls = [];
  const rows = await collectGateHistory({ repo, failedSha: mk(1), run: fakeGh(nodes, calls) });
  assert.deepEqual(rows.map((row) => row.sha), [mk(1), mk(2)]);
  assert.equal(calls.length, 2, 'one chain read and one state read');
  assert.equal(decideRevertGuard({ failedSha: mk(1), history: rows, openReverts: [] }).action, 'revert');
  assert.equal(await collectGateHistory({ repo, failedSha: sha('9'), run: fakeGh(nodes) }), null);
  assert.equal(await collectGateHistory({ repo, failedSha: mk(1), run: async () => '{"data":{"repository":{"object":null}}}' }), null);
  assert.deepEqual([...parseGateStates({ data: { repository: { c0: null, c1: { oid: mk(2), checkSuites: { nodes: [suite('push', 'SUCCESS')] } } } } })], [[mk(2), 'success']]);
  assert.deepEqual(parseGateChain({ data: { repository: { object: { history: { nodes: [{ oid: mk(1), parents: { nodes: [{ oid: mk(2) }] } }] } } } } }), [{ sha: mk(1), parent: mk(2) }]);
  assert.equal(parseGateChain({}), null);
});

test('gate history walks past a batch of five and stops at the window end without a green', async () => {
  const mk = (n) => sha(n.toString(16));
  const nodes = Array.from({ length: 9 }, (_, i) => node(mk(i + 1), i === 8 ? null : mk(i + 2), [suite('push', 'FAILURE')]));
  const calls = [];
  const rows = await collectGateHistory({ repo, failedSha: mk(1), run: fakeGh(nodes, calls) });
  assert.equal(rows.length, 9);
  assert.equal(calls.length, 3, 'chain read plus two batches (5 then 3)');
  const got = decideRevertGuard({ failedSha: mk(1), history: rows, openReverts: [] });
  assert.deepEqual([got.action, got.reason, got.flag], ['skip', 'parent-gate-red', undefined]);
});

test('open revert pull requests come from the revert refs pages and ignore other branches', () => {
  const page = (nodes) => ({ data: { repository: { refs: { nodes } } } });
  const pulls = openRevertPulls([
    page([
      { name: failed, associatedPullRequests: { nodes: [{ number: 12, headRefName: 'revert/' + failed }] } },
      { name: sha('e'), associatedPullRequests: { nodes: [] } },
    ]),
    page([{ name: 'x', associatedPullRequests: { nodes: [{ number: 13, headRefName: 'feature/x' }] } }]),
  ]);
  assert.deepEqual(pulls, [{ number: 12, headRefName: 'revert/' + failed }]);
  assert.deepEqual(openRevertPulls([null, {}]), []);
});

test('ci.yml dispatches revert branches through the same check names and keeps the token job narrow', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.equal(workflow.permissions.contents, 'read');
  assert.equal(workflow.permissions['id-token'], undefined);
  assert.equal(Object.hasOwn(workflow.on, 'pull_request'), true);
  assert.equal(Object.hasOwn(workflow.on, 'merge_group'), true);
  assert.equal(Object.hasOwn(workflow.on, 'workflow_dispatch'), true);
  assert.equal(workflow.on.workflow_run, undefined);
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.equal(workflow.on.workflow_dispatch.inputs.autorevert_selftest.type, 'boolean');
  assert.equal(workflow.on.workflow_dispatch.inputs.autorevert_selftest.default, false);
  const fast = "github.event_name == 'pull_request' || github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/master') || (github.event_name == 'workflow_dispatch' && (startsWith(github.ref, 'refs/heads/revert/') || startsWith(github.ref, 'refs/heads/gh-readonly-queue/master/pr-')))";
  assert.equal(workflow.jobs['fast-gate'].if, fast);
  assert.equal(workflow.jobs['clean-tree'].if, fast);
  assert.equal(workflow.jobs.quick.if, fast);
  assert.equal(workflow.jobs['fast-gate'].name, 'Fast gate (typecheck + affected tests)');
  assert.equal(workflow.jobs['merge-gate'].name, 'Merge Gate');
  const gate = workflow.jobs['merge-gate'].steps[0].run;
  assert.match(gate, /revertDispatch/);
  assert.match(gate, /refs\/heads\/revert\//);
  const job = workflow.jobs.autorevert;
  assert.equal(job.name, 'Auto-revert red master');
  assert.deepEqual(job.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write', issues: 'write' });
  assert.equal(job.environment, undefined);
  assert.equal(job['timeout-minutes'], 60);
  assert.equal(workflow.jobs['autorevert-selftest']['timeout-minutes'], 60);
  assert.deepEqual(job.needs, ['merge-gate']);
  assert.match(job.if, /needs\.merge-gate\.result == 'failure'/);
  assert.match(job.if, /github\.event_name == 'push'/);
  assert.match(job.if, /github\.ref == 'refs\/heads\/master'/);
  assert.equal(job.concurrency.group, 'autorevert-${{ github.sha }}');
  assert.equal(job.concurrency['cancel-in-progress'], false);
  const revertStep = job.steps.find((step) => step.name === 'Revert the failed master commit');
  assert.equal(revertStep.env.GH_TOKEN, '${{ github.token }}');
  const selftestStep = workflow.jobs['autorevert-selftest'].steps.find((step) => step.name === 'Open the empty-commit self-test pull request');
  assert.equal(selftestStep.env.GH_TOKEN, '${{ github.token }}');
  assert.equal(job.steps.some((step) => String(step.uses ?? '').includes('create-github-app-token')), false);
  const checkout = job.steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout@'));
  assert.match(checkout.uses, /@[0-9a-f]{40}$/);
  assert.equal(checkout.with['persist-credentials'], false);
  const selftest = workflow.jobs['autorevert-selftest'];
  assert.match(selftest.if, /inputs\.autorevert_selftest == true/);
  assert.match(selftest.if, /refs\/heads\/master/);
  assert.equal(workflow.jobs.ci.if.includes("!startsWith(github.ref, 'refs/heads/revert/')"), true);
  const text = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.equal(text.includes('pull_request_target'), false);
  assert.equal(/^on:[\s\S]*?\njobs:/m.test(text) && /workflow_run:/.test(text.slice(0, text.indexOf('\njobs:'))), false);
});
