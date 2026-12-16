/* global process, console */
// MAC-ISO-SPLIT: rebuild the mac-isolated qualification lane from the two
// isolated shard lanes (mac-isolated-1, mac-isolated-2). The combined lane.json
// and reports are exactly what the unsplit mac-isolated job produced: role
// mac-isolated, reports isolated-01..14 in order, each shard lane bound to the
// same source and run. Fails closed on any missing, duplicate or mismatched part.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeReport, qualificationIdentity, readQualificationFile, reportNames } from './ci-qualification-lane.mjs';

export function combineIsolatedShards({ parts, root, parent, env = process.env }) {
  assert.equal(parts.length, 2, 'two isolated shard lanes required');
  const identity = qualificationIdentity(root, env);
  const lanes = parts.map((dir, i) => {
    const lane = JSON.parse(readQualificationFile(join(dir, 'lane.json')));
    assert.equal(lane.schemaVersion, 1, 'lane schema differs');
    assert.equal(lane.role, 'mac-isolated-' + (i + 1), 'shard lane role differs');
    assert.equal(lane.exitCode, 0, 'shard lane did not pass');
    assert.deepEqual(lane.reports.map((r) => r.file), reportNames(lane.role), 'shard lane reports differ');
    assert.deepEqual(lane.source, identity.source, 'shard source differs');
    assert.deepEqual(lane.run, identity.run, 'shard run differs');
    assert.equal(lane.nodeVersion, process.version, 'shard Node version differs');
    assert.ok(Date.parse(lane.startedAt) <= Date.parse(lane.finishedAt), 'invalid shard timestamps');
    return lane;
  });
  const directory = realpathSync(mkdtempSync(join(parent, 'ashlr-qualification-mac-isolated-'))); chmodSync(directory, 0o700);
  const reports = join(directory, 'reports'); mkdirSync(reports, { mode: 0o700 });
  const byName = new Map();
  lanes.forEach((lane, i) => {
    for (const report of lane.reports) {
      assert.ok(!byName.has(report.file), 'duplicate shard report ' + report.file);
      byName.set(report.file, { dir: parts[i], report });
    }
  });
  const names = reportNames('mac-isolated');
  assert.deepEqual([...byName.keys()].sort(), [...names].sort(), 'shard reports do not cover isolated-01..14');
  const result = names.map((file) => {
    const { dir, report } = byName.get(file);
    const bytes = readQualificationFile(join(dir, 'reports', file));
    assert.equal(bytes.length, report.bytes, 'report size differs');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), report.sha256, 'report sha256 differs');
    const modules = normalizeReport(JSON.parse(bytes), root);
    assert.deepEqual(modules, report.modules, 'raw case projection differs');
    writeFileSync(join(reports, file), bytes, { mode: 0o600, flag: 'wx' });
    return { file, bytes: bytes.length, sha256: report.sha256, modules };
  });
  const startedAt = new Date(Math.min(...lanes.map(lane => Date.parse(lane.startedAt)))).toISOString();
  const finishedAt = new Date(Math.max(...lanes.map(lane => Date.parse(lane.finishedAt)))).toISOString();
  const lane = { schemaVersion: 1, role: 'mac-isolated', ...identity, nodeVersion: process.version, startedAt, finishedAt, exitCode: 0, reports: result };
  writeFileSync(join(directory, 'lane.json'), JSON.stringify(lane, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return directory;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [one, two] = process.argv.slice(2);
    if (!one || !two || process.argv.length !== 4) throw new Error('Usage: ci-qualification-combine-isolated.mjs <shard1-lane-dir> <shard2-lane-dir>');
    const directory = combineIsolatedShards({ parts: [realpathSync(one), realpathSync(two)], root: realpathSync(process.cwd()), parent: realpathSync(process.env.RUNNER_TEMP) });
    if (!process.env.GITHUB_OUTPUT) throw new Error('Missing GitHub step output');
    appendFileSync(process.env.GITHUB_OUTPUT, 'lane_dir=' + directory + '\n');
    console.log('Combined isolated qualification reports: ' + directory);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
