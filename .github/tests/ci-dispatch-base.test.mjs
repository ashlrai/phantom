/* global process */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BASE_BRANCH, QUEUE_REF, dispatchBaseBranch, resolveDispatchScanBase } from '../scripts/ci-dispatch-base.mjs';

const root = resolve(import.meta.dirname, '../..');
const scrub = resolve(root, '.github/tests/secret-shape/scrub.pl');
const workflow = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8');
const sha = (char) => char.repeat(40);
const queueRef = 'refs/heads/gh-readonly-queue/master/pr-9-' + sha('a');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// The leak is built at run time so no token-shaped literal sits in this file.
const leak = 'ghp_' + 'abc'.repeat(12);

// origin: the base branch has A. revert/x has A, B (adds a leak), C (clean). The
// clone is shallow and holds only revert/x, like an Actions checkout.
function fixture({ base = 'master', unrelated = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-base-'));
  const origin = join(dir, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', base);
  writeFileSync(join(origin, 'README.md'), 'a\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'A');
  const baseSha = git(origin, 'rev-parse', 'HEAD').trim();
  git(origin, 'checkout', '-q', ...(unrelated ? ['--orphan', 'revert/x'] : ['-b', 'revert/x']));
  if (unrelated) git(origin, 'rm', '-rqf', '.');
  mkdirSync(join(origin, 'src'), { recursive: true });
  writeFileSync(join(origin, 'src/leak.ts'), 'export const key = "' + leak + '";\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'B adds a leak');
  writeFileSync(join(origin, 'src/ok.ts'), 'export const ok = 1;\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'C is clean');
  const work = join(dir, 'work');
  git(dir, 'clone', '-q', '--depth', '1', '--branch', 'revert/x', 'file://' + origin, work);
  return { dir, work, baseSha, head: git(work, 'rev-parse', 'HEAD').trim() };
}

const scan = (cwd, from, to) => {
  const diff = git(cwd, 'diff', '--no-color', '--no-ext-diff', from, to);
  return spawnSync('perl', [scrub, '--check', '--allow-fixtures'], { input: diff, encoding: 'utf8' }).status;
};

test('only the exact merge queue ref of the default branch is accepted', () => {
  assert.equal(BASE_BRANCH, 'master');
  assert.equal(QUEUE_REF.test(queueRef), true);
  for (const bad of [
    'refs/heads/gh-readonly-queue/x',
    'refs/heads/gh-readonly-queue/master/pr-9-zzz',
    'refs/heads/gh-readonly-queue/master/pr-0-' + sha('a'),
    'refs/heads/gh-readonly-queue/main/pr-9-' + sha('a'),
    'refs/heads/gh-readonly-queue/master/pr-9-' + sha('a') + 'x',
    'refs/heads/gh-readonly-queue/master/pr-9-' + sha('a') + '/y',
    'gh-readonly-queue/master/pr-9-' + sha('a'),
  ]) {
    assert.equal(QUEUE_REF.test(bad), false, bad);
    if (bad.startsWith('refs/heads/gh-readonly-queue/')) assert.throws(() => dispatchBaseBranch({ event: 'workflow_dispatch', ref: bad }), /merge queue ref/, bad);
  }
  assert.equal(dispatchBaseBranch({ event: 'workflow_dispatch', ref: queueRef }), 'master');
  assert.equal(dispatchBaseBranch({ event: 'workflow_dispatch', ref: 'refs/heads/revert/' + sha('b') }), 'master');
  assert.throws(() => dispatchBaseBranch({ event: 'workflow_dispatch', ref: 'refs/heads/revert/../x' }));
});

test('other events and other dispatch refs keep their normal scan base', () => {
  for (const [event, ref] of [['pull_request', queueRef], ['merge_group', queueRef], ['push', 'refs/heads/master'], ['schedule', 'refs/heads/master'],
    ['workflow_dispatch', 'refs/heads/master'], ['workflow_dispatch', 'refs/tags/v1.2.3'], ['workflow_dispatch', 'refs/heads/feature/x']]) {
    assert.equal(dispatchBaseBranch({ event, ref }), null, event + ' ' + ref);
    assert.equal(resolveDispatchScanBase({ event, ref, head: sha('c') }), null);
  }
});

test('a multi-commit secret hidden behind HEAD^1 is inside the merge-base range', () => {
  const fx = fixture();
  try {
    for (const ref of ['refs/heads/revert/x', queueRef]) {
      const base = resolveDispatchScanBase({ event: 'workflow_dispatch', ref, head: fx.head, cwd: fx.work });
      assert.equal(base, fx.baseSha);
      const parent = git(fx.work, 'rev-parse', fx.head + '^1').trim();
      assert.notEqual(parent, fx.baseSha);
      assert.equal(scan(fx.work, parent, fx.head), 0, 'HEAD^1 range misses the leak');
      assert.notEqual(scan(fx.work, base, fx.head), 0, 'merge-base range finds the leak');
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('an unresolvable merge base fails closed', () => {
  const missing = fixture({ base: 'trunk' });
  const unrelated = fixture({ unrelated: true });
  try {
    assert.throws(() => resolveDispatchScanBase({ event: 'workflow_dispatch', ref: 'refs/heads/revert/x', head: missing.head, cwd: missing.work }));
    assert.throws(() => resolveDispatchScanBase({ event: 'workflow_dispatch', ref: 'refs/heads/revert/x', head: unrelated.head, cwd: unrelated.work }), /no merge base/);
    assert.throws(() => resolveDispatchScanBase({ event: 'workflow_dispatch', ref: 'refs/heads/revert/x', head: 'nope', cwd: missing.work }));
  } finally {
    rmSync(missing.dir, { recursive: true, force: true });
    rmSync(unrelated.dir, { recursive: true, force: true });
  }
});

test('the cli prints the base, prints nothing for other events, and exits 1 on a bad queue ref', () => {
  const fx = fixture();
  try {
    const run = (event, ref) => spawnSync('node', [resolve(root, '.github/scripts/ci-dispatch-base.mjs')], {
      cwd: fx.work, encoding: 'utf8', env: { ...process.env, EVENT_NAME: event, REF_NAME_FULL: ref, HEAD_SHA: fx.head },
    });
    const ok = run('workflow_dispatch', 'refs/heads/revert/x');
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout.trim(), fx.baseSha);
    const other = run('pull_request', 'refs/pull/1/merge');
    assert.equal(other.status, 0);
    assert.equal(other.stdout, '');
    assert.equal(run('workflow_dispatch', 'refs/heads/gh-readonly-queue/x').status, 1);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('ci.yml has no bare gh-readonly-queue prefix and both secret scans use the dispatch base', () => {
  assert.equal(workflow.includes("startsWith(github.ref, 'refs/heads/gh-readonly-queue/')"), false);
  assert.equal(workflow.includes("'refs/heads/gh-readonly-queue/'].some"), false);
  assert.equal(workflow.split('node .github/scripts/ci-dispatch-base.mjs').length - 1, 2);
  assert.equal(workflow.split('REF_NAME_FULL: @@{{ github.ref }}'.replace('@@', '$')).length - 1, 2);
  assert.equal(workflow.includes('const queueRef = /^refs\\/heads\\/gh-readonly-queue\\/master\\/pr-[1-9][0-9]*-[0-9a-f]{40}$/.test('), true);
});
