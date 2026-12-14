import assert from 'node:assert/strict';
import test from 'node:test';
import {
  failedTestFiles,
  firstFailureLocation,
  parseShardSpec,
  runEnv,
  shardPlan,
  tapFailureSummary,
} from '../scripts/ci-fast-run.mjs';
import { plan } from '../scripts/ci-fast-select.mjs';

test('failedTestFiles parses Windows and POSIX node:test TAP failures without counting passing tests', () => {
  const tap = [
    'TAP version 13',
    'ok 1 - passing test',
    '  ---',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\test\\\\passing.test.mjs:10:1'",
    '  ...',
    'not ok 2 - windows failure',
    '  ---',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\test\\\\deletion-sweep.test.mjs:27:1'",
    "  error: 'EPERM: operation not permitted'",
    '  ...',
    'not ok 3 - workflow test failure',
    '  ---',
    "  location: '/home/runner/work/phantom/phantom/.github/tests/release-train.test.mjs:140:5'",
    "  error: 'spawnSync git ENOENT'",
    '  AssertionError: later unrelated failure must not overwrite first TAP message',
    '  ...',
    'ok 4 - later pass',
    '  ---',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\test\\\\other-pass.test.mjs:5:1'",
    '  ...',
    '1..4',
  ].join('\r\n');

  assert.deepEqual(failedTestFiles(tap), [
    '.github/tests/release-train.test.mjs',
    'test/deletion-sweep.test.mjs',
  ]);
  assert.deepEqual(firstFailureLocation(tap), {
    file: 'test/deletion-sweep.test.mjs',
    line: '27',
    message: "error: 'EPERM: operation not permitted'",
  });
});

test('tapFailureSummary preserves early TAP failures hidden before a passing tail', () => {
  const lines = [
    'not ok 1 - early windows failure',
    '  ---',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\test\\\\early-win.test.mjs:42:3'",
    "  error: 'expected true, got false'",
    '  ...',
  ];
  for (let i = 2; i <= 250; i += 1) {
    lines.push(`ok ${i} - passing test ${i}`);
  }
  const summary = tapFailureSummary(lines.join('\n'));
  assert.match(summary, /not ok 1 - early windows failure/);
  assert.match(summary, /early-win\.test\.mjs:42:3/);
  assert.match(summary, /expected true, got false/);
  assert.doesNotMatch(summary, /ok 250/);
});

test('failedTestFiles preserves Vitest FAIL line parsing', () => {
  const vitest = ' FAIL  unit  test/bot-seats.test.ts > cites a node-job handoff\n';
  assert.deepEqual(failedTestFiles(vitest), ['test/bot-seats.test.ts']);
});

test('firstFailureLocation and tapFailureSummary preserve bounded multiline TAP error: |- blocks', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - multiline windows assertion',
    '  ---',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\test\\\\multiline-win.test.mjs:88:5'",
    '  error: |-',
    '    Expected values to be strictly equal:',
    '    true !== false',
    "  code: 'ERR_ASSERTION'",
    '  ...',
    '1..1',
  ].join('\r\n');

  assert.deepEqual(firstFailureLocation(tap), {
    file: 'test/multiline-win.test.mjs',
    line: '88',
    message: 'Expected values to be strictly equal: | true !== false',
  });
  const summary = tapFailureSummary(tap);
  assert.match(summary, /error: \|-/);
  assert.match(summary, /Expected values to be strictly equal:/);
  assert.match(summary, /true !== false/);
});

test('indented YAML error text starting with ok/not ok is preserved inside block rather than ending TAP failure', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - nested tap output in error block',
    '  ---',
    '  error: |-',
    '    ok 1 - child assertion passed',
    '    not ok 2 - child assertion failed',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\test\\\\nested-tap.test.mjs:44:3'",
    '  ...',
    '1..1',
  ].join('\r\n');

  assert.deepEqual(failedTestFiles(tap), ['test/nested-tap.test.mjs']);
  assert.deepEqual(firstFailureLocation(tap), {
    file: 'test/nested-tap.test.mjs',
    line: '44',
    message: 'ok 1 - child assertion passed | not ok 2 - child assertion failed',
  });
  const summary = tapFailureSummary(tap);
  assert.match(summary, /ok 1 - child assertion passed/);
  assert.match(summary, /not ok 2 - child assertion failed/);
  assert.match(summary, /nested-tap\.test\.mjs:44:3/);
});

test('selected scripts/*.test.mjs and tests/*.test.mjs Windows TAP failures are parsed', () => {
  const selected = plan({ paths: ['scripts/metrics-outcomes.sh'] });
  assert.ok(selected.node.includes('scripts/metrics-outcomes.test.mjs'));
  const tap = [
    'TAP version 13',
    'not ok 1 - metrics-outcomes handles CRLF on Windows',
    '  ---',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\scripts\\\\metrics-outcomes.test.mjs:27:5'",
    "  error: 'AssertionError: expected match'",
    '  ...',
    'not ok 2 - merge-drain-q9 regression',
    '  ---',
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\tests\\\\merge-drain-q9.test.mjs:14:3'",
    "  error: 'boom'",
    '  ...',
    '1..2',
  ].join('\r\n');

  assert.deepEqual(failedTestFiles(tap), [
    'scripts/metrics-outcomes.test.mjs',
    'tests/merge-drain-q9.test.mjs',
  ]);
  assert.deepEqual(firstFailureLocation(tap), {
    file: 'scripts/metrics-outcomes.test.mjs',
    line: '27',
    message: "error: 'AssertionError: expected match'",
  });
});

