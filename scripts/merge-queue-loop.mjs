#!/usr/bin/env node
// RQ-MERGEQ-BATCH-1 host adapter. Requires `npm run build` (imports dist).
//
//   node scripts/merge-queue-loop.mjs cycle [--dry-run] [--queue PATH]
//        [--hold-file PATH] [--state-file PATH] [--via-locus]
//        [--events PATH] [--no-events] [--no-resolve]
//     One enqueue/rebase/conflict pass over the seven approved repos
//     (src/core/drive/merge-queue-loop.ts). `gh` must already be authorized;
//     --via-locus runs it as `locus exec -- gh`. Prints the JSON summary.
//     A conflicting PR first gets one mechanical-resolution attempt
//     (scripts/merge-queue-resolve.mjs → src/core/fleet/merge-queue-resolve.ts):
//     lockfile, generated-doc and append-only changelog conflicts are merged
//     and pushed in a throwaway worktree, so they never cost an agent lane;
//     anything else — or any failure — falls back to the drain line exactly
//     as before. --no-resolve skips the attempt (the pre-hook behavior).
//     Each real cycle also appends the merge-queue state transitions it
//     sampled to the merge-events ledger (default
//     ~/.ashlr-runs/metrics/merge-events.jsonl, the file `phm fleet
//     merge-latency` and the router's merge_queue outcome join read);
//     --events picks another path, --no-events disables recording, and a
//     dry run never writes.
//     A cycle with event recording also runs the bounded merge-retry sweep
//     (mergeRetrySweep below): the same `phm fleet merge-retry` pass, so a
//     transient queue-attributed auto-merge drop is re-armed on the
//     pipeline's own cadence instead of waiting for an operator. The
//     command's own bounds apply (<=3 requests per run, <=3 retries per PR
//     ever, live head/hold/conflict re-checks); a dry run previews without
//     --apply, --no-events skips the sweep because the ledger dedupe is
//     what makes the retry bound honest, and a sweep failure reports
//     mergeRetry.ok=false without failing the cycle.
//     The same ledger then feeds the gate-times fold (syncGateTimes in
//     src/core/drive/gate-times.ts): each hub-repo PR's once-per-PR
//     queued → checks_passed span — the merge queue's required-check gate —
//     becomes one gateTimeRow in <events dir>/gate-times.jsonl, the journal
//     the merge-bisect backlog's slow-gate and latency-regression items
//     read. PRs already recorded are skipped, so the fold is idempotent; a
//     dry run reports wouldAppend without writing, --no-events skips it,
//     and a fold failure reports gateTimes.ok=false without failing the
//     cycle.
//
//   node scripts/merge-queue-loop.mjs metrics --repo OWNER/NAME=CLONE_DIR ...
//        [--ref REF] [--day YYYY-MM-DD] [--out PATH]
//     Offline: counts merged PRs per UTC day from each local clone's
//     first-parent history (src/core/drive/merged-per-day.ts) and appends new
//     rows to the metrics JSONL. Default day: the latest one the ref proves
//     complete. No network; fetch the clones first if they are stale.
//
// Merge-queue batching (group size, build concurrency) is ruleset state and is
// out of scope here: any change goes to Security as a staged draft.
// Defaults live under ~/.ashlr-runs (queue/, metrics/).
// stderr carries only constant MERGEQ_* lines; provider output is never echoed.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = [
  'node scripts/merge-queue-loop.mjs cycle [--dry-run] [--queue PATH] [--hold-file PATH] [--state-file PATH] [--via-locus] [--events PATH] [--no-events] [--no-resolve]',
  'node scripts/merge-queue-loop.mjs metrics --repo OWNER/NAME=CLONE_DIR ... [--ref REF] [--day YYYY-MM-DD] [--out PATH]',
].join('\n');
const RUNS = join(homedir(), '.ashlr-runs');
const GH_TIMEOUT_MS = 90_000;
// One mechanical-resolution attempt clones (once), fetches, merges and maybe
// pushes; generators are bounded inside the runner at 5 minutes each, so a
// hung attempt is killed here well past the worst honest case.
const RESOLVE_TIMEOUT_MS = 20 * 60_000;
const REPO = /^ashlrai\/[a-z0-9][a-z0-9._-]{0,99}$/;

