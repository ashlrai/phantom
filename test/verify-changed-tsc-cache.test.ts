import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const fixtures: string[] = [];
let template: string;

// The git fixture is identical for every test: build it once and hand each
// test a private copy (4 git calls per test -> one copy of a built repo).
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'verify-tsc-cache-'));
  fixtures.push(root);
  cpSync(template, root, { recursive: true });
  writeFileSync(join(root, 'scripts/check-realio-lane-membership.mjs'), '\n');
  return root;
}

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'verify-tsc-cache-template-'));
  template = root;
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'node_modules/typescript/bin'), { recursive: true });
  writeFileSync(join(root, 'scripts/verify-changed.mjs'), readFileSync(resolve('scripts/verify-changed.mjs')));
  writeFileSync(join(root, 'scripts/realio-lane-inventory.mjs'), readFileSync(resolve('scripts/realio-lane-inventory.mjs')));
  // verify-changed.mjs imports gate.mjs's text-reader discovery; the curated
  // map validates its entries exist, so the fixture carries an empty one.
  writeFileSync(join(root, 'scripts/gate.mjs'), readFileSync(resolve('scripts/gate.mjs')));
  writeFileSync(join(root, 'scripts/gate-text-reads.json'), '{}');
  for (const name of ['test-ci.mjs', 'check-realio-lane-membership.mjs', 'check-verse-sync-io.mjs', 'sync-candidate-version.mjs']) {
    writeFileSync(join(root, 'scripts', name), '');
  }
  // verify-changed.mjs imports the lane membership sets from test/config/;
  // a real checkout has them, so the fixture carries the same two files.
  mkdirSync(join(root, 'test/config'), { recursive: true });
  for (const name of ['realio-lane-membership.mjs', 'serial-cpu-lane-membership.mjs']) {
    writeFileSync(join(root, 'test/config', name), readFileSync(resolve('test/config', name)));
  }
  // verify-changed.mjs imports ci-fast-select's related-test selection; a
  // real checkout has the module closure and budget, so the fixture does too.
  mkdirSync(join(root, '.github/scripts'), { recursive: true });
  for (const name of ['ci-fast-select.mjs', 'ci-changed-paths.mjs', 'ci-dep-graph.mjs', 'ci-site-lane.mjs']) {
    writeFileSync(join(root, '.github/scripts', name), readFileSync(resolve('.github/scripts/' + name)));
  }
  writeFileSync(join(root, '.github/fast-gate-budget.json'), readFileSync(resolve('.github/fast-gate-budget.json')));
  writeFileSync(join(root, '.gitignore'), '.ashlr-gate/\nnode_modules/\nshared/\n');
  // The lockfile consistency check reads package.json whenever the lock changes.
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}');
  writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{"name":"fixture","version":"1.0.0"}}}');
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { tsBuildInfoFile: '.ashlr-gate/verify/backend.tsbuildinfo' } }));
  writeFileSync(join(root, 'node_modules/typescript/bin/tsc'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const config = process.argv[4];
    const project = config === 'tsconfig.json' ? 'backend' : config === 'desktop/tsconfig.json' ? 'desktop' : 'web';
    const file = path.resolve('.ashlr-gate/verify', project + '.tsbuildinfo');
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['--noEmit', '-p', config, '--incremental', '--tsBuildInfoFile', file])) process.exit(8);
    if (process.env.FAKE_MODE === 'timeout') setInterval(() => {}, 1000);
    else {
      const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'cold';
      fs.writeFileSync('observed.txt', previous);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, process.env.FAKE_CONTENT || 'compiled');
      if (process.env.FAKE_MODE === 'fail') process.exit(2);
    }
  `);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
});

function run(root: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['scripts/verify-changed.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, HOME: root, PHANTOM_TSC_CACHE_DIR: join(root, 'shared'), PHANTOM_TSC_TIMEOUT_SECONDS: '60', ...env },
  });
}

afterEach(() => {
  for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true });
});

afterAll(() => {
  if (template) rmSync(template, { recursive: true, force: true });
});

describe('verify-changed TypeScript cache', () => {
  it('publishes a cold result and restores it for the next run', () => {
    const root = fixture();
    expect(run(root).status).toBe(0);
    expect(readFileSync(join(root, 'observed.txt'), 'utf8')).toBe('cold');
    const shared = join(root, 'shared', readdirSync(join(root, 'shared'))[0]);
    expect(readFileSync(shared, 'utf8')).toBe('compiled');
    rmSync(join(root, '.ashlr-gate/verify/backend.tsbuildinfo'));
    expect(run(root, { FAKE_CONTENT: 'updated' }).status).toBe(0);
    expect(readFileSync(join(root, 'observed.txt'), 'utf8')).toBe('compiled');
    expect(readFileSync(shared, 'utf8')).toBe('updated');
  }, 120_000);

  it('does not publish failed compiler output over the shared cache', () => {
    const root = fixture();
    expect(run(root).status).toBe(0);
    const shared = join(root, 'shared', readdirSync(join(root, 'shared'))[0]);
    const failed = run(root, { FAKE_MODE: 'fail', FAKE_CONTENT: 'failed' });
    expect(failed.status).not.toBe(0);
    expect(failed.stdout).toContain('FAIL tsc --noEmit');
    expect(readFileSync(shared, 'utf8')).toBe('compiled');
  }, 120_000);

  it('fails visibly on timeout and does not publish compiler output', () => {
    const root = fixture();
    const result = run(root, { FAKE_MODE: 'timeout', PHANTOM_TSC_TIMEOUT_SECONDS: '0.3' });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('FAIL tsc timed out after 0.3s');
    expect(existsSync(join(root, 'shared'))).toBe(false);
  }, 120_000);

  it('uses the git common directory by default and keys both inputs', () => {
    const root = fixture();
    expect(run(root, { PHANTOM_TSC_CACHE_DIR: '' }).status).toBe(0);
    const shared = join(root, '.git/phantom-tsc-cache');
    expect(readdirSync(shared)).toHaveLength(1);
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion": 3, "packages": {"": {"name": "fixture", "version": "1.0.0"}}}');
    expect(run(root, { PHANTOM_TSC_CACHE_DIR: '' }).status).toBe(0);
    expect(readdirSync(shared)).toHaveLength(2);
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { tsBuildInfoFile: '.ashlr-gate/verify/backend.tsbuildinfo', strict: true } }));
    expect(run(root, { PHANTOM_TSC_CACHE_DIR: '' }).status).toBe(0);
    expect(readdirSync(shared)).toHaveLength(3);
  }, 120_000);
});
