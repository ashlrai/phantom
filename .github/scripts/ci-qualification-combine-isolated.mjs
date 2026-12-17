/* global process, console */
// MAC-ISO-SPLIT: rebuild the mac-isolated qualification lane from the two
// isolated shard lanes (mac-isolated-1, mac-isolated-2 on macOS; mac-isolated-3, the
// POSIX cases, on hosted Linux). The combined lane.json
// and reports are exactly what the unsplit mac-isolated job produced: role
// mac-isolated, reports isolated-01..14 in order, each shard lane bound to the
// same source and run. Fails closed on any missing, duplicate or mismatched part.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeReport, reportNames } from './ci-qualification-lane.mjs';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

// The POSIX shard runs on Linux, so its report names that runner's checkout
// (/home/runner/work/<repo>/<repo>) rather than this macOS one. Accept exactly
// one absolute checkout root per report, with the same repository directory
// name as this checkout, and validate the report against it.
export function producerRoot(raw, root) {
  const names = Array.isArray(raw?.testResults) ? raw.testResults.map((module) => module?.name) : [];
  if (names.length && names.every((name) => typeof name === 'string' && name.startsWith(root + '/'))) return root;
  const first = typeof names[0] === 'string' ? names[0] : '';
  const at = first.indexOf('/test/');
  const candidate = at > 0 ? first.slice(0, at) : '';
  assert.ok(candidate.startsWith('/') && basename(candidate) === basename(root), 'report checkout root differs');
  assert.ok(names.every((name) => typeof name === 'string' && name.startsWith(candidate + '/test/')), 'report names more than one checkout root');
  return candidate;
}

export function combineIsolatedShards({ parts, root, parent }) {
  assert.equal(parts.length, 3, 'three isolated shard lanes required');
  const lanes = parts.map((dir, i) => {
    const lane = readJson(join(dir, 'lane.json'));
    assert.equal(lane.schemaVersion, 1, 'lane schema differs');
    assert.equal(lane.role, 'mac-isolated-' + (i + 1), 'shard lane role differs');
    assert.equal(lane.exitCode, 0, 'shard lane did not pass');
    assert.deepEqual(lane.reports.map((r) => r.file), reportNames(lane.role), 'shard lane reports differ');
    return lane;
  });
  const [a] = lanes;
  for (const b of lanes.slice(1)) {
    assert.deepEqual(a.source, b.source, 'shard sources differ');
    assert.deepEqual(a.run, b.run, 'shard runs differ');
  }
  const directory = realpathSync(mkdtempSync(join(parent, 'ashlr-qualification-mac-isolated-'))); chmodSync(directory, 0o700);
  const reports = join(directory, 'reports'); mkdirSync(reports, { mode: 0o700 });
  const byName = new Map();
  lanes.forEach((lane, i) => {
    for (const report of lane.reports) {
      assert.ok(!byName.has(report.file), 'duplicate shard report ' + report.file);
      const from = join(parts[i], 'reports', report.file);
      copyFileSync(from, join(reports, report.file));
      byName.set(report.file, report);
    }
  });
  const names = reportNames('mac-isolated');
  assert.deepEqual([...byName.keys()].sort(), [...names].sort(), 'shard reports do not cover isolated-01..14');
  const result = names.map((file) => {
    const report = byName.get(file);
    const bytes = readFileSync(join(reports, file));
    assert.equal(bytes.length, report.bytes, 'report size differs');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), report.sha256, 'report sha256 differs');
    const raw = JSON.parse(bytes);
    normalizeReport(raw, producerRoot(raw, root));
    return report;
  });
  const startedAt = lanes.map((l) => l.startedAt).sort()[0];
  const finishedAt = lanes.map((l) => l.finishedAt).sort().at(-1);
  const lane = { schemaVersion: 1, role: 'mac-isolated', source: a.source, run: a.run, nodeVersion: a.nodeVersion, startedAt, finishedAt, exitCode: 0, reports: result };
  writeFileSync(join(directory, 'lane.json'), JSON.stringify(lane, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return directory;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [one, two, three] = process.argv.slice(2);
    if (!one || !two || !three || process.argv.length !== 5) throw new Error('Usage: ci-qualification-combine-isolated.mjs <shard1-lane-dir> <shard2-lane-dir> <shard3-lane-dir>');
    const directory = combineIsolatedShards({ parts: [realpathSync(one), realpathSync(two), realpathSync(three)], root: realpathSync(process.cwd()), parent: realpathSync(process.env.RUNNER_TEMP) });
    if (!process.env.GITHUB_OUTPUT) throw new Error('Missing GitHub step output');
    appendFileSync(process.env.GITHUB_OUTPUT, 'lane_dir=' + directory + '\n');
    console.log('Combined isolated qualification reports: ' + directory);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