const SNAPSHOT_QUERY = `query($name: String!, $cursor: String) {
  repository(owner: "ashlrai", name: $name) {
    defaultBranchRef { name }
    mergeQueue { id }
    pullRequests(states: OPEN, first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id number headRefOid baseRefName isDraft author { login }
        mergeable mergeStateStatus reviewDecision isInMergeQueue
        autoMergeRequest { enabledAt }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        files(first: 100) { totalCount nodes { path } }
      }
    }
  }
}`;
export const enqueueMergeQueuePr = (gh, repo, pr) => gh([
  'pr', 'merge', String(pr.number), '--repo', repo, '--auto', '--match-head-commit', pr.headSha,
]);
export const dequeueMergeQueuePr = (gh, _repo, pr) => {
  const payload = gh(['api', 'graphql', '-H', 'GraphQL-Features: merge_queue',
    '-f', 'query=mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }',
    '-f', `id=${pr.id}`]);
  if (payload?.errors || !payload?.data?.dequeuePullRequest) throw new Error('dequeue refused');
};
// MERGE method only: a base merge commit on top of the head, never a rewrite.
const UPDATE = `mutation($id: ID!, $oid: GitObjectID!) {
  updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $oid, updateMethod: MERGE }) { pullRequest { number } }
}`;

function parseFlags(args, spec) {
  const out = { _multi: {} };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const kind = spec[flag];
    if (kind === undefined) throw new Error('usage');
    if (kind === 'bool') { out[flag] = true; continue; }
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error('usage');
    i += 1;
    if (kind === 'multi') (out._multi[flag] ??= []).push(value);
    else out[flag] = value;
  }
  return out;
}

function pairs(values = []) {
  return values.map((value) => {
    const at = value.indexOf('=');
    const repo = value.slice(0, at);
    if (at < 1 || !REPO.test(repo)) throw new Error('usage');
    return [repo, resolve(value.slice(at + 1))];
  });
}

function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

function readQueueIds(path) {
  const ids = new Set();
  if (!existsSync(path)) return ids;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw new Error('queue line is not JSON'); }
    if (typeof row?.id !== 'string' || !row.id) throw new Error('queue row has no id');
    ids.add(row.id);
  }
  return ids;
}

function readHoldList(path) {
  // Fail closed: an unreadable or malformed hold file stops the cycle.
  const hold = new Set();
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const match = /^(?:ashlrai\/)?([a-z0-9][a-z0-9._-]{0,99})#(\d{1,10})$/i.exec(line);
    if (!match) throw new Error('invalid hold-list entry');
    hold.add(`${match[1]}#${Number(match[2])}`);
  }
  return hold;
}

function makeGh(viaLocus) {
  return (args) => {
    const [cmd, argv] = viaLocus ? ['locus', ['exec', '--', 'gh', ...args]] : ['gh', args];
    try {
      const output = execFileSync(cmd, argv, {
        encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' },
      });
      return args[0] === 'api' ? JSON.parse(output) : undefined;
    } catch {
      // Provider text may carry credentials; callers see a constant error only.
      throw new Error('gh failed');
    }
  };
}

/**
 * CloudGh-shaped adapter for the merge-retry sweep's REST calls (`gh pr
 * list|view|merge`): same binary, timeout and prompt-free env as makeGh, but
 * resolves {ok, stdout, stderr} instead of a parsed graphql payload, and a
 * failed call resolves ok:false rather than throwing — merge-retry records
 * its own retry_failed event for a refused submission. --via-locus wraps it
 * identically. Provider stderr is never surfaced.
 */
function makeGhRest(viaLocus) {
  return async (args) => {
    const [cmd, argv] = viaLocus ? ['locus', ['exec', '--', 'gh', ...args]] : ['gh', args];
    try {
      const stdout = execFileSync(cmd, argv, {
        encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' },
      });
      return { ok: true, stdout, stderr: '' };
    } catch (error) {
      return { ok: false, stdout: typeof error?.stdout === 'string' ? error.stdout : '', stderr: '' };
    }
  };
}

/**
 * The loop's synchronous `resolveConflict` hook, bridged to the async core
 * through scripts/merge-queue-resolve.mjs: one child process per attempt,
 * verdict read from its single JSON stdout line. Every failure — timeout,
 * non-zero exit, malformed output, a 'real' verdict — maps to 'real', which
 * is exactly the pre-hook behavior (the conflict drains to the agent lane).
 * Bare caches and worktrees live under ~/.ashlr-runs/mergeq.
 */