test('unlocated earlier TAP failure does not mispair its error with a later located failure', () => {
  const tap = [
    'TAP version 13',
    'not ok 1 - unlocated failure before real test',
    '  ---',
    "  error: 'first error without location'",
    '  ...',
    'not ok 2 - located failure in windows suite',
    '  ---',
    "  error: 'second error with location'",
    "  location: 'D:\\\\a\\\\phantom\\\\phantom\\\\test\\\\second-only.test.mjs:88:1'",
    '  ...',
    '1..2',
  ].join('\r\n');

  assert.deepEqual(firstFailureLocation(tap), {
    file: 'test/second-only.test.mjs',
    line: '88',
    message: "error: 'second error with location'",
  });
});

test('checkout paths nested under /tmp/tests/phantom resolve to repo-relative scripts/ and .github/tests/ paths', () => {
  const selected = plan({ paths: ['scripts/metrics-outcomes.sh'] });
  const tap = [
    'TAP version 13',
    'not ok 1 - nested checkout parent directory named tests',
    '  ---',
    "  location: '/tmp/tests/phantom/scripts/metrics-outcomes.test.mjs:27:5'",
    "  error: 'AssertionError: mismatch'",
    '  ...',
    'not ok 2 - nested checkout parent with .github/tests',
    '  ---',
    "  location: '/tmp/tests/phantom/.github/tests/release-train.test.mjs:189:1'",
    "  error: 'boom'",
    '  ...',
    '1..2',
  ].join('\n');

  assert.deepEqual(failedTestFiles(tap, selected.node), [
    '.github/tests/release-train.test.mjs',
    'scripts/metrics-outcomes.test.mjs',
  ]);
  assert.deepEqual(failedTestFiles(tap), [
    '.github/tests/release-train.test.mjs',
    'scripts/metrics-outcomes.test.mjs',
  ]);
  assert.deepEqual(firstFailureLocation(tap, selected.node), {
    file: 'scripts/metrics-outcomes.test.mjs',
    line: '27',
    message: "error: 'AssertionError: mismatch'",
  });
});

test('runEnv injects the 30000ms Windows Vitest timeout default without altering POSIX or explicit overrides', () => {
  assert.equal(runEnv({}, 'win32').ASHLR_VITEST_TEST_TIMEOUT_MS, '30000');
  assert.equal(runEnv({ ASHLR_VITEST_TEST_TIMEOUT_MS: '12000' }, 'win32').ASHLR_VITEST_TEST_TIMEOUT_MS, '12000');
  assert.equal(runEnv({}, 'linux').ASHLR_VITEST_TEST_TIMEOUT_MS, undefined);
  assert.equal(runEnv({}, 'darwin').ASHLR_VITEST_TEST_TIMEOUT_MS, undefined);
});

test('parseShardSpec and shardPlan deterministically cover the full test inventory with zero drops or duplicates', () => {
  assert.equal(parseShardSpec(''), null);
  assert.deepEqual(parseShardSpec('1/2'), { index: 1, total: 2 });
  assert.throws(() => parseShardSpec('0/2'), /Invalid CI_SHARD/);
  assert.throws(() => parseShardSpec('3/2'), /Invalid CI_SHARD/);
  assert.throws(() => parseShardSpec('bad'), /Invalid CI_SHARD/);

  const full = {
    mode: 'affected',
    tests: [
      'test/m49.fleet-status.test.ts',
      'test/m49.fleet-status-part2.test.ts',
      'test/m49.fleet-status-part3.test.ts',
      'test/m49.fleet-status-part4.test.ts',
      'test/universe-preparation-measurement-calibration.test.ts',
    ],
    web: ['src/web-ui/a.test.tsx', 'src/web-ui/b.test.tsx'],
    node: ['.github/tests/ci-os-gates.test.mjs'],
  };
  const s1 = shardPlan(full, '1/2');
  const s2 = shardPlan(full, '2/2');
  assert.deepEqual([...s1.tests, ...s2.tests].sort(), [...full.tests].sort());
  assert.deepEqual([...s1.web, ...s2.web].sort(), [...full.web].sort());
  assert.deepEqual([...s1.node, ...s2.node].sort(), [...full.node].sort());
  assert.equal(s1.tests.filter((f) => s2.tests.includes(f)).length, 0);

  const fallback = {
    mode: 'fallback',
    shards: [['test/b.test.ts', 'test/a.test.ts'], ['test/d.test.ts', 'test/c.test.ts']],
    web: [],
    node: [],
  };
  const f1 = shardPlan(fallback, '1/2');
  const f2 = shardPlan(fallback, '2/2');
  assert.deepEqual([...f1.tests, ...f2.tests].sort(), ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/d.test.ts']);
});
