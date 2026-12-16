#!/usr/bin/env node
/* global AbortController, process, console, URL */
// Runs the tests chosen by ci-fast-select.mjs (RQ-CI-FASTGATE-1). Vitest goes
// through scripts/test-ci.mjs (hermetic HOME, watchdog). Fallback shards still
// select the same tests, but run in one worker pool. Failing files are written for merge-group
// attribution. No reruns: a failure fails the job.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { proveReuse } from './ci-green-reuse.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TEST_FILE_CANDIDATE = /(?:^|[/'"\s(])((?:test|tests|scripts|\.github\/tests|src\/web-ui)\/[^\s>'"():]+\.test\.(?:tsx|ts|mjs))(?::(\d+))?/g;

function normalizeSlashes(line) {
  return line.replace(/\\\\/g, '/').replace(/\\/g, '/');
}

function extractTestLocation(line, knownFiles = []) {
  if (knownFiles.length > 0) {
    const sorted = [...knownFiles].sort((a, b) => b.length - a.length);
    for (const rel of sorted) {
      const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = new RegExp(`(?:^|[/'"\\s(])${escaped}(?::(\\d+))?(?=$|[:'"\\s)])`).exec(line);
      if (m) return { file: rel, line: m[1] ?? '' };
    }
  }
  const matches = [];
  for (let idx = 0; idx < line.length; ) {
    TEST_FILE_CANDIDATE.lastIndex = idx;
    const m = TEST_FILE_CANDIDATE.exec(line);
    if (!m) break;
    const file = m[1];
    const start = m.index + (m[0].length - file.length - (m[2] ? m[2].length + 1 : 0));
    const splitsGithubTests = file.startsWith('tests/') && line.slice(Math.max(0, start - 8), start) === '.github/';
    if (!splitsGithubTests) matches.push({ file, line: m[2] ?? '' });
    idx = start + 1;
  }
  if (matches.length === 0) return null;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    if (existsSync(resolve(REPO_ROOT, matches[i].file))) return matches[i];
  }
  return matches[matches.length - 1];
}

export function failedTestFiles(log, knownFiles = []) {
  const found = new Set();
  let inTapFailure = false;
  let blockIndent = -1;
  for (const raw of stripVTControlCharacters(log).split(/\r?\n/)) {
    const line = normalizeSlashes(raw);
    if (inTapFailure && blockIndent >= 0) {
      const indent = raw.match(/^(\s*)/)[1].length;
      if (raw.trim() === '' || indent > blockIndent) continue;
      blockIndent = -1;
    }
    const vitest = /^\s*(?:FAIL|×|✗)\s+(?:(?:\|[^|]*\||[^\s/|]+)\s+)?((?:test|tests|scripts|\.github\/tests|src\/web-ui)\/[^\s>]+\.test\.(?:tsx|ts|mjs))/.exec(line);
    if (vitest) found.add(vitest[1]);
    if (/^\s*not ok\s+\d+\b/.test(line)) {
      inTapFailure = true;
      blockIndent = -1;
      const inline = extractTestLocation(line, knownFiles);
      if (inline) found.add(inline.file);
      continue;
    }
    if (/^\s*(?:ok\s+\d+\b|1\.\.\d+)/.test(line)) {
      inTapFailure = false;
      blockIndent = -1;
      continue;
    }
    if (inTapFailure) {
      const keyMatch = /^(\s*)(?:error|actual|expected):\s*(.*)$/.exec(raw);
      if (keyMatch && /^[|>][+-]?$/.test(keyMatch[2].trim())) {
        blockIndent = keyMatch[1].length;
      } else if (/^\s*location:\s*/.test(line)) {
        const loc = extractTestLocation(line, knownFiles);
        if (loc) found.add(loc.file);
      } else if (/^\s*\.\.\.\s*$/.test(line)) {
        inTapFailure = false;
        blockIndent = -1;
      }
    }
  }
  return [...found].sort();
}

