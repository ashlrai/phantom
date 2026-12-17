#!/usr/bin/env node
// RQ-MR-GEN-SHAPE-V2 — dispatchd step. The dispatchd loop invokes this every
// cycle (after Security pins the exact script sha; never install or run it
// against live PRs before then):
//
//   phantom exec -- node scripts/queuegen.mjs \
//     [--queue PATH] [--hold-file PATH] [--state-file PATH] [--mirrors-root PATH] [--metrics PATH] [--dry-run]
//
// Requires `npm run build` (imports dist). `gh` must be on PATH and already
// authorized. Defaults live under ~/.ashlr-runs/queue/ and ~/.ashlr/fleet/mirrors:
//   queue        ~/.ashlr-runs/queue/router-queue.md   (- READY <ID> (attrs): text rows)
//   hold-file    ~/.ashlr-runs/queue/hold-list.txt     ("<repo>#<pr>" per line,
//                                                       optional ashlrai/ prefix,
//                                                       "#" comments allowed)
//   state-file   <queue>.queuegen-state.json
//   metrics      ~/.ashlr-runs/metrics/jobs.jsonl      (recent job outcomes;
//                                                       a missing file means no suppression)
//   mirrors-root ~/.ashlr/fleet/mirrors                (<owner>__<repo> mirrors)
// Unreadable hold file, malformed queue line, or any gh error stops the cycle
// with exit 1 and no retry. stderr carries only QUEUEGEN_* journal lines.
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'node scripts/queuegen.mjs [--queue PATH] [--hold-file PATH] [--state-file PATH] [--mirrors-root PATH] [--metrics PATH] [--dry-run]';
const GH_TIMEOUT_MS = 90_000;
const GIT_TIMEOUT_MS = 60_000;
const PR_LIMIT = 100;
const LOG_TAIL_CHARS = 8_000;
const METRICS_TAIL_BYTES = 8 * 1024 * 1024;

const PR_QUERY = `query($name: String!, $cursor: String) {
  repository(owner: "ashlrai", name: $name) {
    pullRequests(states: OPEN, first: ${PR_LIMIT}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        headRefName
        headRefOid
        baseRefName
        baseRefOid
        mergeStateStatus
        isInMergeQueue
        author { login }
        files(first: 100) { totalCount nodes { path } }
      }
    }
  }
}`;

function gh(args) {
  // gh never prompts here; output is parsed JSON only and stderr stays closed
  // (constant QUEUEGEN_* journal lines are the only failure signal needed).
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' },
    });
  } catch {
    throw new Error(`gh failed: ${args[0]} ${args[1] ?? ''}`);
  }
}

function shortName(repo) {
  return repo.split('/').pop() ?? repo;
}

function listPullRequests(repo) {
  const prs = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const args = ['api', 'graphql', '-H', 'Graphql-Features: merge_queue',
      '-f', `query=${PR_QUERY}`, '-f', `name=${shortName(repo)}`];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    const payload = JSON.parse(gh(args));
    const connection = payload?.data?.repository?.pullRequests;
    if (!connection || !Array.isArray(connection.nodes)) throw new Error('gh failed: malformed response');
    for (const node of connection.nodes) {
      prs.push({
        number: node.number,
        headRef: String(node.headRefName ?? ''),
        headSha: String(node.headRefOid ?? ''),
        baseSha: String(node.baseRefOid ?? ''),
        baseRef: String(node.baseRefName ?? ''),
        mergeState: String(node.mergeStateStatus ?? 'UNKNOWN'),
        inMergeQueue: node.isInMergeQueue === true,
        author: node.author?.login ?? '',
        files: (node.files?.nodes ?? []).map((file) => String(file.path ?? '')),
        filesTruncated: Number(node.files?.totalCount ?? 0) > (node.files?.nodes ?? []).length,
      });
    }
    if (!connection.pageInfo?.hasNextPage) return prs;
    cursor = connection.pageInfo.endCursor;
    if (!cursor) return prs;
  }
  return prs;
}

