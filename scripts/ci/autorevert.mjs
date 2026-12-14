#!/usr/bin/env node
/* global setTimeout */
// Open a revert pull request when CI fails on a push to master.
//
// The job uses the built-in GITHUB_TOKEN only. A pull request opened by that
// token gets its pull_request workflow runs created as action_required, so
// after the pull request is open this script settles it:
//   1. enable auto-merge (gh pr merge --auto --squash), the first attempt;
//   2. approve every pending run on the revert head sha (Actions approve API);
//   3. poll until the required checks are green and, if auto-merge has not
//      put the pull request in the merge queue, call enqueuePullRequest.
// The enqueue response is logged so a run shows whether GITHUB_TOKEN can do it.
//
// Loop guard: a commit that is already an auto-revert is skipped. A master
// tip that has moved on, with a completed green push run, is skipped too.
// Culprit guard: only a commit whose first parent has a completed green push
// Merge Gate run is reverted, and only one revert/ pull request is open at a time.
// A gap in the push runs flags the range in an issue instead of guessing.

import { execFile } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REVERT_BRANCH = /^revert\/[0-9a-f]{40}$/;
const SELFTEST_BRANCH = /^revert\/selftest-[0-9]+$/;
const AUTO_SUBJECT = /^revert:\s+.+\(auto\)\s*$/i;
const TRAILER = /^Autorevert-Of:\s*[0-9a-f]{40}\s*$/im;

export function assertRepo(repo) {
  if (!REPO.test(repo ?? '')) throw new Error('repository must be owner/name');
  return repo;
}

export function assertSha(sha, label = 'sha') {
  if (!SHA.test(sha ?? '')) throw new Error(`${label} must be a 40-character hex sha`);
  return sha;
}

export function assertPushBranch(branch) {
  if (branch === 'master' || branch === 'main' || branch === 'refs/heads/master' || branch === 'refs/heads/main') {
    throw new Error('refusing to push the default branch');
  }
  if (!REVERT_BRANCH.test(branch) && !SELFTEST_BRANCH.test(branch)) {
    throw new Error('refusing to push outside revert branches');
  }
  return branch;
}

export function assertSafeCommand(tool, args) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('refusing a non-array command');
  if (args.includes('--admin') || args.includes('--force') || args.includes('--force-with-lease')) {
    throw new Error('refusing a bypass flag');
  }
  if (tool === 'git' && args[0] === 'push') {
    const refspec = args.at(-1) ?? '';
    if (/:(refs\/heads\/)?(master|main)$/.test(refspec) || refspec === 'master' || refspec === 'main') {
      throw new Error('refusing to push the default branch');
    }
  }
}

/** True when this commit is one of our auto-reverts, so a red revert cannot revert itself. */
export function isAutoRevertCommit({ message = '', pullHeadRefs = [], pullTitles = [] } = {}) {
  const text = String(message).replace(/\r\n/g, '\n');
  const subject = text.split('\n', 1)[0] ?? '';
  if (AUTO_SUBJECT.test(subject)) return true;
  if (TRAILER.test(text)) return true;
  for (let i = 0; i < pullHeadRefs.length; i += 1) {
    const ref = pullHeadRefs[i] ?? '';
    const title = pullTitles[i] ?? '';
    if (REVERT_BRANCH.test(ref) && AUTO_SUBJECT.test(title)) return true;
  }
  return false;
}

/**
 * Choose the failed push sha, or skip.
 * newerConclusion is the latest push run on the current master sha:
 * success skips; every other conclusion, including null, does not.
 */
export function selectRevert({ failedSha, masterSha, newerConclusion = null, autoRevert = false }) {
  assertSha(failedSha, 'failed sha');
  assertSha(masterSha, 'master sha');
  if (autoRevert) return { action: 'skip', reason: 'auto-revert-loop' };
  if (failedSha !== masterSha && newerConclusion === 'success') {
    return { action: 'skip', reason: 'superseded-by-green-master' };
  }
  return {
    action: 'revert',
    sha: failedSha,
    reason: failedSha === masterSha ? 'failed-sha-is-master' : 'newer-master-not-green',
  };
}

/** Squash commits have one parent. Merge commits revert with -m 1. */
export function revertGitArgs(sha, parentCount) {
  assertSha(sha);
  if (!Number.isInteger(parentCount) || parentCount < 1) throw new Error('commit has no parent');
  if (parentCount > 1) return ['revert', '--no-edit', '-m', '1', sha];
  return ['revert', '--no-edit', sha];
}

export function revertPullTitle(originalTitle) {
  const title = String(originalTitle ?? '').trim().replace(/\s+/g, ' ');
  if (!title) throw new Error('missing original title');
  const stripped = title.replace(/^(?:revert:\s*)+/i, '').replace(/\s*\(auto\)\s*$/i, '').trim();
  const next = `revert: ${stripped || title} (auto)`;
  return next.length <= 240 ? next : `${next.slice(0, 233).trimEnd()} (auto)`;
}

export const ROTATION_NOTICE = 'rotation required: a revert does not un-leak a key';

const SECRET_SCAN_JOBS = new Set(['Secret-shape scan', 'Secret scan (diff)']);

/** True when this run's secret-shape or secret-scan job failed. */
export function secretScanFailed(payload) {
  const rows = Array.isArray(payload) ? payload : payload?.jobs;
  if (!Array.isArray(rows)) return false;
  return rows.some((job) => SECRET_SCAN_JOBS.has(job?.name) && job?.conclusion === 'failure');
}

/** Accept the Actions job token from either env name gh reads. */
export function assertRunToken(env = process.env) {
  const token = env?.GH_TOKEN || env?.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is required');
  return token;
}

export function revertPullBody({ sha, runUrl, originalUrl, secretLeak = false }) {
  assertSha(sha);
  const lines = [
    `Auto-revert of ${sha} after CI failed on master.`,
    '',
    `Failed run: ${runUrl}`,
    `Original pull request: ${originalUrl ?? 'none linked on this commit'}`,
    '',
    `Autorevert-Of: ${sha}`,
    '',
    'This pull request uses the merge queue and the required checks.',
  ];
  if (secretLeak) lines.push('', ROTATION_NOTICE);
  return lines.join('\n');
}

export function revertCommitMessage(sha, subject) {
  assertSha(sha);
  return `${subject}\n\nAutorevert-Of: ${sha}\n`;
}

export function selftestBranch(runId) {
  if (!/^[0-9]+$/.test(String(runId ?? ''))) throw new Error('run id must be digits');
  return assertPushBranch(`revert/selftest-${runId}`);
}

