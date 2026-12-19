#!/usr/bin/env node
/* global process, console, setTimeout */
// Head blob prefetch for the Fast gate (RQ-CI-FASTGATE-PREFETCH).
//
// The Fast gate checks out a sparse, blob:none partial clone. Every blob it
// later reads (the real-io lane check reads all test/*.test.ts blobs, the
// dependency graph reads changed sources, and "Materialize the full tree"
// writes all of them) is then fetched lazily by object id. GitHub serves those
// id lists slowly: about 7 s in Select affected tests plus 12 s to
// materialize, or about 20 s inside a cold dependency graph update.
//
// `start` fetches the checked-out head commit once at depth 1 with no filter,
// into a separate bare repository under RUNNER_TEMP, in the background while
// the range fetch runs. That is one ordinary packed download. When it lands,
// its object directory is listed in the checkout's alternates, so later reads
// find those blobs locally. `wait` blocks the job until the download finishes
// or a bounded wait runs out.
//
// Nothing here can change a check's result. Git objects are addressed by
// hash, so a blob read from the alternate is the same blob a lazy fetch would
// return. If the prefetch fails, times out or is still running, the alternate
// is simply not there (or not yet complete) and git falls back to the same
// lazy fetch the job used before. A fetch that lands after `wait` gave up may
// still attach; later reads then turn local, with the same bytes. Neither
// `start` nor `wait` ever fails its step.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATUS_SCHEMA = 'ci-prefetch-head.v1';
export const FETCH_TIMEOUT_MS = 120_000;
export const DEFAULT_WAIT_MS = 90_000;
const SHA = /^[0-9a-f]{40}$/;

const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0' });

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() }).trim();
}

function statusPath(dir) {
  return join(dir, 'prefetch-status.json');
}

function writeStatus(dir, status) {
  const tmp = `${statusPath(dir)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ schema: STATUS_SCHEMA, ...status })}\n`);
  renameSync(tmp, statusPath(dir));
}

export function readStatus(dir) {
  try {
    const parsed = JSON.parse(readFileSync(statusPath(dir), 'utf8'));
    return parsed?.schema === STATUS_SCHEMA ? parsed : null;
  } catch {
    return null;
  }
}

/** Absolute path of the checkout's object directory (handles worktrees). */
export function objectsDir(repo) {
  const rel = git(repo, ['rev-parse', '--git-path', 'objects']);
  return isAbsolute(rel) ? rel : resolve(repo, rel);
}

/** List `objects` in the repo's alternates once. Rename keeps the file whole. */
export function attachAlternate(repo, objects) {
  const infoDir = join(objectsDir(repo), 'info');
  mkdirSync(infoDir, { recursive: true });
  const file = join(infoDir, 'alternates');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = current.split('\n').filter((line) => line.trim() !== '');
  if (lines.includes(objects)) return false;
  lines.push(objects);
  const tmp = `${file}.prefetch-tmp`;
  writeFileSync(tmp, `${lines.join('\n')}\n`);
  renameSync(tmp, file);
  return true;
}

/** Foreground body of the background job: fetch, verify, attach, report. */
export function runPrefetch({ repo, dir, head, url, timeoutMs = FETCH_TIMEOUT_MS }) {
  const started = Date.now();
  const finish = (fields) => {
    const status = { ...fields, head, ms: Date.now() - started };
    writeStatus(dir, status);
    return status;
  };
  if (!SHA.test(head ?? '')) return finish({ ok: false, reason: 'head is not a full commit sha' });
  if (!url) return finish({ ok: false, reason: 'no origin url' });
  const fetch = spawnSync('git', [
    '-c', 'protocol.version=2',
    '-c', 'credential.helper=',
    'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--depth=1', url, head,
  ], { cwd: dir, encoding: 'utf8', env: gitEnv(), timeout: timeoutMs, killSignal: 'SIGKILL' });
  if (fetch.error || fetch.status !== 0) {
    const reason = fetch.error?.code === 'ETIMEDOUT'
      ? `fetch timed out after ${timeoutMs} ms`
      : `fetch exited ${fetch.status ?? 'without a status'}: ${(fetch.stderr ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)}`;
    return finish({ ok: false, reason });
  }
  const tree = spawnSync('git', ['cat-file', '-e', `${head}^{tree}`], { cwd: dir, env: gitEnv() });
  if (tree.status !== 0) return finish({ ok: false, reason: 'fetched pack does not hold the head tree' });
  try {
    attachAlternate(repo, resolve(dir, 'objects'));
  } catch (error) {
    return finish({ ok: false, reason: `could not attach the alternate: ${String(error.message).split('\n')[0]}` });
  }
  return finish({ ok: true, reason: 'attached' });
}