/** Latest required check runs per context, with one rules read per base branch per cycle. */
export function createCheckReader(read = gh) {
  const rulesByBranch = new Map();
  const pages = (path) => JSON.parse(read(['api', path, '--paginate', '--slurp']));
  return (repo, pr) => {
    if (!pr.baseRef) throw new Error('missing PR base branch');
    const base = `repos/${repo}`;
    const rulesPath = `${base}/rules/branches/${encodeURIComponent(pr.baseRef)}?per_page=100`;
    let required = rulesByBranch.get(rulesPath);
    if (required === undefined) {
      required = pages(rulesPath).flat()
        .filter((rule) => rule.type === 'required_status_checks')
        .flatMap((rule) => rule.parameters.required_status_checks);
      rulesByBranch.set(rulesPath, required);
    }
    if (required.length === 0) return [];

    const runPages = pages(`${base}/commits/${pr.headSha}/check-runs?filter=all&per_page=100`);
    const latest = new Map();
    for (const run of runPages.flatMap((page) => page.check_runs)) {
      const name = String(run.name ?? '');
      const appSlug = run.app?.slug;
      const matches = required.some(({ context, integration_id: integrationId }) =>
        (context === name || (appSlug && context === `${appSlug}/${name}`)) &&
        (integrationId == null || integrationId === run.app?.id));
      if (!matches) continue;
      const current = latest.get(name);
      if (!current || Number(run.id) > Number(current.id)) latest.set(name, run);
    }
    return [...latest.values()].map((run) => ({
      id: Number(run.id),
      name: String(run.name),
      status: String(run.status ?? ''),
      conclusion: typeof run.conclusion === 'string' ? run.conclusion.toLowerCase() : null,
      required: true,
    })).sort((a, b) => a.id - b.id);
  };
}

let scrub = (text) => text;
try {
  const mod = await import('../dist/core/util/scrub-secrets.js');
  if (typeof mod.scrubSecrets === 'function') scrub = mod.scrubSecrets;
} catch { /* a missing build is fatal for runQueuegenCycle's import anyway */ }

function checkLogTail(repo, pr, check) {
  // A non-Actions check (or expired logs) 404s the job endpoint; the FIXUP
  // line still ships with the check name instead of dropping the PR.
  try {
    const text = gh(['api', `repos/${repo}/actions/jobs/${check.id}/logs`]);
    return scrub(String(text).slice(-LOG_TAIL_CHARS * 2)).slice(-LOG_TAIL_CHARS);
  } catch {
    return '';
  }
}

function mirrorFor(root, repo) {
  const owner = repo.split('/')[0] ?? '';
  const candidates = [join(root, `${owner}__${shortName(repo)}`), join(root, shortName(repo))];
  for (const path of candidates) if (existsSync(join(path, '.git'))) return path;
  throw new Error(`no mirror for ${repo}`);
}

/** Conflicted paths, [] when clean. git merge-tree: 0 clean, 1 conflicts, >1 error. */
function conflictFiles(mirrorsRoot, repo, pr) {
  const mirror = mirrorFor(mirrorsRoot, repo);
  try {
    execFileSync('git', ['-C', mirror, 'merge-tree', '--write-tree', '--name-only', pr.baseSha, pr.headSha], {
      encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    return [];
  } catch (error) {
    if (error?.status === 1 && typeof error.stdout === 'string') {
      return error.stdout.split('\n').slice(1).map((line) => line.trim()).filter(Boolean).slice(0, 200);
    }
    throw new Error(`git merge-tree failed for ${repo}#${pr.number}`);
  }
}

const MD_ID = /^- ([A-Z][A-Z-]*) ([A-Za-z0-9][A-Za-z0-9._-]+)\b/;
const FRESHNESS_ID = /^RQ-(?:DOCS|SITE)-FRESHNESS-.+-\d+$/u;
const ACTIVE_STATUS = /^(?:READY|CLAIMED|QUEUED|STARTING|RUNNING|WORKING|PR-OPEN|PROPOSED|PARKED(?:-[A-Z]+)*|HOLD(?:-[A-Z]+)*)$/u;

function readQueueIds(queuePath) {
  const ids = new Set();
  const activeFreshness = new Set();
  if (!existsSync(queuePath)) return { ids, activeFreshness };
  const text = readFileSync(queuePath, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('{')) {
      let row;
      try { row = JSON.parse(line); } catch { throw new Error('queue line is not JSON'); }
      if (typeof row?.id !== 'string' || !row.id) throw new Error('queue row has no id');
      if (ids.has(row.id)) throw new Error('duplicate queue id');
      ids.add(row.id);
      if (FRESHNESS_ID.test(row.id) && ACTIVE_STATUS.test(row.status)) activeFreshness.add(row.id);
      continue;
    }
    const match = MD_ID.exec(line);
    if (match) {
      const [, status, id] = match;
      if (ids.has(id)) throw new Error('duplicate queue id');
      ids.add(id);
      if (FRESHNESS_ID.test(id) && ACTIVE_STATUS.test(status)) activeFreshness.add(id);
    }
  }
  return { ids, activeFreshness };
}

function readHoldList(path) {
  // Fail closed: an unreadable or malformed hold file must stop the cycle
  // before any PR is touched, never silently unhold work.
  const text = readFileSync(path, 'utf8');
  const hold = new Set();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const match = /^(?:ashlrai\/)?([a-z0-9][a-z0-9._-]{0,99})#(\d{1,10})$/i.exec(line);
    if (!match) throw new Error('invalid hold-list entry');
    hold.add(`${match[1]}#${Number(match[2])}`);
  }
  return hold;
}