export function autoMergeArgs(number, repo) {
  if (!Number.isInteger(number) || number < 1) throw new Error('pull request number missing');
  assertRepo(repo);
  return ['pr', 'merge', String(number), '--repo', repo, '--auto', '--squash'];
}

export function parsePullNumber(text) {
  const match = String(text).match(/\/pull\/(\d+)\b/);
  if (!match) throw new Error('pull request url missing');
  return Number(match[1]);
}

/** Seconds to wait before each settle poll: about 36 minutes in total. */
export const SETTLE_DELAYS = [0, ...Array(5).fill(10), ...Array(6).fill(15), ...Array(8).fill(30), ...Array(30).fill(60)];

const PULL_QUERY = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id state merged headRefOid mergeStateStatus isInMergeQueue isCrossRepository headRefName author{login} mergeQueueEntry{state position}}}}';
const ENQUEUE_MUTATION = 'mutation($id:ID!){enqueuePullRequest(input:{pullRequestId:$id}){mergeQueueEntry{id state position}}}';

export function pullStateArgs(number, repo) {
  if (!Number.isInteger(number) || number < 1) throw new Error('pull request number missing');
  const [owner, name] = assertRepo(repo).split('/');
  return ['api', 'graphql', '--raw-field', 'query=' + PULL_QUERY, '--raw-field', 'owner=' + owner, '--raw-field', 'name=' + name, '--field', 'number=' + number];
}

export function enqueueArgs(pullId) {
  if (!/^[A-Za-z0-9_=-]+$/.test(pullId ?? '')) throw new Error('pull request node id missing');
  return ['api', 'graphql', '--raw-field', 'query=' + ENQUEUE_MUTATION, '--raw-field', 'id=' + pullId];
}

export function headRunsArgs(repo, headSha) {
  assertRepo(repo);
  assertSha(headSha, 'head sha');
  return ['api', 'repos/' + repo + '/actions/runs?head_sha=' + headSha + '&per_page=100'];
}

export function approveRunArgs(repo, runId) {
  assertRepo(repo);
  if (!Number.isInteger(runId) || runId < 1) throw new Error('run id must be a positive integer');
  return ['api', '-X', 'POST', 'repos/' + repo + '/actions/runs/' + runId + '/approve'];
}

/**
 * Run ids on headSha that wait for approval: action_required, or status waiting.
 * Only same-repo pull_request runs on a revert/ branch started by github-actions[bot].
 */
export function runsNeedingApproval(payload, headSha, repo) {
  const rows = Array.isArray(payload) ? payload : payload?.workflow_runs;
  if (!Array.isArray(rows) || typeof repo !== 'string' || !repo.includes('/')) return [];
  return rows
    .filter((run) => run?.head_sha === headSha && Number.isInteger(run?.id) &&
      (run.status === 'waiting' || run.conclusion === 'action_required') &&
      isOwnRevertRun(run, repo))
    .map((run) => run.id);
}

function isOwnRevertRun(run, repo) {
  return run.event === 'pull_request' &&
    run.head_repository?.full_name === repo &&
    run.repository?.full_name === repo &&
    run.actor?.login === 'github-actions[bot]' &&
    /^revert\//.test(run.head_branch ?? '');
}

const BOT_AUTHORS = new Set(['github-actions', 'app/github-actions', 'github-actions[bot]']);

