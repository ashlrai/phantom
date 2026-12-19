import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { deepenWants, ensureRange, gitEnv, hasCommit, mergeBase, resolveScanBase, shallowInRange, usableSha } from '../scripts/ci-fetch-range.mjs';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

test('a shallow clone deepens until the merge base exists and fails closed if it cannot', (t) => {
  const origin = mkdtempSync(join(tmpdir(), 'ci-fetch-origin-'));
  const clone = mkdtempSync(join(tmpdir(), 'ci-fetch-clone-'));
  t.after(() => { rmSync(origin, { recursive: true, force: true }); rmSync(clone, { recursive: true, force: true }); });
  sh(origin, 'init', '-q', '-b', 'master');
  sh(origin, 'config', 'user.email', 'ci@example.invalid');
  sh(origin, 'config', 'user.name', 'ci');
  sh(origin, 'config', 'commit.gpgsign', 'false');
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: origin });
  const base = sh(origin, 'rev-parse', 'HEAD');
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'next'], { cwd: origin });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'head'], { cwd: origin });
  const head = sh(origin, 'rev-parse', 'HEAD');
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${origin}`, clone]);
  assert.equal(mergeBase(clone, base, head), null);
  const result = ensureRange({ cwd: clone, base, head, baseRef: 'master' });
  assert.equal(mergeBase(clone, base, head), base);
  assert.equal(shallowInRange(clone, base, head).length, 0);
  assert.equal(result.unshallowed, false);
  assert.throws(() => ensureRange({
    cwd: clone,
    base: 'a'.repeat(40),
    head,
    git: () => { throw new Error('fetch failed'); },
  }));
});

test('a shallow commit inside the range is unshallowed or the range fails', (t) => {
  const origin = mkdtempSync(join(tmpdir(), 'ci-shallow-origin-'));
  const clone = mkdtempSync(join(tmpdir(), 'ci-shallow-clone-'));
  t.after(() => { rmSync(origin, { recursive: true, force: true }); rmSync(clone, { recursive: true, force: true }); });
  sh(origin, 'init', '-q', '-b', 'master');
  sh(origin, 'config', 'user.email', 'ci@example.invalid');
  sh(origin, 'config', 'user.name', 'ci');
  sh(origin, 'config', 'commit.gpgsign', 'false');
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: origin });
  const base = sh(origin, 'rev-parse', 'HEAD');
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'mid'], { cwd: origin });
  const mid = sh(origin, 'rev-parse', 'HEAD');
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'head'], { cwd: origin });
  const head = sh(origin, 'rev-parse', 'HEAD');
  execFileSync('git', ['clone', '-q', '--depth', '2', `file://${origin}`, clone]);
  assert.ok(shallowInRange(clone, base, head).includes(mid) || shallowInRange(clone, base, head).length > 0);
  const result = ensureRange({ cwd: clone, base, head, baseRef: 'master' });
  assert.equal(shallowInRange(clone, base, head).length, 0);
  assert.equal(result.unshallowed || !shallowInRange(clone, base, head).length, true);
});

test('a short candidate history deepens before the base ref window is fetched', () => {
  const calls = [];
  let connected = false;
  const dir = mkdtempSync(join(tmpdir(), 'ci-range-short-'));
  const git = (cwd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'merge-base') {
      if (!connected) throw new Error('not yet');
      return 'a'.repeat(40);
    }
    if (args.includes('--deepen=20')) { connected = true; return ''; }
    if (args[0] === 'rev-parse' && args.includes('--git-path')) return join(cwd, 'missing-shallow');
    if (args[0] === 'rev-list') return '';
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const settled = ensureRange({ cwd: dir, base: 'b'.repeat(40), head: 'c'.repeat(40), baseRef: 'master', git });
  assert.equal(settled.unshallowed, false);
  assert.equal(settled.deepened, 20);
  assert.ok(calls.some((call) => call.includes('--deepen=20')));
  assert.equal(calls.some((call) => call.includes('--depth=100')), false);
  rmSync(dir, { recursive: true, force: true });
});

test('a commit whose parent is present does not force an unshallow', () => {
  const calls = [];
  const head = 'e'.repeat(40);
  const git = (cwd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'merge-base') return 'a'.repeat(40);
    if (args[0] === 'rev-list') return `${head}\n`;
    if (args[0] === 'rev-parse' && args.includes('--verify')) return 'a'.repeat(40);
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const settled = ensureRange({ cwd: '/tmp/unused', base: 'b'.repeat(40), head: 'c'.repeat(40), git });
  assert.equal(settled.unshallowed, false);
  assert.equal(calls.some((call) => call.includes('--unshallow')), false);
  assert.deepEqual(shallowInRange('/tmp/unused', 'b'.repeat(40), 'c'.repeat(40), git), []);
});