function atomicWrite(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

let parseJobOutcomeRows = null;
try {
  const mod = await import('../dist/core/queue/job-outcomes.js');
  if (typeof mod.parseJobOutcomeRows === 'function') parseJobOutcomeRows = mod.parseJobOutcomeRows;
} catch { /* missing build is fatal for runQueuegenCycle's import anyway */ }

/** Tail-bounded jobs.jsonl read; a missing file means no outcomes (never a throw). */
function readOutcomeRows(metricsPath, now, windowMs) {
  if (parseJobOutcomeRows === null || !existsSync(metricsPath)) return [];
  const fd = openSync(metricsPath, 'r');
  let text;
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - METRICS_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    text = buffer.toString('utf8');
    if (start > 0) {
      const first = text.indexOf('\n');
      text = first < 0 ? '' : text.slice(first + 1);
    }
  } finally {
    closeSync(fd);
  }
  return parseJobOutcomeRows(text, now, windowMs);
}

async function main() {
  const queueRoot = join(homedir(), '.ashlr-runs', 'queue');
  const flags = {
    '--queue': join(queueRoot, 'router-queue.md'),
    '--hold-file': join(queueRoot, 'hold-list.txt'),
    '--state-file': '',
    '--mirrors-root': join(homedir(), '.ashlr', 'fleet', 'mirrors'),
    '--metrics': join(homedir(), '.ashlr-runs', 'metrics', 'jobs.jsonl'),
  };
  const dryRun = process.argv.includes('--dry-run');
  const args = process.argv.slice(2).filter((arg) => arg !== '--dry-run');
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!(flag in flags) || !args[i + 1] || args[i + 1].startsWith('--')) {
      console.error(`usage: ${USAGE}`);
      return 2;
    }
    flags[flag] = resolve(args[i + 1]);
  }
  flags['--queue'] = resolve(flags['--queue']);
  flags['--hold-file'] = resolve(flags['--hold-file']);
  flags['--state-file'] = resolve(flags['--state-file'] || `${flags['--queue']}.queuegen-state.json`);
  flags['--mirrors-root'] = resolve(flags['--mirrors-root']);
  flags['--metrics'] = resolve(flags['--metrics']);

  const { runQueuegenCycle, normalizeState, QUEUEGEN_PR_WINDOW_MS } =
    await import('../dist/core/drive/queuegen.js');
  const { currentStandingPolicy } = await import('../dist/core/authority/effective-config.js');
  const { signedQueueRepos } = await import('../dist/core/fleet/signed-queue-scope.js');
  const repos = signedQueueRepos(currentStandingPolicy());
  if (!repos.length) {
    console.error('QUEUEGEN_SCOPE_UNAVAILABLE');
    return 0;
  }
  const { readRebaseCoverage } = await import('../dist/cli/fleet-rebase-plan.js');
  const { rebaseWorkState } = await import('../dist/core/fleet/rebase-plan.js');
  const coverage = await readRebaseCoverage(dirname(flags['--queue']), async (path) =>
    readFileSync(path === join(dirname(flags['--queue']), 'router-queue.md') ? flags['--queue'] : path, 'utf8'));

  mkdirSync(dirname(flags['--queue']), { recursive: true, mode: 0o700 });
  let queueEvidence;
  const evidence = () => queueEvidence ??= readQueueIds(flags['--queue']);
  const io = {
    listPullRequests,
    checks: createCheckReader(),
    checkLogTail,
    conflictFiles: (repo, pr) => conflictFiles(flags['--mirrors-root'], repo, pr),
    readQueueIds: () => evidence().ids,
    readActiveFreshnessIds: () => evidence().activeFreshness,
    readRebaseWork: () => rebaseWorkState(coverage.jobs, repos),
    appendQueueLine: (line, repo) => {
      if (!signedQueueRepos(currentStandingPolicy()).includes(repo)) throw new Error('signed scope no longer permits this repo');
      if (dryRun) { console.log(`DRY ${line}`); return; }
      appendFileSync(flags['--queue'], `${line}\n`, { mode: 0o600 });
    },
    readHoldList: () => readHoldList(flags['--hold-file']),
    recentJobOutcomes: () => readOutcomeRows(flags['--metrics'], Date.now(), QUEUEGEN_PR_WINDOW_MS),
    loadState: () => {
      if (!existsSync(flags['--state-file'])) return undefined;
      return normalizeState(JSON.parse(readFileSync(flags['--state-file'], 'utf8')));
    },
    saveState: (state) => { if (!dryRun) atomicWrite(flags['--state-file'], `${JSON.stringify(state)}\n`); },
    log: (line) => console.error(line),
    now: () => Date.now(),
  };
  runQueuegenCycle(io, { repos, freshness: true });
  return 0;
}

// Only run when executed directly (the dispatchd step), never on import.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then((code) => process.exit(code)).catch(() => {
    console.error('QUEUEGEN_ERROR');
    process.exit(1);
  });
}