/** Why a pull request is not the bot's own same-repo revert pull request, or null. */
export function revertPullMismatch(pull) {
  if (pull.isCrossRepository !== false) return 'cross-repository';
  if (!/^revert\//.test(pull.headRefName ?? '')) return 'not-revert-branch';
  if (!BOT_AUTHORS.has(pull.author?.login)) return 'not-bot-author';
  return null;
}

/**
 * One settle step from the GraphQL pull request: done (merged or queued),
 * stop (closed or conflicting), enqueue (nothing left to wait for), or wait.
 * UNSTABLE is a pull request whose only red checks are not required.
 */
export function settleDecision(pull) {
  if (!pull) return { action: 'wait', reason: 'pull request not readable' };
  const mismatch = revertPullMismatch(pull);
  if (mismatch) return { action: 'stop', reason: mismatch };
  if (pull.merged === true || pull.state === 'MERGED') return { action: 'done', reason: 'merged' };
  if (pull.state === 'CLOSED') return { action: 'stop', reason: 'closed' };
  if (pull.isInMergeQueue === true) return { action: 'done', reason: 'in-merge-queue' };
  if (pull.mergeStateStatus === 'DIRTY') return { action: 'stop', reason: 'conflicts' };
  if (['CLEAN', 'UNSTABLE', 'HAS_HOOKS'].includes(pull.mergeStateStatus)) return { action: 'enqueue', reason: 'checks-green' };
  return { action: 'wait', reason: String(pull.mergeStateStatus ?? 'unknown').toLowerCase() };
}

const QUEUE_BASE = 'master';
const QUEUE_REFS_QUERY = 'query($owner:String!,$name:String!,$prefix:String!){repository(owner:$owner,name:$name){refs(refPrefix:$prefix,first:100){nodes{name target{oid}}}}}';

export function queueRefsArgs(repo, number, base = QUEUE_BASE) {
  if (!Number.isInteger(number) || number < 1) throw new Error('pull request number missing');
  const [owner, name] = assertRepo(repo).split('/');
  // GraphQL requires refPrefix to end with '/'; names come back with it stripped.
  const prefix = 'refs/heads/gh-readonly-queue/' + base + '/';
  return ['api', 'graphql', '--raw-field', 'query=' + QUEUE_REFS_QUERY, '--raw-field', 'owner=' + owner, '--raw-field', 'name=' + name, '--raw-field', 'prefix=' + prefix];
}

/**
 * The full ref of a refs() node. GraphQL strips the refPrefix from name, so with
 * the query prefix refs/heads/gh-readonly-queue/<base>/ a name is pr-<n>-<sha>.
 * Wider prefixes give <base>/pr-<n>-<sha> or gh-readonly-queue/..., and REST gives
 * a full refs/heads/ name. All are normalized, then matched strictly.
 */
function fullQueueRef(name, base) {
  if (name.startsWith('refs/heads/')) return name;
  if (name.startsWith('gh-readonly-queue/')) return 'refs/heads/' + name;
  if (name.startsWith(base + '/')) return 'refs/heads/gh-readonly-queue/' + name;
  if (name.startsWith('pr-')) return 'refs/heads/gh-readonly-queue/' + base + '/' + name;
  return 'refs/heads/' + name;
}

/** The merge queue ref gh-readonly-queue/<base>/pr-<number>-<sha> of this pull request, or null. */
export function queueRefFor(payload, number, base = QUEUE_BASE) {
  const nodes = payload?.data?.repository?.refs?.nodes;
  if (!Array.isArray(nodes) || !Number.isInteger(number) || number < 1) return null;
  const pattern = new RegExp('^refs/heads/gh-readonly-queue/' + base + '/pr-' + number + '-[0-9a-f]{40}$');
  for (const node of nodes) {
    const full = fullQueueRef(String(node?.name ?? ''), base);
    const sha = node?.target?.oid;
    if (pattern.test(full) && /^[0-9a-f]{40}$/.test(sha ?? '')) return { ref: full.slice(11), sha };
  }
  return null;
}
/**
 * True when checks are running or done on the queue sha: any merge_group ci.yml
 * run, or a dispatched ci.yml run that is queued, in progress or completed with
 * success. A failed, cancelled, skipped or timed out dispatch does not count, so
 * it is retried.
 */
export function queueChecksStarted(payload, sha) {
  const rows = Array.isArray(payload) ? payload : payload?.workflow_runs;
  if (!Array.isArray(rows)) return false;
  return rows.some((run) => {
    if (run?.head_sha !== sha || String(run?.path ?? '').split('@')[0] !== '.github/workflows/ci.yml') return false;
    if (run.event === 'merge_group') return true;
    if (run.event !== 'workflow_dispatch') return false;
    return run.status !== 'completed' || run.conclusion === 'success';
  });
}

const MAX_QUEUE_DISPATCHES = 3;

export function dispatchQueueArgs(repo, ref, base = QUEUE_BASE) {
  assertRepo(repo);
  if (!new RegExp('^refs/heads/gh-readonly-queue/' + base + '/pr-[1-9][0-9]*-[0-9a-f]{40}$').test('refs/heads/' + (ref ?? ''))) {
    throw new Error('refusing to dispatch outside a merge queue ref');
  }
  return ['workflow', 'run', 'ci.yml', '--repo', repo, '--ref', ref];
}

// Re-enqueues after a queue entry dropped out without merging (for example
// checks_timed_out). Before the first entry is seen, a few attempts cover a
// refused or lagging enqueue.
const MAX_ENQUEUE_TRIES = 2;
const MAX_INITIAL_ENQUEUE_TRIES = 3;
const MAX_REF_READ_FAILURES = 6;
// Seconds between polls once queued: fast until checks run on the queue sha, then
// slow. The queue watch ends after watch seconds or passes polls.
export const QUEUE_POLL = { fast: 5, slow: 20, watch: 1500, passes: 400 };

const GIVE_UP_TEXT = {
  'timeout': 'the pull request never reached the merge queue',
  'enqueue-cap': 'it dropped out of the merge queue and was re-enqueued the maximum number of times (' + MAX_ENQUEUE_TRIES + ') without merging',
  'queue-checks-not-started': 'no ci.yml run started on its merge queue commit, even after dispatching it ' + MAX_QUEUE_DISPATCHES + ' times or failing to read the queue ref',
  'queue-watch-timeout': 'it stayed in the merge queue past the watch limit without merging',
};

/**
 * Approve pending runs, wait for green, and make sure the pull request is in
 * the merge queue. run(tool, args) returns stdout and throws on failure. Once
 * queued, poll fast, dispatch ci.yml on the queue ref when no checks started
 * (GITHUB_TOKEN enqueues start no merge_group run), and give up, closing the
 * pull request, on a timeout, the re-enqueue cap or exhausted dispatches.
 */
export async function settlePull({ repo, number, run, sleep = defaultSleep, log = console.log, delays = SETTLE_DELAYS, queuePoll = QUEUE_POLL }) {
  assertRepo(repo);
  let enqueues = 0;
  let initialEnqueues = 0;
  let everQueued = false;
  let last = 'no poll';
  let queued = false;
  let checksRunning = false;
  let lastPull = null;
  let refFailures = 0;
  let dispatches = 0;
  // Per queue sha: how many dispatches, and on which pass the last one went out.
  const kicked = new Map();
  const reported = new Set();
  let pass = 0;
  const read = async (args) => JSON.parse(await run('gh', args));
  // 'started', 'wait' or 'exhausted'
  const kickQueueChecks = async () => {
    pass += 1;
    let entry = null;
    try {
      entry = queueRefFor(await read(queueRefsArgs(repo, number)), number);
      refFailures = 0;
    } catch (error) {
      refFailures += 1;
      log('queue ref read failed (' + refFailures + ' in a row): ' + error.message);
      if (refFailures >= MAX_REF_READ_FAILURES) {
        log('queue ref read failed ' + refFailures + ' times in a row, giving up');
        return 'exhausted';
      }
      return 'wait';
    }
    if (!entry) return 'wait';
    try {
      if (queueChecksStarted(await read(headRunsArgs(repo, entry.sha)), entry.sha)) {
        if (!reported.has(entry.sha)) log('queue checks running on ' + entry.sha);
        reported.add(entry.sha);
        return 'started';
      }
    } catch (error) {
      log('queue run list failed: ' + error.message);
      return 'wait';
    }
    // No counting run: none yet, or only failed or cancelled dispatches. Wait
    // three passes after a dispatch so the run list can catch up, then retry, at
    // most MAX_QUEUE_DISPATCHES times per queue sha, then give up.
    const seen = kicked.get(entry.sha) ?? { count: 0, pass: 0 };
    if (seen.count > 0 && pass - seen.pass < 3) return 'wait';
    if (seen.count >= MAX_QUEUE_DISPATCHES) {
      log('ci.yml dispatch on ' + entry.ref + ' did not start checks after ' + seen.count + ' attempts');
      return 'exhausted';
    }
    const args = dispatchQueueArgs(repo, entry.ref);
    assertSafeCommand('gh', args);
    kicked.set(entry.sha, { count: seen.count + 1, pass });
    try {
      await run('gh', args);
      dispatches += 1;
      log('dispatched ci.yml on ' + entry.ref + ' at ' + entry.sha + ' (attempt ' + (seen.count + 1) + ')');
    } catch (error) {
      log('dispatch ci.yml on ' + entry.ref + ' failed: ' + error.message);
    }
    return 'wait';
  };
  const giveUp = async (reason) => {
    log('giving up on pull ' + number + ': ' + reason);
    await closeOwnPull(reason);
    return { result: reason, enqueues: initialEnqueues + enqueues, dispatches, failed: true };
  };
  // Close the bot's own revert pull request with the reason, so it never sits in or loops through the queue.
  const closeOwnPull = async (reason) => {
    if (!lastPull) return log('not closing pull ' + number + ': it was never readable');
    const mismatch = revertPullMismatch(lastPull);
    if (mismatch) return log('not closing pull ' + number + ': ' + mismatch);
    if (lastPull.state === 'CLOSED' || lastPull.state === 'MERGED') return;
    const why = GIVE_UP_TEXT[reason] ?? reason;
    const comment =
      'Auto-revert gave up and is closing this pull request: ' + why + '. ' +
      'It stops here instead of looping. The failing commit on master still needs a fix-forward or a manual revert.';
    const args = ['pr', 'close', String(number), '--repo', repo, '--comment', comment];
    assertSafeCommand('gh', args);
    try {
      await run('gh', args);
      log('closed pull ' + number + ': ' + why);
    } catch (error) {
      log('close pull ' + number + ' failed: ' + error.message);
    }
  };
  let index = 0;
  let queuePasses = 0;
  let queuedSeconds = 0;
  for (;;) {
    let delay;
    if (queued) {
      if (queuePasses >= queuePoll.passes || (queuePoll.watch > 0 && queuedSeconds >= queuePoll.watch)) return giveUp('queue-watch-timeout');
      delay = checksRunning ? queuePoll.slow : queuePoll.fast;
      queuePasses += 1;
      queuedSeconds += delay;
    } else {
      if (index >= delays.length) break;
      delay = delays[index];
      index += 1;
    }
    if (delay > 0) await sleep(delay * 1000);
    let pull = null;
    try {
      pull = (await read(pullStateArgs(number, repo)))?.data?.repository?.pullRequest ?? null;
    } catch (error) {
      log('pull request read failed: ' + error.message);
    }
    if (pull) lastPull = pull;
    if (queued && !pull) continue;
    const decision = settleDecision(pull);
    last = decision.reason;
    if (decision.action === 'done' && decision.reason === 'merged') {
      log('settled: pull ' + number + ' merged');
      return { result: 'merged', enqueues: initialEnqueues + enqueues, dispatches };
    }
    if (decision.action === 'done') {
      // In the merge queue. A GITHUB_TOKEN enqueue does not start merge_group
      // runs, so dispatch ci.yml on the queue ref when no checks started there.
      queued = true;
      everQueued = true;
      last = 'in-merge-queue';
      const outcome = await kickQueueChecks();
      checksRunning = outcome === 'started';
      if (outcome === 'exhausted') return giveUp('queue-checks-not-started');
      continue;
    }
    if (queued) {
      log('pull ' + number + ' left the merge queue without merging');
      queued = false;
      checksRunning = false;
    }
    if (decision.action === 'stop') {
      log('stopped: pull ' + number + ' ' + decision.reason);
      return { result: decision.reason, enqueues: initialEnqueues + enqueues, failed: true };
    }
    if (/^[0-9a-f]{40}$/.test(pull?.headRefOid ?? '')) {
      let pending = [];
      try {
        pending = runsNeedingApproval(await read(headRunsArgs(repo, pull.headRefOid)), pull.headRefOid, repo);
      } catch (error) {
        log('run list failed: ' + error.message);
      }
      for (const id of pending) {
        const args = approveRunArgs(repo, id);
        assertSafeCommand('gh', args);
        try {
          await run('gh', args);
          log('approved run ' + id);
        } catch (error) {
          log('approve run ' + id + ' failed: ' + error.message);
        }
      }
    }
    if (decision.action === 'enqueue') {
      if (everQueued ? enqueues >= MAX_ENQUEUE_TRIES : initialEnqueues >= MAX_INITIAL_ENQUEUE_TRIES) {
        log('enqueue cap reached: ' + enqueues + ' re-enqueues after the queue entry dropped');
        return giveUp(everQueued ? 'enqueue-cap' : 'timeout');
      }
      if (everQueued) enqueues += 1;
      else initialEnqueues += 1;
      const args = enqueueArgs(pull.id);
      assertSafeCommand('gh', args);
      const note = everQueued ? ' (re-enqueue ' + enqueues + ' of ' + MAX_ENQUEUE_TRIES + ')' : '';
      try {
        log('enqueuePullRequest response: ' + String(await run('gh', args)).trim().slice(0, 1000) + note);
      } catch (error) {
        log('enqueuePullRequest failed: ' + error.message + note);
      }
    }
  }
  log('timeout: pull ' + number + ' not queued, last state ' + last);
  return giveUp('timeout');
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Revert guard -----------------------------------------------------------
// A revert is only safe when the failing commit itself turned master from green
// to red. That is proven from the first parent's own push run: its Merge Gate job
// (workflow CI, event push, not the merge_group run that shares the sha) must be
// a completed success. Anything else, red, missing, cancelled or pending, skips.
// When a commit between the last green push run and the failing one has no
// completed push run, the culprit is unclear: skip and flag instead of guessing.

export const GATE_JOB = 'Merge Gate';
export const GATE_WORKFLOW = 'CI';
export const GUARD_WINDOW = 25;
export const FLAG_TITLE = 'auto-revert: master red, culprit unclear';

const CHAIN_QUERY = 'query($owner:String!,$name:String!,$sha:GitObjectID!,$n:Int!){repository(owner:$owner,name:$name){object(oid:$sha){... on Commit{history(first:$n){nodes{oid parents(first:2){nodes{oid}}}}}}}}';
const GATE_FIELDS = 'oid checkSuites(first:50){nodes{workflowRun{event workflow{name resourcePath}} checkRuns(first:3,filterBy:{checkName:"' + GATE_JOB + '"}){nodes{name status conclusion}}}}';
// Gate states are read a few commits at a time: the parent alone settles the usual case.
const GATE_BATCH = 5;
const REVERT_REFS_QUERY = 'query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){refs(refPrefix:"refs/heads/revert/",first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{name associatedPullRequests(first:5,states:OPEN){nodes{number headRefName}}}}}}';
const OPEN_ISSUES_QUERY = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issues(states:OPEN,first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title}}}}';