function makeResolver(viaLocus) {
  const script = fileURLToPath(new URL('./merge-queue-resolve.mjs', import.meta.url));
  const root = join(RUNS, 'mergeq');
  return (repo, pr) => {
    try {
      const out = execFileSync(process.execPath, [
        script, 'resolve', '--repo', repo, '--pr', String(pr.number), '--root', root,
        ...(viaLocus ? ['--via-locus'] : []),
      ], {
        encoding: 'utf8', timeout: RESOLVE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      });
      return JSON.parse(out)?.verdict === 'resolved' ? 'resolved' : 'real';
    } catch {
      return 'real';
    }
  };
}

/**
 * One bounded merge-retry sweep over the merge-events ledger: invokes the
 * same `phm fleet merge-retry` command the CLI exposes, so dropped
 * auto-merges attributed to a transient queue failure are re-armed through
 * ordinary head-pinned auto-merge on the pipeline's cadence — the merge
 * queue's own enqueue path only re-arms PRs it classifies 'enqueue', while
 * a queue-dropped PR can sit 'blocked' until a person runs the command.
 * The command keeps every bound: at most MAX_REQUESTS_PER_RUN merge
 * requests per sweep, MAX_QUEUE_RETRIES distinct retries per PR ever,
 * live re-reads of state/holds/mergeability and the predicted-conflict
 * skip; required checks, reviews and the merge queue stay enforced.
 *
 * `apply` false previews the plan without --apply (the command then makes
 * no gh calls and records nothing). The sweep always targets `eventsPath`
 * — the same ledger the cycle records to — because retry_requested /
 * retry_failed rows are the dedupe that makes the per-PR bound honest; a
 * cycle run with --no-events must not sweep at all (the caller skips it).
 * Never throws: an unreadable ledger, a missing dist build or a failed
 * invocation reports {ok:false, known:false} and the cycle continues.
 * `run` is injectable for tests: (args, deps) => exit code, with the JSON
 * report delivered through deps.output.
 */
export async function mergeRetrySweep({ gh, eventsPath, apply = true, now, run } = {}) {
  const failed = { ok: false, known: false, dryRun: apply !== true, queue_wait: null, actions: {} };
  if (typeof eventsPath !== 'string' || eventsPath === '') return failed;
  const invoke = run ?? (async (args, deps) => {
    const { cmdFleetMergeRetry } = await import('../dist/cli/fleet-merge-retry.js');
    return cmdFleetMergeRetry(args, deps);
  });
  const args = ['--events', eventsPath, '--json', ...(apply === true ? ['--apply'] : [])];
  let text = '';
  try {
    const code = await invoke(args, {
      ...(gh === undefined ? {} : { gh }),
      ...(now === undefined ? {} : { now }),
      output: (chunk) => { text += chunk; },
    });
    const report = JSON.parse(text);
    if (!report || typeof report !== 'object' || Array.isArray(report)) return failed;
    const actions = {};
    for (const row of Array.isArray(report.rows) ? report.rows : []) {
      const action = typeof row?.action === 'string' && row.action ? row.action : 'unknown';
      actions[action] = (actions[action] ?? 0) + 1;
    }
    return {
      ok: code === 0 && report.ok === true,
      known: report.known === true,
      dryRun: report.dryRun === true,
      queue_wait: report.queue_wait && typeof report.queue_wait === 'object' && !Array.isArray(report.queue_wait)
        ? report.queue_wait : null,
      actions,
    };
  } catch {
    return failed;
  }
}

const CHECKS = new Set(['SUCCESS', 'PENDING', 'EXPECTED', 'FAILURE', 'ERROR']);
const MERGEABLE = new Set(['MERGEABLE', 'CONFLICTING']);

