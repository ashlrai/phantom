#!/usr/bin/env node
/** Run an exhaustive four-way local partition with two bounded workers.
 * Explicit selectors reuse the same general and isolated membership in CI.
 * Each test-ci wrapper owns a private HOME and its Vitest process tree. Keep
 * at most two shards active, each with one worker, so real-I/O fixtures do not
 * contend with two other local shards for their bounded startup windows.
 *
 * `--workers=N` instead splits the general files into N shards balanced by the
 * measured per-file durations in test/helpers/test-durations.json and runs all
 * N at once (one worker each), then the isolated cases two at a time.
 */
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { assertExactFilters, parseInventory, planShards, readDurations } from './test-shard-plan.mjs';

const runner = fileURLToPath(new URL('./test-ci.mjs', import.meta.url));
const shards = [1, 2, 3, 4];
const args = process.argv.slice(2);
const generalSelector = args.length === 1 ? /^--general-shard=([1-4])\/4$/.exec(args[0]) : null;
const isolatedOnly = args.length === 1 && args[0] === '--isolated-only';
// MAC-ISO-SPLIT: --isolated-shard=N/2 runs one balanced half of the isolated
// cases (complete Mac set split across two macOS runners). Report names keep
// the full-set index, so the two shards together write isolated-01..14 once.
// --isolated-shard=3/3 runs the POSIX isolated cases (no macOS dependency) on a
// hosted Linux runner beside the two macOS halves.
const isolatedShardSelector = args.length === 1 ? /^--isolated-shard=(?:([12])\/2|(3)\/3)$/.exec(args[0]) : null;
const isolatedShard = isolatedShardSelector ? Number(isolatedShardSelector[1] ?? isolatedShardSelector[2]) : null;
const workersSelector = args.length === 1 ? /^--workers=([1-8])$/.exec(args[0]) : null;
// Hosted qualification: --linux-shard=N/12 runs one duration-balanced twelfth of
// the complete general inventory on Linux; --darwin-shard=N/4 runs one balanced
// quarter of the macOS-specific general files (test/config/darwin-lane-membership.mjs).
const linuxShardSelector = args.length === 1 ? /^--linux-shard=([1-9]|1[0-2])\/12$/.exec(args[0]) : null;
const darwinShardSelector = args.length === 1 ? /^--darwin-shard=([1-4])\/4$/.exec(args[0]) : null;
const hostedPlan = linuxShardSelector ? { kind: 'linux', shard: Number(linuxShardSelector[1]), count: 12 }
  : darwinShardSelector ? { kind: 'darwin', shard: Number(darwinShardSelector[1]), count: 4 } : null;
if (args.length > 0 && !generalSelector && !isolatedOnly && !isolatedShardSelector && !workersSelector && !hostedPlan) {
  console.error('Usage: test-ci-sharded.mjs [--general-shard=N/4 | --linux-shard=N/12 | --darwin-shard=N/4 | --isolated-only | --isolated-shard=N/2 | --isolated-shard=3/3 | --workers=W] (N=1..4, W=1..8)');
  process.exit(2);
}
const selectedShard = generalSelector ? Number(generalSelector[1]) : hostedPlan ? hostedPlan.shard : null;
const balancedWorkers = workersSelector ? Number(workersSelector[1]) : null;
// Hosted CI may run the isolated suites two at a time. They mostly wait on real
// child processes, so a pair fits one runner, and each suite still gets its own
// home and single worker with every bounded deadline unchanged. Locally they
// stay serial unless asked or balanced over four or more workers; any other
// value is refused.
const isolatedConcurrencyInput = process.env.ASHLR_TEST_CI_ISOLATED_CONCURRENCY ??
  (balancedWorkers !== null && balancedWorkers >= 4 ? '2' : '1');