export function firstFailureLocation(log, knownFiles = []) {
  const lines = stripVTControlCharacters(log).split(/\r?\n/);
  let message = 'affected test failed';
  let file = '';
  let lineNo = '';
  let inTapFailure = false;
  let tapMessage = '';
  let tapHasError = false;
  let tapErrorIndent = -1;
  let tapErrorLines = [];
  const flushTapError = () => {
    if (tapErrorLines.length > 0) {
      tapMessage = tapErrorLines.join(' | ').slice(0, 300);
      tapHasError = true;
      tapErrorLines = [];
    }
    tapErrorIndent = -1;
  };
  const resetTapFailure = (nextMessage = '') => {
    inTapFailure = Boolean(nextMessage);
    tapMessage = nextMessage;
    tapHasError = false;
    tapErrorIndent = -1;
    tapErrorLines = [];
    file = '';
    lineNo = '';
  };
  for (const raw of lines) {
    const line = normalizeSlashes(raw);
    if (inTapFailure && tapErrorIndent >= 0) {
      const indent = raw.match(/^(\s*)/)[1].length;
      if (raw.trim() === '' || indent > tapErrorIndent) {
        const text = raw.trim();
        if (text && tapErrorLines.length < 4) tapErrorLines.push(text);
        continue;
      }
      flushTapError();
    }
    if (!inTapFailure && !file) {
      if (/^\s*(?:FAIL|×|✗)\s+\S/.test(line)) message = line.trim().slice(0, 300);
      if (/AssertionError:/.test(line)) message = line.trim().slice(0, 300);
    }
    if (/^\s*not ok\s+\d+\s*-?\s*(.+)/.test(line)) {
      flushTapError();
      if (file && lineNo) return { file, line: lineNo, message: tapMessage || message };
      resetTapFailure(line.trim().slice(0, 300));
      continue;
    }
    if (/^\s*(?:ok\s+\d+\b|1\.\.\d+)/.test(line)) {
      flushTapError();
      if (inTapFailure && file && lineNo) return { file, line: lineNo, message: tapMessage || message };
      if (inTapFailure) resetTapFailure();
      continue;
    }
    if (inTapFailure) {
      const errMatch = /^(\s*)error:\s*(.*)$/.exec(raw);
      if (errMatch && !tapHasError) {
        const val = errMatch[2].trim();
        if (/^[|>][+-]?$/.test(val)) {
          tapErrorIndent = errMatch[1].length;
          tapErrorLines = [];
        } else if (val) {
          tapMessage = raw.trim().slice(0, 300);
          tapHasError = true;
        }
      } else if (/^\s*location:\s*/.test(line)) {
        const loc = extractTestLocation(line, knownFiles);
        if (loc && loc.line && !file) {
          file = loc.file;
          lineNo = loc.line;
        }
      } else if (/^\s*\.\.\.\s*$/.test(line)) {
        flushTapError();
        if (file && lineNo) return { file, line: lineNo, message: tapMessage || message };
        resetTapFailure();
      }
      continue;
    }
    if (/^\s*location:\s*/.test(line)) continue;
    const at = extractTestLocation(line, knownFiles);
    if (at && at.line && !file) {
      file = at.file;
      lineNo = at.line;
    }
  }
  flushTapError();
  if (!file || !lineNo) return null;
  return { file, line: lineNo, message: inTapFailure ? (tapMessage || message) : message };
}

export function tapFailureSummary(log) {
  const out = [];
  let inTapFailure = false;
  let blockIndent = -1;
  let blockLines = 0;
  for (const raw of stripVTControlCharacters(log).split(/\r?\n/)) {
    if (inTapFailure && blockIndent >= 0) {
      const indent = raw.match(/^(\s*)/)[1].length;
      if (raw.trim() === '' || indent > blockIndent) {
        if (raw.trim() && blockLines < 6) {
          out.push(raw.trimEnd());
          blockLines += 1;
        }
        continue;
      }
      blockIndent = -1;
      blockLines = 0;
    }
    if (/^\s*not ok\s+\d+\b/.test(raw)) {
      inTapFailure = true;
      blockIndent = -1;
      blockLines = 0;
      out.push(raw.trimEnd());
      continue;
    }
    if (/^\s*(?:ok\s+\d+\b|1\.\.\d+)/.test(raw)) {
      inTapFailure = false;
      blockIndent = -1;
      continue;
    }
    if (inTapFailure) {
      const keyMatch = /^(\s*)(location|error|code|failureType|actual|expected):\s*(.*)$/.exec(raw);
      if (keyMatch) {
        out.push(raw.trimEnd());
        if (keyMatch[2] === 'error' && /^[|>][+-]?$/.test(keyMatch[3].trim())) {
          blockIndent = keyMatch[1].length;
          blockLines = 0;
        }
      } else if (/^\s*\.\.\.\s*$/.test(raw)) {
        inTapFailure = false;
        blockIndent = -1;
      }
    }
  }
  if (out.length === 0) return '';
  return out.slice(0, FAILURE_LOG_LINES).join('\n').slice(0, FAILURE_LOG_CHARS);
}

