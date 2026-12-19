import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { attachAlternate, objectsDir, readStatus, runPrefetch, startPrefetch, waitPrefetch } from '../scripts/ci-prefetch-head.mjs';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const ciYml = readFileSync(fileURLToPath(new URL('../workflows/ci.yml', import.meta.url)), 'utf8');

// An origin with real blobs and a sparse, blob:none depth-1 checkout of it:
// the same shape the Fast gate's actions/checkout leaves behind.
function partialCheckout(t) {
  const root = mkdtempSync(join(tmpdir(), 'ci-prefetch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin');
  const clone = join(root, 'clone');
  mkdirSync(join(origin, 'test'), { recursive: true });
  sh(origin, 'init', '-q', '-b', 'master');
  sh(origin, 'config', 'user.email', 'ci@example.invalid');
  sh(origin, 'config', 'user.name', 'ci');
  sh(origin, 'config', 'commit.gpgsign', 'false');
  sh(origin, 'config', 'uploadpack.allowFilter', 'true');
  sh(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  writeFileSync(join(origin, 'package.json'), '{}\n');
  for (let i = 0; i < 40; i += 1) writeFileSync(join(origin, 'test', `case-${i}.test.ts`), `export const n = ${i};\n`);
  sh(origin, 'add', '.');
  sh(origin, 'commit', '-q', '-m', 'head');
  const head = sh(origin, 'rev-parse', 'HEAD');
  mkdirSync(clone);
  sh(clone, 'init', '-q');
  sh(clone, 'remote', 'add', 'origin', `file://${origin}`);
  sh(clone, 'fetch', '-q', '--no-tags', '--filter=blob:none', '--depth=1', 'origin', head);
  sh(clone, 'config', 'core.sparseCheckout', 'true');
  writeFileSync(join(clone, '.git', 'info', 'sparse-checkout'), 'package.json\n');
  sh(clone, 'checkout', '-q', '--force', head);
  return { root, origin, clone, head };
}

const blobOf = (clone, path) => sh(clone, 'rev-parse', `HEAD:${path}`);
const hasLocally = (clone, oid) => spawnSync('git', ['cat-file', '-e', oid], {
  cwd: clone,
  // A blob that only a lazy fetch could produce must not count as local.
  env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
}).status === 0;

test('a finished prefetch makes every head blob local without a lazy fetch', (t) => {
  const { origin, clone, head, root } = partialCheckout(t);
  const dir = join(root, 'head-objects');
  const oid = blobOf(clone, 'test/case-7.test.ts');
  sh(root, 'init', '-q', '--bare', dir);
  const status = runPrefetch({ repo: clone, dir, head, url: `file://${origin}` });
  assert.equal(status.ok, true, status.reason);
  assert.deepEqual(readStatus(dir), { schema: 'ci-prefetch-head.v1', ...status });
  // With origin gone a lazy fetch is impossible, so these reads are local.
  renameSync(origin, `${origin}-gone`);
  assert.equal(hasLocally(clone, oid), true);
  assert.equal(sh(clone, 'cat-file', 'blob', oid), 'export const n = 7;');
  execFileSync('git', ['sparse-checkout', 'disable'], { cwd: clone, stdio: 'ignore' });
  assert.equal(readFileSync(join(clone, 'test', 'case-39.test.ts'), 'utf8'), 'export const n = 39;\n');
  assert.equal(sh(clone, 'status', '--porcelain'), '');
});

test('a failed prefetch attaches nothing and leaves the lazy fetch in place', (t) => {
  const { clone, head, root } = partialCheckout(t);
  const dir = join(root, 'head-objects');
  sh(root, 'init', '-q', '--bare', dir);
  const status = runPrefetch({ repo: clone, dir, head, url: `file://${join(root, 'missing')}` });
  assert.equal(status.ok, false);
  assert.match(status.reason, /^fetch exited/);
  assert.equal(existsSync(join(objectsDir(clone), 'info', 'alternates')), false);
  // Nothing local was added, so a read still goes to the promisor remote
  // exactly as before the prefetch existed.
  assert.equal(hasLocally(clone, blobOf(clone, 'test/case-3.test.ts')), false);
  assert.equal(sh(clone, 'config', '--get', 'remote.origin.promisor'), 'true');
  assert.equal(runPrefetch({ repo: clone, dir, head: 'HEAD', url: 'x' }).ok, false);
});

test('start detaches the fetch and wait reports it; wait never throws on a miss', async (t) => {
  const { origin, clone, head, root } = partialCheckout(t);
  const dir = join(root, 'head-objects');
  const { started, head: startedHead } = startPrefetch({ repo: clone, dir });
  assert.equal(started, true);
  assert.equal(startedHead, head);
  const result = await waitPrefetch({ dir, maxMs: 30_000, pollMs: 50 });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.timedOut, false);
  renameSync(origin, `${origin}-gone`);
  assert.equal(hasLocally(clone, blobOf(clone, 'test/case-0.test.ts')), true);
  const empty = join(root, 'never-started');
  mkdirSync(empty);
  const miss = await waitPrefetch({ dir: empty, maxMs: 120, pollMs: 20 });
  assert.equal(miss.ok, false);
  assert.equal(miss.timedOut, true);
});

test('startup and attach failures never throw and leave a status so wait returns at once', async (t) => {
  const { origin, clone, head, root } = partialCheckout(t);
  // A scratch path under a regular file cannot be created.
  const blocker = join(root, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const blocked = startPrefetch({ repo: clone, dir: join(blocker, 'head-objects') });
  assert.equal(blocked.started, false);
  assert.match(blocked.reason, /^could not start:/);
  // A repository git cannot read fails startup the same way, with a status.
  const badRepo = join(root, 'missing-repo');
  const noRepo = startPrefetch({ repo: badRepo, dir: join(root, 'no-repo-objects') });
  assert.equal(noRepo.started, false);
  const fast = await waitPrefetch({ dir: join(root, 'no-repo-objects'), maxMs: 5_000, pollMs: 20 });
  assert.equal(fast.ok, false);
  assert.equal(fast.timedOut, false);
  // The fetch lands but the alternate cannot be listed: the status says so.
  const dir = join(root, 'head-objects');
  sh(root, 'init', '-q', '--bare', dir);
  const status = runPrefetch({ repo: badRepo, dir, head, url: `file://${origin}` });
  assert.equal(status.ok, false);
  assert.match(status.reason, /^could not attach the alternate:/);
  assert.equal(readStatus(dir)?.ok, false);
  assert.equal(existsSync(join(objectsDir(clone), 'info', 'alternates')), false);
});

test('the alternate is listed once and keeps lines already there', (t) => {
  const { clone } = partialCheckout(t);
  const file = join(objectsDir(clone), 'info', 'alternates');
  writeFileSync(file, '/elsewhere/objects\n');
  assert.equal(attachAlternate(clone, '/tmp/head-objects/objects'), true);
  assert.equal(attachAlternate(clone, '/tmp/head-objects/objects'), false);
  assert.equal(readFileSync(file, 'utf8'), '/elsewhere/objects\n/tmp/head-objects/objects\n');
});

test('the Fast gate starts the prefetch after checkout and waits before the first blob read', () => {
  const steps = parse(ciYml).jobs['fast-gate'].steps;
  const at = (name) => {
    const index = steps.findIndex((step) => step.name === name);
    assert.notEqual(index, -1, `missing step ${name}`);
    return index;
  };
  const checkout = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'));
  const start = at('Start head blob prefetch (overlaps the range fetch)');
  const wait = at('Wait for head blob prefetch');
  assert.equal(start, checkout + 1);
  assert.ok(start < at('Fetch the candidate range'));
  assert.ok(wait < at('Update dependency graph'));
  assert.ok(wait < at('Select affected tests'));
  assert.ok(wait < at('Materialize the full tree'));
  // Neither step can fail or skip a check: no condition, no continue-on-error
  // needed because both always exit 0, and no credentials are handed over.
  for (const index of [start, wait]) {
    assert.equal(steps[index].if, undefined);
    assert.doesNotMatch(steps[index].run, /secrets\.|github\.token|GITHUB_TOKEN/);
  }
  assert.match(steps[start].run, /ci-prefetch-head\.mjs start --dir "\$RUNNER_TEMP\/head-objects"/);
  assert.match(steps[wait].run, /ci-prefetch-head\.mjs wait --dir "\$RUNNER_TEMP\/head-objects" --max-ms \d+/);
});