export function gateChainArgs(repo, sha) {
  assertSha(sha, 'failed sha');
  const [owner, name] = assertRepo(repo).split('/');
  return ['api', 'graphql', '--raw-field', 'query=' + CHAIN_QUERY, '--raw-field', 'owner=' + owner, '--raw-field', 'name=' + name, '--raw-field', 'sha=' + sha, '--field', 'n=' + (GUARD_WINDOW + 1)];
}

export function gateStatesArgs(repo, shas) {
  const [owner, name] = assertRepo(repo).split('/');
  if (!Array.isArray(shas) || shas.length < 1 || shas.length > GATE_BATCH) throw new Error('gate state batch must hold 1 to ' + GATE_BATCH + ' shas');
  const fields = shas.map((sha, i) => 'c' + i + ':object(oid:"' + assertSha(sha, 'commit sha') + '"){... on Commit{' + GATE_FIELDS + '}}').join(' ');
  return ['api', 'graphql', '--raw-field', 'query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){' + fields + '}}', '--raw-field', 'owner=' + owner, '--raw-field', 'name=' + name];
}

export function openRevertRefsArgs(repo, after = null) {
  const [owner, name] = assertRepo(repo).split('/');
  const args = ['api', 'graphql', '--raw-field', 'query=' + REVERT_REFS_QUERY, '--raw-field', 'owner=' + owner, '--raw-field', 'name=' + name];
  if (after) args.push('--raw-field', 'after=' + after);
  return args;
}