test('push and merge-group bases are exact and an all-zero before is refused', () => {
  const before = 'b'.repeat(40);
  const pr = 'c'.repeat(40);
  assert.equal(usableSha('0'.repeat(40)), false);
  assert.equal(resolveScanBase({ event: 'push', pushBefore: before }), before);
  assert.equal(resolveScanBase({ event: 'merge_group', mgBase: before }), before);
  assert.equal(resolveScanBase({ event: 'pull_request', prBase: pr }), pr);
  assert.throws(() => resolveScanBase({ event: 'push', pushBefore: '0'.repeat(40) }), /push before/);
  assert.throws(() => resolveScanBase({ event: 'merge_group', mgBase: '' }), /merge group/);
  assert.throws(() => resolveScanBase({ event: 'schedule' }), /incomplete/);
  const calls = [];
  let unshallowed = false;
  const git = (cwd, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'merge-base') return 'd'.repeat(40);
    if (args[0] === 'rev-parse' && args[1] === '--git-path') return join(cwd, 'missing-shallow');
    if (args[0] === 'rev-list') return unshallowed ? '' : `${'e'.repeat(40)}\n`;
    if (args.includes('--unshallow')) { unshallowed = true; return ''; }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const dir = mkdtempSync(join(tmpdir(), 'ci-range-inject-'));
  writeFileSync(join(dir, 'missing-shallow'), `${'e'.repeat(40)}\n`);
  const settled = ensureRange({ cwd: dir, base: 'd'.repeat(40), head: 'f'.repeat(40), git });
  assert.equal(settled.unshallowed, true);
  assert.ok(calls.some((call) => call.includes('--unshallow')));
});

test('range CLI reports warm parent work separately from explicit fetch, without changing output', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-range-warm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  sh(dir, 'init', '-q', '-b', 'master');
  sh(dir, 'config', 'user.email', 'ci@example.invalid');
  sh(dir, 'config', 'user.name', 'ci');
  sh(dir, 'config', 'commit.gpgsign', 'false');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = sh(dir, 'rev-parse', 'HEAD');
  for (const message of ['first', 'second', 'third']) {
    sh(dir, 'commit', '-q', '--allow-empty', '-m', message);
  }
  const head = sh(dir, 'rev-parse', 'HEAD');
  const script = fileURLToPath(new URL('../scripts/ci-fetch-range.mjs', import.meta.url));
  const run = (extra, args = []) => spawnSync(process.execPath, [script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, BASE_SHA: base, HEAD_SHA: head, BASE_REF: '', ...extra },
  });
  const parse = (stderr) => {
    const rows = stderr.split('\n').filter(line => line.startsWith('ci-fetch-range.timing.v1 '));
    assert.equal(rows.length, 1);
    return JSON.parse(rows[0].slice('ci-fetch-range.timing.v1 '.length));
  };
  const warm = run({});
  assert.equal(warm.status, 0);
  assert.match(warm.stdout, /^fetch range ready \(deepened 0\)\r?\n$/);
  const timing = parse(warm.stderr);
  assert.equal(timing.outcome, 'ready');
  assert.deepEqual(timing.explicitFetch, { calls: 0, ms: 0 });
  assert.equal(timing.parentVerification.calls, 3);
  assert.equal(timing.localGraph.calls, 2);
  for (const ms of [timing.wallMs, timing.parentVerification.ms, timing.localGraph.ms]) {
    assert.ok(Number.isInteger(ms) && ms >= 0);
  }

  const refused = run({ HEAD_SHA: 'invalid-head' });
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.equal(parse(refused.stderr).outcome, 'failed');
  assert.match(refused.stderr, /head must be an exact commit SHA/);

  const scanBase = run({ EVENT_NAME: 'push', PUSH_BEFORE: base }, ['scan-base']);
  assert.equal(scanBase.status, 0);
  assert.equal(scanBase.stdout.trim(), base);
  assert.equal(scanBase.stderr, '');
});

test('local probes never lazily fetch from the promisor remote, explicit fetches keep the default', () => {
  const env = { PATH: '/bin', KEEP: '1' };
  assert.equal(gitEnv(['fetch', '--deepen=20', 'origin'], env), env);
  for (const args of [['merge-base', 'a', 'b'], ['rev-parse', '--verify', 'a^'], ['rev-list', 'a'], ['cat-file', '-e', 'a']]) {
    const probe = gitEnv(args, env);
    assert.equal(probe.GIT_NO_LAZY_FETCH, '1');
    assert.equal(probe.KEEP, '1');
  }
  assert.equal(env.GIT_NO_LAZY_FETCH, undefined);
});