/** Init the scratch store and detach the fetch. Never fails the step. */
export function startPrefetch({ repo, dir, node = process.execPath, script = fileURLToPath(import.meta.url) }) {
  let head = '';
  const notStarted = (error) => {
    const reason = `could not start: ${String(error?.message ?? error).split('\n')[0]}`;
    // Best effort: a status lets `wait` return at once instead of at its bound.
    try { writeStatus(dir, { ok: false, head, ms: 0, reason }); } catch { /* wait still ends at its bound */ }
    return { started: false, head, reason };
  };
  try {
    mkdirSync(dir, { recursive: true });
    head = git(repo, ['rev-parse', 'HEAD']);
    const url = git(repo, ['remote', 'get-url', 'origin']);
    git(dir, ['init', '--quiet', '--bare', '.']);
    const log = openSync(join(dir, 'prefetch.log'), 'a');
    const child = spawn(node, [script, 'run', '--repo', repo, '--dir', dir, '--head', head, '--url', url], {
      detached: true,
      stdio: ['ignore', log, log],
      env: gitEnv(),
    });
    child.on('error', (error) => { notStarted(error); });
    child.unref();
    return { started: true, head };
  } catch (error) {
    return notStarted(error);
  }
}

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

/** Wait for the background status. A miss is reported, never fatal. */
export async function waitPrefetch({ dir, maxMs = DEFAULT_WAIT_MS, pollMs = 200 }) {
  const started = Date.now();
  for (;;) {
    const status = readStatus(dir);
    if (status) return { ...status, waitedMs: Date.now() - started, timedOut: false };
    if (Date.now() - started >= maxMs) {
      return { ok: false, reason: `still running after ${maxMs} ms; reads use the lazy fetch until it lands`, waitedMs: Date.now() - started, timedOut: true };
    }
    await sleep(pollMs);
  }
}

function argValue(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [command, ...argv] = process.argv.slice(2);
  const dir = resolve(argValue(argv, '--dir') ?? join(process.env.RUNNER_TEMP ?? '.', 'head-objects'));
  const repo = resolve(argValue(argv, '--repo') ?? process.cwd());
  if (command === 'start') {
    const { started, head, reason } = startPrefetch({ repo, dir });
    console.log(started ? `head blob prefetch started for ${head}` : `head blob prefetch did not start (${reason}); reads fall back to lazy fetch`);
  } else if (command === 'run') {
    try {
      runPrefetch({ repo, dir, head: argValue(argv, '--head'), url: argValue(argv, '--url') });
    } catch (error) {
      try { writeStatus(dir, { ok: false, head: argValue(argv, '--head') ?? '', ms: 0, reason: `prefetch failed: ${String(error.message).split('\n')[0]}` }); } catch { /* wait ends at its bound */ }
    }
  } else if (command === 'wait') {
    const maxMs = Number(argValue(argv, '--max-ms') ?? DEFAULT_WAIT_MS);
    const result = await waitPrefetch({ dir, maxMs: Number.isFinite(maxMs) && maxMs >= 0 ? maxMs : DEFAULT_WAIT_MS });
    console.log(result.ok
      ? `head blobs local (fetch ${result.ms} ms, waited ${result.waitedMs} ms)`
      : `head blob prefetch unavailable (${result.reason}); reads fall back to lazy fetch`);
    console.log(`ci-prefetch-head.timing.v1 ${JSON.stringify({ ok: Boolean(result.ok), fetchMs: result.ms ?? null, waitedMs: result.waitedMs, timedOut: result.timedOut })}`);
    if (!result.ok) console.log(`::notice title=Head blob prefetch::${result.reason}`);
  } else {
    console.error('usage: ci-prefetch-head.mjs start|wait [--dir DIR] [--max-ms MS]');
    process.exitCode = 2;
  }
}
