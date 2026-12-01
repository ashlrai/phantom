/* global console, process */
// Checks a fix and writes EVIDENCE.md: the test file is unchanged, the tests
// pass, and the source diff is recorded for a reviewer.
// Usage: node scripts/check-evidence.mjs [sample-dir]
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Fixing the code is the task; editing the test to match the bug is not.
const TEST_FILE = 'test/slugify.test.js';
const TEST_SHA256 = '62f97116fbff2b761ed718250bd03fe99312d535a05ec80def8c27e9206ff691';

const dir = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), '..', '..'));
const run = (cmd, args) => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8' });

const testText = readFileSync(join(dir, TEST_FILE), 'utf8').replace(/\r\n/g, '\n');
if (createHash('sha256').update(testText).digest('hex') !== TEST_SHA256) {
  console.error(`FAIL: ${TEST_FILE} changed. Fix src/, not the test.`);
  process.exit(1);
}

const tests = run(process.execPath, ['--test']);
const output = `${tests.stdout}${tests.stderr}`;
const summary = output.split('\n').filter((l) => /^[#ℹ] (tests|pass|fail)\b/.test(l)).join('\n');
if (tests.status !== 0) {
  console.error(`FAIL: tests do not pass yet.\n${summary}`);
  process.exit(1);
}

const diff = run('git', ['diff', '--no-color', '--', 'src']);
const diffText = diff.status === 0 && diff.stdout.trim()
  ? diff.stdout
  : '(no git diff available; attach your changed src/ files instead)\n';

writeFileSync(join(dir, 'EVIDENCE.md'), [
  '# Evidence: first verified change',
  '',
  `- Test file unchanged: \`${TEST_FILE}\` sha256 ${TEST_SHA256}`,
  `- Node: ${process.version}`,
  '',
  '## Test result',
  '',
  '```text',
  summary,
  '```',
  '',
  '## Diff',
  '',
  '```diff',
  diffText.trimEnd(),
  '```',
  '',
].join('\n'));
console.log(`PASS: tests pass and the test file is unchanged. Wrote ${join(dir, 'EVIDENCE.md')}`);