if (isolatedConcurrencyInput !== '1' && isolatedConcurrencyInput !== '2') {
  console.error('ASHLR_TEST_CI_ISOLATED_CONCURRENCY must be 1 or 2.');
  process.exit(2);
}
const isolatedConcurrency = Number(isolatedConcurrencyInput);
const reportInput = process.env.ASHLR_TEST_CI_REPORT_DIRECTORY;
let reportDirectory = null;
let temporaryReports = false;
if (reportInput !== undefined) {
  try {
    if (!isAbsolute(reportInput) || realpathSync(reportInput) !== reportInput || typeof process.getuid !== 'function') {
      throw new Error('invalid report directory');
    }
    const before = lstatSync(reportInput);
    if (!before.isDirectory() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o7777) !== 0o700 || readdirSync(reportInput).length !== 0) {
      throw new Error('invalid report directory');
    }
    const after = lstatSync(reportInput);
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino ||
      before.uid !== after.uid || before.mode !== after.mode || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs || realpathSync(reportInput) !== reportInput) {
      throw new Error('changed report directory');
    }
    reportDirectory = reportInput;
  } catch {
    console.error('Report directory must be empty, canonical, owned, and private (0700) on POSIX.');
    process.exit(2);
  }
}
if (reportDirectory === null) {
  reportDirectory = mkdtempSync(join(tmpdir(), 'ashlr-shard-reports-'));
  temporaryReports = true;
}
function reportArgs(name) {
  return [
    '--reporter=default', '--reporter=json', `--outputFile.json=${join(reportDirectory, name)}`,
  ];
}
// Vitest 4 inline project caps override the root --maxWorkers value. Its
// forwarded fileParallelism override forces each project's workers to one,
// preserving this local runner's intended concurrency in both test lanes.
// These suites exercise real Git, sandbox, ledger, and foreground CLI work with
// bounded deadlines. Running them beside two other real-I/O shards can consume
// those deadlines without testing the behavior the cases are meant to prove.
const isolatedSuites = [
  'test/m342.dispatch-production-ledger.test.ts',
  // Preserve all 200 real journal commits and their deadline without a competing
  // local shard consuming the same filesystem/ACL process capacity.
  'test/m395.effect-terminal-retention.test.ts',
  'test/m446.external-skill-git-capture.test.ts',
  'test/resource-engineering-setup-acceptance.test.ts',
  'test/resource-engineering-supervisor-acceptance.test.ts',
  // Keep all admission/replay/expiry cases and their real Git/delivery work in
  // one isolated local home, preserving every existing bounded deadline.
  'test/resource-engineering-supervisor-admission-acceptance.test.ts',
  // Preserve bounded HTTP admission checks without a competing local shard's
  // Git and private-store filesystem work consuming the request deadlines.
  'test/resource-console-engineering-acceptance.test.ts',
  'test/universe-firm-engineering-control.test.ts',
  // The same real evaluator/Git/delivery recovery path has bounded allowances;
  // preserve all cases without a competing local real-I/O shard.
  'test/universe-engineering-handoff-recovery.test.ts',
  // A concurrent local full run failed a bounded campaign trial; the isolated
  // whole file passed. Retain all 17 cases and deadlines in one fresh home.
  'test/universe-campaign-integration.test.ts',
  // Preserve all successor quota, delivery, accounting and restart cases with
  // their original finite budgets in one fresh home after competing shards.
  'test/resource-engineering-successor-acceptance.test.ts',
  // A concurrent full run withheld delivery; the standalone whole file passed.
  // Retain all 12 supervision cases and deadlines without competing workers.
  'test/universe-supervision-integration.test.ts',
];
const isolatedAcceptance = 'test/universe-hub-marker-campaign.test.ts';
const exclusions = [...isolatedSuites, isolatedAcceptance].map((file) => `--exclude=${file}`);
const isolatedCases = [
  ...isolatedSuites.map((file) => ({ file, label: file })),
  { file: isolatedAcceptance, filter: 'automatic seed measurement: false', label: 'campaign false' },
  { file: isolatedAcceptance, filter: 'automatic seed measurement: true', label: 'campaign true' },
];
// MAC-ISO-SPLIT: shard of each isolated case for --isolated-shard=N/2.
// Balanced by mean wall seconds of each case in six complete Mac isolated jobs
// (runs 49654857056, 49744853282, 49766895181, 49779399961, 49790528167,
// 49800263332; start-to-exit log lines, two cases at a time):
//   setup acceptance 514, successor 211, firm control 186, supervisor admission 170,
//   campaign false 145, m342 ledger 130, supervisor 123, console 114,
//   campaign true 83, handoff recovery 82, supervision 80, campaign integration 79,
//   m446 69, m395 34 (total 2020 s).
// ISO-LINUX (Dec 16 2026): m342, m446 and m395 have no macOS dependency and run
// as shard 3 on hosted Linux. The eleven macOS cases split exactly by the means
// above: shard 1 = 514+186+114+79 = 893 s, shard 2 = 211+170+145+123+83+82+80 = 894 s.
const isolatedShardOf = {
  'test/resource-engineering-setup-acceptance.test.ts': 1,
  'test/universe-firm-engineering-control.test.ts': 1,
  'test/resource-console-engineering-acceptance.test.ts': 1,
  'test/universe-campaign-integration.test.ts': 1,
  'test/resource-engineering-successor-acceptance.test.ts': 2,
  'test/resource-engineering-supervisor-admission-acceptance.test.ts': 2,
  'campaign false': 2,
  'test/resource-engineering-supervisor-acceptance.test.ts': 2,
  'campaign true': 2,
  'test/universe-engineering-handoff-recovery.test.ts': 2,
  'test/universe-supervision-integration.test.ts': 2,
  'test/m342.dispatch-production-ledger.test.ts': 3,
  'test/m446.external-skill-git-capture.test.ts': 3,
  'test/m395.effect-terminal-retention.test.ts': 3,
};
function isolatedShardMembers(shard) {
  const members = new Set();
  const load = { 1: 0, 2: 0, 3: 0 };
  isolatedCases.forEach(({ label }, index) => {
    let target = isolatedShardOf[label];
    if (target === undefined) target = load[1] <= load[2] ? 1 : 2;
    load[target]++;
    if (target === shard) members.add(index);
  });
  return members;
}