test('a deepen names the head, and the base only once it is local', () => {
  const head = 'c'.repeat(40);
  const base = 'b'.repeat(40);
  assert.deepEqual(deepenWants(head, base, true), [head, base]);
  assert.deepEqual(deepenWants(head, base, false), [head]);
  assert.deepEqual(deepenWants(head, '', true), [head]);
  assert.deepEqual(deepenWants(head, head, true), [head]);
  assert.deepEqual(deepenWants(head, '0'.repeat(40), true), [head]);
});

test('a deepen is targeted, fetches a missing base by depth, and falls back to the untargeted deepen', () => {
  const head = 'c'.repeat(40);
  const base = 'b'.repeat(40);
  const run = ({ baseLocal, refuse }) => {
    const calls = [];
    let connected = false;
    let local = baseLocal;
    const git = (cwd, args) => {
      const call = args.join(' ');
      calls.push(call);
      if (args[0] === 'merge-base') {
        if (!connected) throw new Error('not yet');
        return 'a'.repeat(40);
      }
      if (args[0] === 'cat-file') {
        if (!local) throw new Error('missing');
        return '';
      }
      if (args[0] === 'fetch' && refuse && call.includes(head)) throw new Error('not our ref');
      if (args[0] === 'fetch' && args.includes(`--depth=20`) && call.endsWith(base)) { local = true; return ''; }
      if (args[0] === 'fetch' && args.includes('--deepen=20')) { connected = true; return ''; }
      if (args[0] === 'rev-parse' && args.includes('--git-path')) return '/nonexistent/shallow';
      if (args[0] === 'rev-list') return '';
      throw new Error(`unexpected ${call}`);
    };
    const settled = ensureRange({ cwd: '/tmp/unused', base, head, baseRef: 'master', git });
    assert.equal(settled.deepened, 20);
    return calls.filter((call) => call.startsWith('fetch'));
  };
  const fetch = '--no-tags --filter=blob:none';
  assert.deepEqual(run({ baseLocal: true }), [`fetch ${fetch} --deepen=20 origin ${head} ${base}`]);
  assert.deepEqual(run({ baseLocal: false }), [
    `fetch ${fetch} --deepen=20 origin ${head}`,
    `fetch ${fetch} --depth=20 origin ${base}`,
  ]);
  assert.deepEqual(run({ baseLocal: true, refuse: true }), [
    `fetch ${fetch} --deepen=20 origin ${head} ${base}`,
    `fetch ${fetch} --deepen=20 origin`,
  ]);
});

test('a range fetch leaves unrelated remote branches alone', (t) => {
  const origin = mkdtempSync(join(tmpdir(), 'ci-target-origin-'));
  const clone = mkdtempSync(join(tmpdir(), 'ci-target-clone-'));
  t.after(() => { rmSync(origin, { recursive: true, force: true }); rmSync(clone, { recursive: true, force: true }); });
  sh(origin, 'init', '-q', '-b', 'master');
  sh(origin, 'config', 'user.email', 'ci@example.invalid');
  sh(origin, 'config', 'user.name', 'ci');
  sh(origin, 'config', 'commit.gpgsign', 'false');
  sh(origin, 'config', 'uploadpack.allowFilter', 'true');
  sh(origin, 'commit', '-q', '--allow-empty', '-m', 'root');
  sh(origin, 'checkout', '-q', '-b', 'unrelated');
  for (const message of ['side 1', 'side 2', 'side 3']) sh(origin, 'commit', '-q', '--allow-empty', '-m', message);
  const side = sh(origin, 'rev-parse', 'HEAD~1');
  sh(origin, 'checkout', '-q', 'master');
  sh(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = sh(origin, 'rev-parse', 'HEAD');
  for (const message of ['next', 'head']) sh(origin, 'commit', '-q', '--allow-empty', '-m', message);
  const head = sh(origin, 'rev-parse', 'HEAD');
  sh(clone, 'init', '-q');
  sh(clone, 'remote', 'add', 'origin', `file://${origin}`);
  sh(clone, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', `+${head}:refs/remotes/origin/master`);
  assert.equal(hasCommit(clone, base), false);
  const result = ensureRange({ cwd: clone, base, head, baseRef: 'master' });
  assert.equal(mergeBase(clone, base, head), base);
  assert.equal(result.unshallowed, false);
  assert.equal(hasCommit(clone, side), false);
  assert.equal(hasCommit(clone, 'z'), false);
});