export function readSnapshot(gh, repo, claims = []) {
  const name = repo.split('/')[1];
  const prs = [];
  let cursor = null;
  let defaultBranch = null;
  let mergeQueue = false;
  for (let page = 0; page < 40; page += 1) {
    const args = ['api', 'graphql', '-H', 'GraphQL-Features: merge_queue',
      '-f', `query=${SNAPSHOT_QUERY}`, '-f', `name=${name}`];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    const payload = gh(args);
    const repository = payload?.data?.repository;
    const connection = repository?.pullRequests;
    if (payload?.errors || !connection || !Array.isArray(connection.nodes)) throw new Error('malformed');
    defaultBranch ??= String(repository.defaultBranchRef?.name ?? '');
    mergeQueue = mergeQueue || typeof repository.mergeQueue?.id === 'string';
    for (const node of connection.nodes) {
      const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
      const files = (node.files?.nodes ?? []).map((file) => String(file?.path ?? ''));
      prs.push({
        id: String(node.id ?? ''),
        number: Number(node.number),
        headSha: String(node.headRefOid ?? ''),
        baseRef: String(node.baseRefName ?? ''),
        isDraft: node.isDraft === true,
        author: String(node.author?.login ?? ''),
        mergeable: MERGEABLE.has(node.mergeable) ? node.mergeable : 'UNKNOWN',
        mergeState: String(node.mergeStateStatus ?? 'UNKNOWN'),
        checks: CHECKS.has(rollup) ? rollup : 'NONE',
        reviewDecision: typeof node.reviewDecision === 'string' ? node.reviewDecision : null,
        inMergeQueue: node.isInMergeQueue === true,
        autoMerge: Boolean(node.autoMergeRequest),
        activeOwner: claims.some(c => c.live && [`pr:${repo}#${node.number}`, `repo:${repo}`].includes(c.key.toLowerCase())),
        files,
        filesTruncated: Number(node.files?.totalCount ?? 0) > files.length,
      });
    }
    if (!connection.pageInfo?.hasNextPage || !connection.pageInfo.endCursor) {
      if (!defaultBranch) throw new Error('malformed');
      return { repo, defaultBranch, mergeQueue, prs };
    }
    cursor = connection.pageInfo.endCursor;
  }
  // A backlog past the page bound is reported as a read failure, never as a
  // silently partial snapshot.
  throw new Error('too many pages');
}

async function cycle(args) {
  const flags = parseFlags(args, {
    '--dry-run': 'bool', '--via-locus': 'bool', '--no-events': 'bool', '--no-resolve': 'bool',
    '--queue': 'value', '--hold-file': 'value', '--state-file': 'value', '--events': 'value',
  });
  const queue = resolve(flags['--queue'] ?? join(RUNS, 'queue', 'router-queue.md'));
  const holdFile = resolve(flags['--hold-file'] ?? join(RUNS, 'queue', 'hold-list.txt'));
  const stateFile = resolve(flags['--state-file'] ?? `${queue}.mergeq-state.json`);
  const eventsPath = flags['--no-events'] === true ? null
    : resolve(flags['--events'] ?? join(RUNS, 'metrics', 'merge-events.jsonl'));
  const { runMergeQueueCycle, normalizeMergeQueueState } = await import('../dist/core/drive/merge-queue-loop.js');
  const { claimBoard } = await import('../dist/core/agents/claim-store.js');
  const gh = makeGh(flags['--via-locus'] === true);
  const run = (query, pr) => gh(['api', 'graphql', '-H', 'GraphQL-Features: merge_queue',
    '-f', `query=${query}`, '-f', `id=${pr.id}`, '-f', `oid=${pr.headSha}`]);
  const ensureOk = (payload) => { if (payload?.errors) throw new Error('refused'); };
  const summary = runMergeQueueCycle({
    readSnapshot: (repo) => {
      const owners = claimBoard();
      if (owners.source === 'unavailable') throw new Error('owners unavailable');
      return readSnapshot(gh, repo, owners.claims);
    },
    enqueue: (repo, pr) => enqueueMergeQueuePr(gh, repo, pr),
    dequeue: (repo, pr) => dequeueMergeQueuePr(gh, repo, pr),
    updateBranch: (_repo, pr) => ensureOk(run(UPDATE, pr)),
    // Mechanical conflict resolution before the drain lane; --no-resolve
    // (or a dry run, which never reaches the hook) keeps the old behavior.
    ...(flags['--no-resolve'] === true ? {} : { resolveConflict: makeResolver(flags['--via-locus'] === true) }),
    readQueueIds: () => readQueueIds(queue),
    appendQueueLine: (line) => {
      mkdirSync(dirname(queue), { recursive: true, mode: 0o700 });
      appendFileSync(queue, line, { mode: 0o600 });
    },
    readHoldList: () => readHoldList(holdFile),
    loadState: () => (existsSync(stateFile)
      ? normalizeMergeQueueState(JSON.parse(readFileSync(stateFile, 'utf8'))) : undefined),
    saveState: (state) => atomicWrite(stateFile, `${JSON.stringify(state)}\n`),
    ...(eventsPath === null ? {} : {
      recordEvents: (events) => {
        mkdirSync(dirname(eventsPath), { recursive: true, mode: 0o700 });
        appendFileSync(eventsPath, events.map((event) => `${JSON.stringify(event)}\n`).join(''), { mode: 0o600 });
      },
    }),
    log: (line) => console.error(line),
    now: () => Date.now(),
  }, { dryRun: flags['--dry-run'] === true });
  // The cycle flushed this pass's sampled transitions before returning, so
  // the sweep reads a ledger that already knows them. --no-events skips the
  // sweep: without the ledger the retry bound cannot dedupe honestly.
  if (eventsPath !== null) {
    const retry = await mergeRetrySweep({
      gh: makeGhRest(flags['--via-locus'] === true),
      eventsPath,
      apply: flags['--dry-run'] !== true,
    });
    summary.mergeRetry = retry;
    console.error(`MERGEQ_RETRY ok=${retry.ok ? 1 : 0} known=${retry.known ? 1 : 0} dryRun=${retry.dryRun ? 1 : 0}`);
    // The same ledger also carries each PR's once-per-PR queued →
    // checks_passed boundaries — the merge queue's required-check gate the
    // merge-bisect backlog's gate-times.jsonl journal measures. The fold
    // (src/core/drive/gate-times.ts) appends one gateTimeRow per hub-repo PR
    // not already recorded; a dry run reports wouldAppend without writing,
    // and a fold failure reports ok:false without failing the cycle.
    try {
      const { syncGateTimes } = await import('../dist/core/drive/gate-times.js');
      const gateTimes = await syncGateTimes({ eventsPath, apply: flags['--dry-run'] !== true });
      summary.gateTimes = gateTimes;
      console.error(`MERGEQ_GATE_TIMES ok=${gateTimes.ok ? 1 : 0} appended=${gateTimes.appended} wouldAppend=${gateTimes.wouldAppend}`);
    } catch {
      summary.gateTimes = { ok: false };
      console.error('MERGEQ_GATE_TIMES ok=0');
    }
  }
  console.log(JSON.stringify(summary));
  return summary.repoErrors > 0 || summary.failed > 0 ? 1 : 0;
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', TZ: 'UTC' },
  });
}