export function failureAnnotation(failure) {
  const text = failure.message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::error file=${failure.file},line=${failure.line}::${text}`;
}

// Fallback shards run at once. Each one must take a share of the machine,
// not all of it: three shards at full width is 12 forks on a 4-vCPU runner,
// and suites that pass alone then hit the 5000 ms timeout.
export function shardWorkers(cpus, shards) {
  return Math.max(1, Math.floor(cpus / Math.max(1, shards)));
}

const BAIL = '--bail=1';
const FAILURE_LOG_LINES = 200;
const FAILURE_LOG_CHARS = 64 * 1024;

function withBail(args) {
  if (args[0] !== 'scripts/test-ci.mjs' || args.includes(BAIL)) return args;
  return [args[0], BAIL, ...args.slice(1)];
}

export function runEnv(baseEnv = process.env, platform = process.platform) {
  if (platform === 'win32' && !baseEnv.ASHLR_VITEST_TEST_TIMEOUT_MS) {
    return { ...baseEnv, ASHLR_VITEST_TEST_TIMEOUT_MS: '30000' };
  }
  return baseEnv;
}

export function run(command, args, signal) {
  return new Promise((done) => {
    let log = '';
    let settled = false;
    const child = spawn(command, args, { env: runEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (result) => { if (!settled) { settled = true; done(result); } };
    const stop = () => { child.kill('SIGTERM'); };
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    const take = (stream, sink) => stream.on('data', (chunk) => { log += chunk; sink.write(chunk); });
    take(child.stdout, process.stdout);
    take(child.stderr, process.stderr);
    child.on('error', (error) => finish({ code: 1, log: `${log}\nspawn error: ${error.message}` }));
    child.on('close', (code) => finish({ code: code ?? 1, log }));
  });
}

function runQuiet(command, args, signal) {
  return new Promise((done) => {
    let log = '';
    let settled = false;
    const child = spawn(command, args, { env: runEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (result) => { if (!settled) { settled = true; done(result); } };
    const stop = () => { child.kill('SIGTERM'); };
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });
    child.on('error', (error) => finish({ code: 1, log: `${log}\nspawn error: ${error.message}` }));
    child.on('close', (code) => finish({ code: code ?? 1, log }));
  });
}

export async function settleJobs(jobs, runJob = run) {
  const controller = new AbortController();
  return Promise.all(jobs.map((job) => runJob(job.command, job.args, controller.signal).then((result) => {
    if (result.code !== 0) controller.abort();
    return result;
  })));
}

function reusedPriorGreen() {
  const receipt = process.env.CI_GREEN_RECEIPT;
  const hash = process.env.CI_GREEN_HASH;
  const job = process.env.CI_GREEN_JOB;
  if (!receipt || !hash || !job) return false;
  try {
    return proveReuse(readFileSync(receipt, 'utf8'), job, hash);
  } catch {
    return false;
  }
}

export function parseShardSpec(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const match = /^(\d+)\/(\d+)$/.exec(String(raw).trim());
  if (!match) {
    throw new Error(`Invalid CI_SHARD ${JSON.stringify(raw)}; expected <index>/<total>`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`Invalid CI_SHARD ${JSON.stringify(raw)}; index must be within 1..total`);
  }
  return { index, total };
}

function partitionFiles(files, shard) {
  const sorted = [...(files ?? [])].sort();
  if (!shard || shard.total === 1) return sorted;
  return sorted.filter((_, idx) => (idx % shard.total) === (shard.index - 1));
}

export function shardPlan(plan, shardSpec) {
  const shard = typeof shardSpec === 'string' || shardSpec == null
    ? parseShardSpec(shardSpec)
    : shardSpec;
  if (!shard || shard.total === 1) return plan;
  if (plan.mode === 'fallback') {
    const flat = (plan.shards ?? []).flat();
    const slice = partitionFiles(flat, shard);
    return {
      ...plan,
      tests: slice,
      shards: slice.length > 0 ? [slice] : [],
      web: partitionFiles(plan.web, shard),
      node: partitionFiles(plan.node, shard),
    };
  }
  return {
    ...plan,
    tests: partitionFiles(plan.tests, shard),
    web: partitionFiles(plan.web, shard),
    node: partitionFiles(plan.node, shard),
  };
}

export function commandsFor(plan, cpus = availableParallelism(), shardSpec = null) {
  const effectivePlan = shardPlan(plan, shardSpec);
  const jobs = [];
  if (effectivePlan.mode === 'fallback') {
    const live = (effectivePlan.shards ?? []).filter((shard) => shard.length);
    if (live.length > 0) {
      // Share startup/transforms and let the runner dynamically assign the
      // remaining files. Preserve the selected files and the old aggregate
      // worker budget, except when the old floor would oversubscribe vCPUs.
      const workers = Math.max(1, Math.min(cpus, shardWorkers(cpus, live.length) * live.length));
      jobs.push({ command: process.execPath, args: withBail(['scripts/test-ci.mjs', `--maxWorkers=${workers}`, ...live.flat()]) });
    }
  } else if (effectivePlan.tests?.length) {
    jobs.push({ command: process.execPath, args: withBail(['scripts/test-ci.mjs', ...effectivePlan.tests]) });
  }
  if (effectivePlan.web?.length) {
    jobs.push({ command: process.execPath, args: withBail(['scripts/test-ci.mjs', '--config', 'vitest.config.web.ts', ...effectivePlan.web]) });
  }
  if (effectivePlan.node?.length) jobs.push({ command: process.execPath, args: ['--test', ...effectivePlan.node] });
  return jobs;
}

export async function main(planPath, outPath, shardSpec = process.env.CI_SHARD) {
  // Duplicate test names (MAS-31): check-test-names only ran in the full suite,
  // so #14349's it.each titles that collide under %j merged and broke master.
  // Run it here, where node_modules (typescript) exists; about 10 s locally.
  {
    const names = spawnSync(process.execPath, [resolve(REPO_ROOT, 'scripts/check-test-names.mjs')], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (names.status !== 0) {
      console.error('check-test-names failed in the Fast gate:\n' + ((names.stdout ?? '') + (names.stderr ?? '')).trimEnd());
      writeFileSync(outPath, JSON.stringify({ failed: [], ok: false, checkTestNames: false }, null, 2));
      return 1;
    }
    console.log('check-test-names ok');
  }
  // macOS-only test fixture traps (failure library): tmpdir fixtures that reach
  // private-storage checks, child_process mocks that swallow the darwin host
  // probes, and vi.waitFor budgets of 1 s or less. Baseline-known findings pass.
  {
    const mac = spawnSync(process.execPath, [resolve(REPO_ROOT, 'scripts/check-mac-test-fixtures.mjs')], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (mac.status !== 0) {
      console.error('check-mac-test-fixtures failed in the Fast gate:\n' + ((mac.stdout ?? '') + (mac.stderr ?? '')).trimEnd());
      writeFileSync(outPath, JSON.stringify({ failed: [], ok: false, checkMacTestFixtures: false }, null, 2));
      return 1;
    }
    console.log('check-mac-test-fixtures ok');
  }
  if (reusedPriorGreen()) {
    writeFileSync(outPath, JSON.stringify({ failed: [], ok: true, reused: true }, null, 2));
    console.log('reused a prior green affected-test result');
    return 0;
  }
  const shard = parseShardSpec(shardSpec);
  const rawPlan = JSON.parse(readFileSync(planPath, 'utf8'));
  const plan = shardPlan(rawPlan, shard);
  const bail = process.env.CI_FAST_BAIL === '1';
  const jobs = commandsFor(plan);
  if (jobs.length === 0 && shard) {
    writeFileSync(outPath, JSON.stringify({ failed: [], ok: true, shard: `${shard.index}/${shard.total}` }, null, 2));
    console.log(`fast-gate shard ${shard.index}/${shard.total}: 0 files assigned (covered by peer shards)`);
    return 0;
  }
  const results = [];
  if (bail) {
    results.push(...await settleJobs(jobs, runQuiet));
  } else {
    results.push(...await settleJobs(jobs));
  }
  const log = results.map((result) => result.log).join('\n');
  const knownFiles = [...(plan.tests ?? []), ...(plan.web ?? []), ...(plan.node ?? [])];
  const failed = failedTestFiles(log, knownFiles);
  const bad = results.some((result) => result.code !== 0);
  writeFileSync(outPath, JSON.stringify({ failed, ok: !bad }, null, 2));
  if (bad) {
    if (bail) {
      const failedResult = results.find((result) => result.code !== 0) ?? results.at(-1);
      const lastLog = failedResult.log;
      const tapSummary = tapFailureSummary(lastLog);
      if (tapSummary) console.error(tapSummary);
      const tail = lastLog.trimEnd().split('\n').slice(-FAILURE_LOG_LINES).join('\n').slice(-FAILURE_LOG_CHARS);
      if (tail) console.error(tail);
      const located = firstFailureLocation(log, knownFiles);
      console.error(located ? failureAnnotation(located) : '::error::affected test failed');
    }
    console.error(`fast-gate tests failed${failed.length ? `: ${failed.join(', ')}` : ' (no file name parsed)'}`);
    return 1;
  }
  console.log(`fast-gate tests passed: ${plan.tests.length} vitest + ${(plan.web ?? []).length} web + ${plan.node.length} node files`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.env.RUNNER_TEMP ?? '.';
  process.exitCode = await main(resolve(dir, 'fast-gate-plan.json'), resolve(dir, 'fast-gate-failures.json'));
}
