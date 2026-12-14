import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';
import {
  applyFix,
  assertRunToken,
  assertSafeCommand,
  autoMergeArgs,
  executePlan,
  isAutoRevertCommit,
  newerConclusionFromRuns,
  planAutorevert,
  planFixFollowUp,
  revertGitArgs,
  revertPullBody,
  revertPullTitle,
  ROTATION_NOTICE,
  secretScanFailed,
  selectRevert,
  workflowDispatchArgs,
} from '../scripts/ci/autorevert.mjs';

const sha = (char) => char.repeat(40);
const failed = sha('a');
const master = sha('b');
const repo = 'ashlrai/phantom';
const runUrl = 'https://github.com/ashlrai/phantom/actions/runs/42';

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

test('a red master plans revert, dispatch, and squash auto-merge with no bypass', () => {
  const plan = planAutorevert(base);
  assert.equal(plan.action, 'revert');
  assert.equal(plan.branch, `revert/${failed}`);
  const commands = commandsOf(plan);
  assert.deepEqual(commands.map(([tool, args]) => `${tool} ${args[0]}`), [
    'git checkout', 'git revert', 'git commit', 'git push',
    'gh pr', 'gh workflow', 'gh pr',
  ]);
  assert.deepEqual(commands[1][1], ['revert', '--no-edit', failed]);
  assert.equal(commands[3][1].at(-1), `HEAD:revert/${failed}`);
  assert.deepEqual(commands[5][1], workflowDispatchArgs(`revert/${failed}`, repo));
  assert.deepEqual(commands[6][1], autoMergeArgs(7, repo));
  assert.match(commands[4][1].join('\n'), /revert: fix: landing gear \(auto\)/);
  assert.match(commands[4][1].join('\n'), new RegExp(`Autorevert-Of: ${failed}`));
  assert.match(commands[4][1].join('\n'), /actions\/runs\/42/);
  for (const [tool, args] of commands) assertSafeCommand(tool, args);
  const flat = commands.flat(2).join(' ');
  assert.equal(flat.includes('--admin'), false);
  assert.equal(flat.includes('--force'), false);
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
  assert.deepEqual(plan.afterPull(15).map((args) => args.slice(0, 3)), [
    ['workflow', 'run', 'ci.yml'],
    ['pr', 'merge', '15'],
  ]);
  assert.equal(plan.afterPull(15)[1].includes('--squash'), true);
  assert.equal(plan.afterPull(15)[1].includes('--auto'), true);
});

test('selftest plans an empty commit on revert/selftest-<run_id> and dispatches with the input off', () => {
  const plan = planAutorevert({ mode: 'selftest', repo, runUrl, runId: '99', masterSha: master });
  assert.equal(plan.branch, 'revert/selftest-99');
  assert.deepEqual(plan.prepare[1][1].slice(0, 2), ['commit', '--allow-empty']);
  const dispatch = plan.afterPull(3)[0];
  assert.equal(dispatch.includes('--ref'), true);
  assert.equal(dispatch.at(dispatch.indexOf('--ref') + 1), 'revert/selftest-99');
  assert.equal(dispatch.includes('autorevert_selftest=false'), true);
  assert.equal(dispatch.includes('refs/heads/master'), false);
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

test('executePlan runs push, create, dispatch, then auto-merge', async () => {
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
    ['gh', 'pr'], ['gh', 'workflow'], ['gh', 'pr'],
  ]);
  await assert.rejects(() => executePlan(plan, async () => 'no url here'));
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
  const fast = "github.event_name == 'pull_request' || github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/master') || (github.event_name == 'workflow_dispatch' && startsWith(github.ref, 'refs/heads/revert/'))";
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
  assert.deepEqual(job.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write' });
  assert.equal(job.environment, undefined);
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