async function metrics(args) {
  const flags = parseFlags(args, { '--repo': 'multi', '--ref': 'value', '--day': 'value', '--out': 'value' });
  const repos = pairs(flags._multi['--repo']);
  if (repos.length === 0) throw new Error('usage');
  const ref = flags['--ref'] ?? 'refs/remotes/origin/HEAD';
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref) || ref.startsWith('-')) throw new Error('usage');
  const out = resolve(flags['--out'] ?? join(RUNS, 'metrics', 'merged-per-day.jsonl'));
  const { measureMergedPerDay, latestCompleteDay, metricsAppend } = await import('../dist/core/drive/merged-per-day.js');
  const rows = [];
  const measuredAt = new Date().toISOString();
  for (const [repo, dir] of repos) {
    const commits = git(dir, ['log', '--first-parent', '--max-count=20000', '--format=%H%x09%cI%x09%s', `${ref}^{commit}`, '--'])
      .split('\n').filter(Boolean).map((line) => {
        const [sha, committedAt, ...subject] = line.split('\t');
        return { sha, committedAt, subject: subject.join('\t') };
      });
    if (commits.length === 0) throw new Error('empty ref');
    const day = flags['--day'] ?? latestCompleteDay(commits[0].committedAt);
    rows.push(measureMergedPerDay({ repo, ref, day, commits, measuredAt }));
  }
  const lines = metricsAppend(existsSync(out) ? readFileSync(out, 'utf8') : '', rows);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  for (const line of lines) appendFileSync(out, line, { mode: 0o600 });
  console.log(JSON.stringify({ out, appended: lines.length, rows }));
  return rows.every((row) => row.verified) ? 0 : 1;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === '--help' || command === '-h' || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (command === 'cycle') return await cycle(args);
    if (command === 'metrics') return await metrics(args);
  } catch (error) {
    if (error?.message === 'usage') { console.error(`usage:\n${USAGE}`); return 2; }
    throw error;
  }
  console.error(`usage:\n${USAGE}`);
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then((code) => process.exit(code)).catch(() => {
    console.error('MERGEQ_ERROR');
    process.exit(1);
  });
}