export function openIssuesArgs(repo) {
  const [owner, name] = assertRepo(repo).split('/');
  return ['api', 'graphql', '--raw-field', 'query=' + OPEN_ISSUES_QUERY, '--raw-field', 'owner=' + owner, '--raw-field', 'name=' + name];
}

/**
 * State of one commit's own push run of the Merge Gate job: success, failure,
 * pending, cancelled (skipped and neutral too) or missing (no push run at all).
 * checkSuites carry the event, so the merge_group and dispatch runs on the same
 * sha never count.
 */
export function pushGateState(commit) {
  const runs = [];
  for (const suite of commit?.checkSuites?.nodes ?? []) {
    const run = suite?.workflowRun;
    if (run?.event !== 'push' || run?.workflow?.name !== GATE_WORKFLOW) continue;
    if (!String(run?.workflow?.resourcePath ?? '').endsWith('/ci.yml')) continue;
    for (const check of suite?.checkRuns?.nodes ?? []) if (check?.name === GATE_JOB) runs.push(check);
  }
  if (runs.length === 0) return 'missing';
  const done = runs.filter((check) => check.status === 'COMPLETED');
  if (done.some((check) => check.conclusion === 'SUCCESS')) return 'success';
  if (done.length < runs.length) return 'pending';
  if (done.some((check) => ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'].includes(check.conclusion))) return 'failure';
  return 'cancelled';
}

/** First-parent chain, newest first: [{ sha, parent }], or null when unreadable. */
export function parseGateChain(payload) {
  const nodes = payload?.data?.repository?.object?.history?.nodes;
  if (!Array.isArray(nodes)) return null;
  return nodes
    .filter((node) => SHA.test(node?.oid ?? ''))
    .map((node) => ({ sha: node.oid, parent: node.parents?.nodes?.[0]?.oid ?? null }));
}

/** Map of sha to push gate state from a gateStatesArgs payload. */
export function parseGateStates(payload) {
  const repository = payload?.data?.repository;
  const states = new Map();
  for (const commit of repository && typeof repository === 'object' ? Object.values(repository) : []) {
    if (SHA.test(commit?.oid ?? '')) states.set(commit.oid, pushGateState(commit));
  }
  return states;
}

/**
 * Rows for assessParentGate, newest first: the failing commit, then its first
 * parents until the first green push gate or the end of the window. The failing
 * commit's own state is not read. Null when any read is unusable.
 */
export async function collectGateHistory({ repo, failedSha, run }) {
  const chain = parseGateChain(JSON.parse(await run('gh', gateChainArgs(repo, failedSha))));
  const byParent = new Map((chain ?? []).map((commit) => [commit.sha, commit.parent]));
  if (!byParent.has(failedSha)) return null;
  const rows = [{ sha: failedSha, parent: byParent.get(failedSha), state: 'failure' }];
  let next = byParent.get(failedSha);
  while (next && byParent.has(next)) {
    const shas = [];
    for (let sha = next; sha && byParent.has(sha) && shas.length < GATE_BATCH; sha = byParent.get(sha)) shas.push(sha);
    const states = parseGateStates(JSON.parse(await run('gh', gateStatesArgs(repo, shas))));
    for (const sha of shas) {
      const state = states.get(sha);
      if (!state) return null;
      rows.push({ sha, parent: byParent.get(sha), state });
      if (state === 'success') return rows;
    }
    next = byParent.get(shas.at(-1));
  }
  return rows;
}

/**
 * Walk the first-parent chain from the failing commit back to the last commit
 * whose push Merge Gate completed green. The failing commit may be reverted only
 * when that commit is its immediate parent. A missing or cancelled push run
 * between them makes the culprit unclear: skip with a flag.
 */
export function assessParentGate({ failedSha, history }) {
  assertSha(failedSha, 'failed sha');
  if (!Array.isArray(history)) return { ok: false, reason: 'gate-history-unreadable' };
  const bySha = new Map(history.map((commit) => [commit.sha, commit]));
  const failed = bySha.get(failedSha);
  if (!failed) return { ok: false, reason: 'gate-history-unreadable' };
  if (!failed.parent) return { ok: false, reason: 'no-parent-commit' };
  const chain = [];
  let lastGreen = null;
  for (let sha = failed.parent; sha; ) {
    const commit = bySha.get(sha);
    if (!commit) break;
    chain.push(commit);
    if (commit.state === 'success') {
      lastGreen = commit.sha;
      break;
    }
    sha = commit.parent;
  }
  const parent = chain[0];
  if (!parent) return { ok: false, reason: 'gate-history-unreadable' };
  if (parent.state === 'success') return { ok: true, lastGreen: parent.sha };
  const suspects = (lastGreen ? chain.slice(0, -1) : chain).map(({ sha, state }) => ({ sha, state }));
  suspects.push({ sha: failedSha, state: 'failed-here' });
  const unclear = suspects.some((commit) => commit.state === 'missing' || commit.state === 'cancelled');
  if (unclear && lastGreen) {
    return { ok: false, reason: 'culprit-unclear', flag: { lastGreen, sha: failedSha, suspects } };
  }
  const label = { failure: 'red', pending: 'pending', missing: 'missing', cancelled: 'cancelled' }[parent.state] ?? parent.state;
  return { ok: false, reason: 'parent-gate-' + label, lastGreen };
}

/** Open revert/* pull requests from the revert refs pages: [{ number, headRefName }]. */
export function openRevertPulls(payloads) {
  const out = [];
  for (const payload of Array.isArray(payloads) ? payloads : [payloads]) {
    for (const ref of payload?.data?.repository?.refs?.nodes ?? []) {
      for (const pull of ref?.associatedPullRequests?.nodes ?? []) {
        if (Number.isInteger(pull?.number) && String(pull?.headRefName ?? '').startsWith('revert/')) {
          out.push({ number: pull.number, headRefName: pull.headRefName });
        }
      }
    }
  }
  return out;
}

/**
 * The whole guard as one pure decision: the parent gate first (it can flag),
 * then the cap of one open revert pull request per repo. An open pull request on
 * this commit's own revert branch is the reuse case and does not count.
 */
export function decideRevertGuard({ failedSha, history, openReverts }) {
  const gate = assessParentGate({ failedSha, history });
  if (!gate.ok) return { action: 'skip', reason: gate.reason, ...(gate.flag ? { flag: gate.flag } : {}) };
  if (!Array.isArray(openReverts)) return { action: 'skip', reason: 'open-reverts-unreadable' };
  const others = openReverts.filter((pull) => pull.headRefName !== 'revert/' + failedSha);
  if (others.length > 0) return { action: 'skip', reason: 'revert-pr-open', openNumbers: others.map((pull) => pull.number) };
  return { action: 'revert', lastGreen: gate.lastGreen };
}

const short = (sha) => String(sha).slice(0, 12);

export function flagTitle({ lastGreen, sha }) {
  return FLAG_TITLE + ' (' + short(lastGreen) + '..' + short(sha) + ')';
}

/** An open issue for the same window: the last green sha pins the range, the tip moves. */
export function findFlagIssue(issues, { lastGreen }) {
  const prefix = FLAG_TITLE + ' (' + short(lastGreen) + '..';
  const hit = (Array.isArray(issues) ? issues : []).filter((issue) => String(issue?.title ?? '').startsWith(prefix));
  return hit.length === 0 ? null : hit.reduce((a, b) => (b.number < a.number ? b : a));
}

export function flagAnnotation(flag) {
  return '::error::auto-revert skipped, culprit unclear: last green push Merge Gate is ' + flag.lastGreen +
    ', suspect range ' + short(flag.lastGreen) + '..' + short(flag.sha) + ' (' + flag.suspects.length + ' commits)';
}

export function flagBody(flag, runUrl) {
  const rows = flag.suspects.map((commit) => '- ' + commit.sha + (commit.state === 'failed-here' ? ' failed in this run' : ' push Merge Gate: ' + commit.state));
  return [
    'Master is red and auto-revert did not revert anything: a commit between the last green push run and the failing one has no completed push Merge Gate run, so the culprit cannot be told from the history.',
    '',
    'Last green push Merge Gate: ' + flag.lastGreen,
    'Failing commit: ' + flag.sha,
    'Suspect range: ' + short(flag.lastGreen) + '..' + short(flag.sha) + ' (newest first)',
    ...rows,
    '',
    'Failed run: ' + runUrl,
    '',
    'Find the commit that broke master (start with the ones marked missing or cancelled), then fix forward or open one revert pull request by hand. Auto-revert will not open another while a revert/ pull request is open.',
  ].join('\n');
}

/** Pure: open the deduped issue, or point at the open one for this window. */
export function planFlag(flag, issues, runUrl) {
  const existing = findFlagIssue(issues, flag);
  if (existing) return { action: 'exists', number: existing.number };
  const title = flagTitle(flag);
  const body = flagBody(flag, runUrl);
  return { action: 'open', title, body, args: ['issue', 'create', '--title', title, '--body', body] };
}

export function flagSummary(flag, outcome) {
  const issue = outcome.action === 'exists' ? 'issue #' + outcome.number + ' already open for this range' : 'issue opened for this range';
  return [
    '### Auto-revert skipped: culprit unclear',
    '',
    'Last green push Merge Gate: ' + flag.lastGreen,
    'Suspect range: ' + short(flag.lastGreen) + '..' + short(flag.sha),
    ...flag.suspects.map((commit) => '- ' + commit.sha + ' ' + (commit.state === 'failed-here' ? 'failed in this run' : commit.state)),
    '',
    'No revert was opened. ' + issue + '.',
  ].join('\n');
}

export function newerConclusionFromRuns(masterSha, runs) {
  assertSha(masterSha, 'master sha');
  const push = (Array.isArray(runs) ? runs : []).filter((run) => run?.event === 'push' && run?.headSha === masterSha);
  const latest = push[0];
  if (!latest) return null;
  if (latest.status === 'completed') return latest.conclusion ?? null;
  return latest.status ?? null;
}

export function planFixFollowUp(pr, { sha, runUrl }) {
  if (!pr?.number) return { action: 'none' };
  const comment = [
    `Fix PR for the auto-revert of ${sha}.`,
    '',
    `CI on master failed: ${runUrl}`,
    '',
    'The original change needs a fix and another trip through the merge queue.',
  ].join('\n');
  if (pr.state === 'open') return { action: 'comment', number: pr.number, comment };
  const headOk = pr.sameRepository === true && pr.branchExists === true &&
    typeof pr.headRef === 'string' && pr.headRef.length > 0 && !pr.headRef.startsWith('revert/');
  const fallback = headOk
    ? {
      action: 'open-new',
      headRef: pr.headRef,
      title: /^fix:/i.test(pr.title ?? '') ? String(pr.title).slice(0, 240) : `fix: ${pr.title ?? 'restored change'}`.slice(0, 240),
      body: comment,
    }
    : { action: 'comment', number: pr.number, comment };
  return { action: 'reopen', number: pr.number, comment, fallback };
}

function pullCreateArgs(repo, head, title, body) {
  assertPushBranch(head);
  return ['pr', 'create', '--repo', repo, '--base', 'master', '--head', head, '--title', title, '--body', body];
}

function pushCommand(branch) {
  assertPushBranch(branch);
  return ['git', ['push', 'origin', `HEAD:${branch}`]];
}

/**
 * Pure plan: skip, revert, selftest, or reuse an open pull request.
 * Commands never include --admin, --force, or a push to master.
 */
export function planAutorevert(input) {
  const repo = assertRepo(input.repo);
  const runUrl = input.runUrl;
  if (input.mode === 'selftest') {
    const branch = selftestBranch(input.runId);
    const title = `ci: autorevert selftest ${input.runId}`;
    const body = [
      `Empty-commit self-test of the auto-revert pipeline.`,
      '',
      `Run: ${runUrl}`,
    ].join('\n');
    if (input.existingPullNumber) {
      return reuse(branch, input.existingPullNumber, repo, 'selftest-pr-exists');
    }
    return {
      action: 'selftest',
      reason: 'selftest',
      branch,
      prepare: [
        ['git', ['checkout', '-B', branch, 'origin/master']],
        ['git', ['commit', '--allow-empty', '-m', title]],
        pushCommand(branch),
      ],
      pullArgs: pullCreateArgs(repo, branch, title, body),
      afterPull: (number) => [autoMergeArgs(number, repo)],
      fix: { action: 'none' },
    };
  }

  const failedSha = assertSha(input.failedSha, 'failed sha');
  const decision = selectRevert({
    failedSha,
    masterSha: input.masterSha,
    newerConclusion: input.newerConclusion ?? null,
    autoRevert: isAutoRevertCommit(input),
  });
  if (decision.action === 'skip') {
    return { action: 'skip', reason: decision.reason, prepare: [], pullArgs: null, afterPull: () => [], fix: { action: 'none' } };
  }
  const guard = decideRevertGuard({ failedSha, history: input.gateHistory ?? null, openReverts: input.openReverts ?? null });
  if (guard.action === 'skip') {
    const { action, reason, ...extra } = guard;
    return { action, reason, ...extra, prepare: [], pullArgs: null, afterPull: () => [], fix: { action: 'none' } };
  }
  const branch = assertPushBranch(`revert/${failedSha}`);
  const fix = planFixFollowUp(input.originalPull ?? null, { sha: failedSha, runUrl });
  if (input.existingPullNumber) return { ...reuse(branch, input.existingPullNumber, repo, 'revert-pr-exists'), fix };
  const title = revertPullTitle(input.originalTitle);
  const body = revertPullBody({
    sha: failedSha,
    runUrl,
    originalUrl: input.originalPull?.url ?? null,
    secretLeak: input.secretLeak === true,
  });
  return {
    action: 'revert',
    reason: decision.reason,
    branch,
    prepare: [
      ['git', ['checkout', '-B', branch, 'origin/master']],
      ['git', revertGitArgs(failedSha, input.parentCount)],
      ['git', ['commit', '--amend', '-m', revertCommitMessage(failedSha, title)]],
      pushCommand(branch),
    ],
    pullArgs: pullCreateArgs(repo, branch, title, body),
    afterPull: (number) => [autoMergeArgs(number, repo)],
    fix,
  };
}

function reuse(branch, number, repo, reason) {
  return {
    action: 'reuse',
    reason,
    branch,
    prepare: [],
    pullArgs: null,
    existingPullNumber: number,
    afterPull: (pull) => [autoMergeArgs(pull, repo)],
    fix: { action: 'none' },
  };
}

export async function applyFix(fix, gh) {
  if (!fix || fix.action === 'none') return;
  if (fix.action === 'reopen') {
    try {
      assertSafeCommand('gh', ['pr', 'reopen', String(fix.number)]);
      await gh(['pr', 'reopen', String(fix.number)]);
      assertSafeCommand('gh', ['pr', 'comment', String(fix.number), '--body', fix.comment]);
      await gh(['pr', 'comment', String(fix.number), '--body', fix.comment]);
      return;
    } catch {
      await applyFix(fix.fallback, gh);
      return;
    }
  }
  if (fix.action === 'open-new') {
    const args = ['pr', 'create', '--base', 'master', '--head', fix.headRef, '--title', fix.title, '--body', fix.body];
    assertSafeCommand('gh', args);
    await gh(args);
    return;
  }
  if (fix.action === 'comment') {
    const args = ['pr', 'comment', String(fix.number), '--body', fix.comment];
    assertSafeCommand('gh', args);
    await gh(args);
  }
}

export async function executePlan(plan, run, opts = {}) {
  if (plan.action === 'skip') return plan;
  for (const [tool, args] of plan.prepare) {
    assertSafeCommand(tool, args);
    await run(tool, args);
  }
  let number = plan.existingPullNumber ?? null;
  if (plan.pullArgs) {
    assertSafeCommand('gh', plan.pullArgs);
    number = parsePullNumber(await run('gh', plan.pullArgs));
  }
  if (!Number.isInteger(number)) throw new Error('pull request number missing');
  for (const args of plan.afterPull(number)) {
    assertSafeCommand('gh', args);
    try {
      await run('gh', args);
    } catch (error) {
      // With settle on, enqueuePullRequest is the fallback for a refused --auto.
      if (!opts.settle) throw error;
      (opts.log ?? console.log)('auto-merge not enabled: ' + error.message);
    }
  }
  const settled = opts.settle ? await opts.settle(number) : null;
  if (plan.fix) await applyFix(plan.fix, (args) => run('gh', args));
  return { action: plan.action, reason: plan.reason, branch: plan.branch, number, settled };
}

function safeText(error) {
  return String(error?.stderr || error?.message || error)
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[redacted]')
    .slice(0, 500);
}

async function runCommand(tool, args) {
  try {
    const { stdout } = await execFileAsync(tool, args, {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      env: process.env,
    });
    return stdout;
  } catch (error) {
    throw new Error(`${tool} ${args[0] ?? ''} failed: ${safeText(error)}`);
  }
}

async function main() {
  const repo = assertRepo(process.env.GITHUB_REPOSITORY);
  const runId = process.env.GITHUB_RUN_ID ?? '';
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
  const runUrl = `${server}/${repo}/actions/runs/${runId}`;
  const mode = process.env.AUTOREVERT_MODE === 'selftest' ? 'selftest' : 'revert';
  assertRunToken(process.env);

  await runCommand('gh', ['auth', 'setup-git']);
  await runCommand('git', ['config', 'user.name', 'github-actions[bot]']);
  await runCommand('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  await runCommand('git', ['fetch', '--no-tags', 'origin', 'master']);

  const masterSha = assertSha((await runCommand('git', ['rev-parse', 'origin/master'])).trim(), 'master sha');
  let input = { mode, repo, runId, runUrl, masterSha };
  if (mode === 'selftest') {
    const branch = selftestBranch(runId);
    input.existingPullNumber = await openPullNumber(repo, branch);
  } else {
    const failedSha = assertSha(process.env.GITHUB_SHA, 'failed sha');
    const message = await runCommand('git', ['log', '-1', '--format=%B', failedSha]);
    const parentLine = (await runCommand('git', ['log', '-1', '--format=%P', failedSha])).trim();
    const parentCount = parentLine ? parentLine.split(/\s+/).filter(Boolean).length : 0;
    const pulls = JSON.parse(await runCommand('gh', ['api', '--paginate', `repos/${repo}/commits/${failedSha}/pulls`]));
    const original = chooseOriginalPull(pulls, repo);
    let newerConclusion = null;
    if (masterSha !== failedSha) {
      const runs = JSON.parse(await runCommand('gh', [
        'run', 'list', '--repo', repo, '--workflow', 'ci.yml', '--branch', 'master',
        '--commit', masterSha, '--json', 'conclusion,status,event,headSha', '--limit', '20',
      ]));
      newerConclusion = newerConclusionFromRuns(masterSha, runs);
    }
    const branch = `revert/${failedSha}`;
    let branchExists = false;
    const headRef = original?.headRef ?? '';
    if (headRef && !headRef.startsWith('revert/') && /^[A-Za-z0-9._/-]+$/.test(headRef) && !headRef.includes('..')) {
      const listed = await runCommand('git', ['ls-remote', '--heads', 'origin', `refs/heads/${headRef}`]);
      branchExists = listed.trim().length > 0;
    }
    input = {
      ...input,
      failedSha,
      message,
      parentCount,
      pullHeadRefs: Array.isArray(pulls) ? pulls.map((pull) => pull?.head?.ref ?? '') : [],
      pullTitles: Array.isArray(pulls) ? pulls.map((pull) => pull?.title ?? '') : [],
      originalTitle: original?.title || message.split('\n', 1)[0],
      originalPull: original ? { ...original, branchExists } : null,
      newerConclusion,
      gateHistory: await readGateHistory(repo, failedSha),
      openReverts: await readOpenReverts(repo),
      existingPullNumber: await openPullNumber(repo, branch),
      secretLeak: secretScanFailed(await runJobs(repo, runId)),
    };
  }

  const plan = planAutorevert(input);
  if (plan.action === 'skip') {
    console.log(`skip: ${plan.reason}`);
    await reportSkip(plan, repo, runUrl);
    return;
  }
  const done = await executePlan(plan, runCommand, {
    settle: (number) => settlePull({ repo, number, run: runCommand }),
  });
  console.log(`${done.action}: ${done.branch} pull ${done.number}`);
  if (done.settled?.failed) {
    console.error('::error::revert pull request ' + done.number + ' did not merge through the queue (' + done.settled.result + ')');
    process.exitCode = 1;
  }
}

// Reads fail closed: null makes the guard skip with an unreadable reason.
async function readGateHistory(repo, failedSha) {
  try {
    return await collectGateHistory({ repo, failedSha, run: runCommand });
  } catch (error) {
    console.log('gate history read failed: ' + error.message);
    return null;
  }
}

async function readOpenReverts(repo) {
  try {
    const pages = [];
    let after = null;
    for (let page = 0; page < 5; page += 1) {
      const payload = JSON.parse(await runCommand('gh', openRevertRefsArgs(repo, after)));
      pages.push(payload);
      const info = payload?.data?.repository?.refs?.pageInfo;
      if (!info?.hasNextPage) return openRevertPulls(pages);
      after = info.endCursor;
    }
    return null;
  } catch (error) {
    console.log('open revert read failed: ' + error.message);
    return null;
  }
}

async function appendSummary(text) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) await appendFile(file, text + '\n');
}

// Step summary for every skip. A flagged skip also writes the ::error:: line and
// opens one issue per window; a second job for the same window finds it and stops.
async function reportSkip(plan, repo, runUrl) {
  if (!plan.flag) {
    await appendSummary('### Auto-revert skipped\n\nReason: ' + plan.reason);
    return;
  }
  console.log(flagAnnotation(plan.flag));
  let outcome;
  try {
    outcome = planFlag(plan.flag, JSON.parse(await runCommand('gh', openIssuesArgs(repo))).data.repository.issues.nodes, runUrl);
    if (outcome.action === 'open') {
      const args = [...outcome.args.slice(0, 2), '--repo', repo, ...outcome.args.slice(2)];
      assertSafeCommand('gh', args);
      const url = (await runCommand('gh', args)).trim();
      console.log('opened ' + url);
      outcome = { ...outcome, number: Number(url.match(/\/issues\/(\d+)/)?.[1]) };
      await closeIfDuplicate(repo, plan.flag, outcome.number);
    } else {
      console.log('issue #' + outcome.number + ' is already open for this range');
    }
  } catch (error) {
    console.log('::error::could not open the flag issue: ' + error.message);
    outcome = { action: 'open' };
  }
  await appendSummary(flagSummary(plan.flag, outcome));
}

// Two jobs for one window can race past the listing: the higher number closes itself.
async function closeIfDuplicate(repo, flag, ours) {
  if (!Number.isInteger(ours)) return;
  try {
    const issues = JSON.parse(await runCommand('gh', openIssuesArgs(repo))).data.repository.issues.nodes;
    const keep = findFlagIssue(issues, flag);
    if (keep && keep.number !== ours) {
      await runCommand('gh', ['issue', 'close', String(ours), '--repo', repo, '--reason', 'not planned', '--comment', 'Duplicate of #' + keep.number + ': same last green sha.']);
      console.log('closed duplicate issue #' + ours + ' in favor of #' + keep.number);
    }
  } catch (error) {
    console.log('duplicate check failed: ' + error.message);
  }
}

async function runJobs(repo, runId) {
  if (!/^[0-9]+$/.test(String(runId))) return [];
  const listed = JSON.parse(await runCommand('gh', [
    'api', `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
  ]));
  return Array.isArray(listed?.jobs) ? listed.jobs : [];
}

async function openPullNumber(repo, branch) {
  const owner = repo.split('/')[0];
  const listed = JSON.parse(await runCommand('gh', [
    'pr', 'list', '--repo', repo, '--head', `${owner}:${branch}`, '--state', 'open', '--json', 'number',
  ]));
  const number = listed?.[0]?.number;
  return Number.isInteger(number) ? number : null;
}

function chooseOriginalPull(pulls, repo) {
  if (!Array.isArray(pulls)) return null;
  const ranked = pulls.filter((pull) => pull && Number.isInteger(pull.number));
  const merged = ranked.filter((pull) => pull.merged_at);
  const pick = (merged[0] ?? ranked[0]);
  if (!pick) return null;
  const headRepo = pick.head?.repo?.full_name ?? '';
  return {
    number: pick.number,
    title: pick.title ?? '',
    state: pick.state ?? '',
    merged: Boolean(pick.merged_at),
    sameRepository: headRepo === repo,
    headRef: pick.head?.ref ?? '',
    url: pick.html_url ?? `https://github.com/${repo}/pull/${pick.number}`,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(safeText(error));
    process.exitCode = 1;
  });
}