// Measured macOS seconds per isolated case (hosted run 39088914496, 10-18).
// The paired acceptance pool starts longest first; the capacity ledger runs
// afterward without a competing consumer.
const isolatedSeconds = {
  'test/resource-engineering-setup-acceptance.test.ts': 473,
  'test/resource-engineering-successor-acceptance.test.ts': 172,
  'test/universe-firm-engineering-control.test.ts': 157,
  'test/resource-engineering-supervisor-admission-acceptance.test.ts': 133,
  'test/m342.dispatch-production-ledger.test.ts': 106,
  'campaign false': 100,
  'test/resource-engineering-supervisor-acceptance.test.ts': 98,
  'test/resource-console-engineering-acceptance.test.ts': 82,
  'test/universe-engineering-handoff-recovery.test.ts': 67,
  'test/universe-campaign-integration.test.ts': 64,
  'test/universe-supervision-integration.test.ts': 63,
  'campaign true': 60,
  'test/m446.external-skill-git-capture.test.ts': 45,
  'test/m395.effect-terminal-retention.test.ts': 29,
};
// Existing real-I/O acceptance phases describe work within a long-running case;
// enable them without changing the wrapper's child-output idle deadline. Keep
// explicit caller choices, including empty values, and leave the parent alone.
// Acceptance elapsed summaries are buffered until fixture cleanup settles.
const childEnvironment = {
  ...process.env,
  ASHLR_ENGINEERING_SETUP_PHASE_TIMING: process.env.ASHLR_ENGINEERING_SETUP_PHASE_TIMING ?? '1',
  ASHLR_ENGINEERING_SUCCESSOR_PHASE_TIMING: process.env.ASHLR_ENGINEERING_SUCCESSOR_PHASE_TIMING ?? '1',
  ASHLR_ENGINEERING_ADMISSION_PHASE_TIMING: process.env.ASHLR_ENGINEERING_ADMISSION_PHASE_TIMING ?? '1',
  ASHLR_ACCEPTANCE_PHASE_TIMING: process.env.ASHLR_ACCEPTANCE_PHASE_TIMING ?? '1',
};
// Isolated acceptance and balanced shards never use the calibration sequencer.
const isolatedEnvironment = { ...childEnvironment };
delete isolatedEnvironment.ASHLR_TEST_CI_WEIGHTED_PARTITION;
delete isolatedEnvironment.ASHLR_TEST_CI_WEIGHTED_HINTS;
const children = new Map();
let stopping = false;
let failure = 0;

function stopOthers(except) {
  if (stopping) return;
  stopping = true;
  for (const [key, child] of children) {
    if (key !== except && child.exitCode === null && !child.killed) child.kill('SIGTERM');
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    failure ||= signal === 'SIGINT' ? 130 : 143;
    stopOthers();
  });
}

/** Run one test-ci wrapper and retain failures while other work continues. */
function launch(key, startLabel, endLabel, runnerArgs, env) { return new Promise((resolve) => {
  const child = spawn(process.execPath, [runner, ...runnerArgs], { cwd: process.cwd(), env, stdio: 'inherit' });
  children.set(key, child);
  console.error(`[test-ci:sharded] started ${startLabel} (pid ${child.pid ?? 'unavailable'})`);
  let settled = false;
  const finish = (code, detail) => {
    if (settled) return;
    settled = true;
    console.error(`[test-ci:sharded] ${endLabel} ${detail}`);
    if (code !== 0 && !failure) {
      failure = code;
    }
    resolve(code);
  };
  child.once('error', (error) => finish(1, `failed to start: ${error.message}`));
  child.once('exit', (code, signal) => finish(code ?? 1, signal ? `exited via ${signal}` : `exited ${code}`));
}); }

/** Drain `order` with `concurrency` consumers unless interrupted. */
async function runPool(order, concurrency, run) {
  const queue = [...order];
  const consume = async () => {
    while (queue.length && !stopping) await run(queue.shift());
  };
  await Promise.all(Array.from({ length: concurrency }, consume));
}

/** Every general file Vitest collects, from the live config rather than a glob copy. */
function collectInventory() {
  const scratch = mkdtempSync(join(tmpdir(), 'ashlr-test-ci-list-'));
  try {
    const output = join(scratch, 'list.json');
    const listed = spawnSync(process.execPath, [join(process.cwd(), 'node_modules', 'vitest', 'vitest.mjs'), 'list',
      '--filesOnly', `--json=${output}`], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 180_000,
      env: { ...isolatedEnvironment, HOME: scratch, USERPROFILE: scratch, ASHLR_HOME: join(scratch, '.ashlr') },
    });
    if (listed.status !== 0) throw new Error(`vitest list failed: ${listed.error?.message ?? listed.stderr.trim().slice(-500)}`);
    return parseInventory(JSON.parse(readFileSync(output, 'utf8')), process.cwd());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

let generalLaunches;
if (hostedPlan !== null) {
  try {
    const collected = collectInventory();
    const isolatedFiles = new Set([...isolatedSuites, isolatedAcceptance]);
    const general = collected.filter((file) => !isolatedFiles.has(file));
    assertExactFilters(general, collected);
    // Each general file runs on exactly one host: macOS-specific files on Mac,
    // every other general file on Linux.
    const { DARWIN_TEST_FILES } = await import(new URL('../test/config/darwin-lane-membership.mjs', import.meta.url).href);
    const darwin = new Set(DARWIN_TEST_FILES);
    if (general.filter((file) => darwin.has(file)).length !== darwin.size) throw new Error('darwin list names files outside the general inventory');
    const selected = general.filter((file) => darwin.has(file) === (hostedPlan.kind === 'darwin'));
    const plan = planShards(selected, readDurations(), hostedPlan.count);
    const { files, estimatedMs } = plan.shards[hostedPlan.shard - 1];
    console.error(`[test-ci:sharded] ${hostedPlan.kind} shard ${hostedPlan.shard}/${hostedPlan.count}: ${files.length} of ${selected.length} files ~${Math.round(estimatedMs / 1000)}s`);
    generalLaunches = [{ shard: hostedPlan.shard, files, report: `${hostedPlan.kind === 'linux' ? 'general' : 'darwin'}-${hostedPlan.shard}-of-${hostedPlan.count}.json` }];
  } catch (error) {
    console.error(`[test-ci:sharded] cannot plan hosted shard: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
} else if (balancedWorkers !== null) {
  let plan;
  try {
    const collected = collectInventory();
    const isolatedFiles = new Set([...isolatedSuites, isolatedAcceptance]);
    const general = collected.filter((file) => !isolatedFiles.has(file));
    assertExactFilters(general, collected);
    plan = planShards(general, readDurations(), balancedWorkers);
  } catch (error) {
    console.error(`[test-ci:sharded] cannot plan balanced shards: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const estimates = plan.shards.map(({ files, estimatedMs }) => `${files.length} files ~${Math.round(estimatedMs / 1000)}s`);
  console.error(`[test-ci:sharded] balanced ${balancedWorkers} shards by measured duration: ${estimates.join(' | ')}` +
    (plan.unmeasured.length ? `; ${plan.unmeasured.length} unmeasured files estimated at ${plan.estimateMs}ms` : ''));
  // Every balanced shard gets its own slot, so all of them start together.
  generalLaunches = plan.shards.map(({ files }, index) => ({ shard: index + 1, files }));
} else {
  // Four smaller deterministic partitions aim to reduce the indivisible final tail.
  // Keep exactly two single-worker wrappers active; every general file still runs
  // once and all isolated suites retain their separate serial homes.
  generalLaunches = (isolatedOnly || isolatedShard !== null ? [] : selectedShard === null ? shards : [selectedShard])
    .map((shard) => ({ shard, files: null })).reverse();
}

// A full local run keeps two single-worker shards active. A selected shard runs
// alone on its machine, so it may use up to three workers (a hosted macos-15
// runner has three cores); the wrapper's memory policy still lowers that to what
// the host can hold, and the real-I/O project keeps its own two-worker cap.
// Physical CPU timing checks run in the serial-cpu project with no co-tenant.
// A hosted Linux runner has four cores and 16 GB, so a Linux shard may use four.
const selectedWorkers = hostedPlan?.kind === 'linux' ? '4' : '3';
const shardWorkerArgs = selectedShard === null
  ? ['--maxWorkers=1', '--fileParallelism=false'] : [`--maxWorkers=${selectedWorkers}`];
const shardEnvironment = balancedWorkers !== null ? isolatedEnvironment : selectedShard === null
  ? childEnvironment : { ...childEnvironment, ASHLR_VITEST_UNIT_MAX_WORKERS: selectedWorkers };
const shardCount = hostedPlan?.count ?? balancedWorkers ?? shards.length;
const codes = [];
const failedReports = [];
const runGeneral = async ({ shard, files, report: fixedReport }) => {
  const selector = files === null ? [`--shard=${shard}/${shardCount}`] : files;
  const report = fixedReport ?? (files === null ? `general-${shard}-of-4.json` : `balanced-${shard}-of-${shardCount}.json`);
  codes[shard - 1] = await launch(shard, `${shard}/${shardCount}`, `${shard}/${shardCount}`,
    [...selector, ...shardWorkerArgs, '--bail=0', ...exclusions, ...reportArgs(report)], shardEnvironment);
  if (codes[shard - 1] !== 0) failedReports.push(report);
};
await runPool(generalLaunches, balancedWorkers ?? 2, runGeneral);
const expectedShards = generalLaunches.map(({ shard }) => shard);
if (stopping || (!isolatedOnly && isolatedShard === null && !expectedShards.every((shard) => codes[shard - 1] !== undefined))) {
  process.exitCode = failure || 1;
  console.error(`[test-ci:sharded] FAIL (${codes.join(', ')})`);
} else if (selectedShard !== null) {
  process.exitCode = failure;
  console.error(`[test-ci:sharded] ${failure ? 'FAIL' : 'PASS'} (${hostedPlan?.kind ?? 'general'} ${selectedShard}/${shardCount})`);
} else {
  // Run slow real-I/O suites after the shards with no competing test workers.
  // Each gets a fresh home. The campaign's two cases also get separate homes
  // so one case's process state cannot exhaust the next delivery.
  const isolatedCodes = [];
  const runIsolated = async (index) => {
    const { file, filter, label } = isolatedCases[index];
    isolatedCodes[index] = await launch(`isolated-${label}`, `isolated acceptance ${label}`, `isolated ${label}`,
      [file, ...(filter ? ['-t', filter] : []), '--maxWorkers=1', '--fileParallelism=false', '--bail=0',
        ...reportArgs(`isolated-${String(index + 1).padStart(2, '0')}.json`)], isolatedEnvironment);
    if (isolatedCodes[index] !== 0) failedReports.push(`isolated-${String(index + 1).padStart(2, '0')}.json`);
  };
  const shardMembers = isolatedShard === null ? null : isolatedShardMembers(isolatedShard);
  const order = isolatedCases.map((_, index) => index).filter((index) => shardMembers === null || shardMembers.has(index));
  if (isolatedConcurrency > 1) {
    const seconds = ({ file, label }) => isolatedSeconds[label === file ? file : label] ?? 0;
    order.sort((a, b) => seconds(isolatedCases[b]) - seconds(isolatedCases[a]) || a - b);
  }
  // Retiring 2,048 real receipt generations must not compete with an acceptance
  // fixture for filesystem/ACL capacity. Preserve its original report and bounds;
  // serial mode is already exclusive and keeps its existing order.
  const capacityLedger = isolatedConcurrency > 1
    ? isolatedCases.findIndex(({ file }) => file === 'test/m342.dispatch-production-ledger.test.ts') : -1;
  await runPool(order.filter((index) => index !== capacityLedger), isolatedConcurrency, runIsolated);
  if (capacityLedger !== -1 && !stopping && order.includes(capacityLedger)) await runIsolated(capacityLedger);
  const launched = isolatedCodes.filter((code) => code !== undefined);
  process.exitCode = failure || (launched.length === order.length ? 0 : 1);
  const prefix = isolatedOnly || isolatedShard !== null ? '' : `${codes.join(', ')}, `;
  console.error(`[test-ci:sharded] ${process.exitCode === 0 ? 'PASS' : 'FAIL'} (${prefix}isolated ${launched.join(', ')})`);
}

// Vitest's JSON report contains every failed assertion, including collection errors.
if (failure) {
  console.error('[test-ci:sharded] Failure summary:');
  for (const name of failedReports.sort()) {
    try {
      const report = JSON.parse(readFileSync(join(reportDirectory, name), 'utf8'));
      for (const suite of report.testResults ?? []) {
        const failed = (suite.assertionResults ?? []).filter((test) => test.status === 'failed');
        for (const test of failed) {
          const message = test.failureMessages?.[0] ?? 'No error details';
          console.error(`  ${suite.name} | ${test.fullName ?? test.title} | ${String(message).split(/\r?\n/)[0]}`);
        }
        if (!failed.length && suite.status === 'failed') {
          console.error(`  ${suite.name} | (suite) | ${String(suite.message || 'No error details').split(/\r?\n/)[0]}`);
        }
      }
    } catch {
      console.error(`  ${name} | (report) | Could not read failure details`);
    }
  }
}
if (temporaryReports) rmSync(reportDirectory, { recursive: true, force: true });
