import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runLockfileConsistencyCheck, selectChangedFiles } from '../scripts/verify-changed.mjs';

// `npm ci` refuses to install when package.json and package-lock.json
// are out of sync — the lock's packages[''] root mirrors the manifest's
// declared dependency specifiers verbatim. A dependency edit that never
// ran `npm install` used to pass verify-changed green (both files parse,
// version fields agree, typecheck runs against the stale node_modules)
// and go red at the first CI `npm ci`. These selections and verdicts
// decide when the same manifest↔lock compare runs locally instead.
describe('selectChangedFiles lockfile consistency coverage', () => {
  it('selects the check for either root manifest', () => {
    for (const path of ['package.json', 'package-lock.json']) {
      expect(selectChangedFiles([path], [path]).lockfileConsistencyCheck).toBe(true);
    }
  });

  it('selects the check when a manifest is deleted', () => {
    // An absent manifest fails `npm ci` the same way a stale one does.
    expect(selectChangedFiles(['package.json'], []).lockfileConsistencyCheck).toBe(true);
    expect(selectChangedFiles(['package-lock.json'], []).lockfileConsistencyCheck).toBe(true);
  });

  it('skips the check for unrelated and nested manifests', () => {
    for (const path of [
      'desktop/package.json',
      'docs/guide.md',
      'src/core/x.ts',
      'scripts/other.mjs',
      'package.json.bak',
      'package-lock.json.bak',
    ]) {
      expect(selectChangedFiles([path], [path]).lockfileConsistencyCheck).toBe(false);
    }
  });
});

function fixture(files: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'verify-lockfile-'));
  for (const [path, doc] of Object.entries(files)) {
    writeFileSync(join(root, path), typeof doc === 'string' ? doc : `${JSON.stringify(doc, null, 2)}\n`);
  }
  return root;
}

const consistentPkg = {
  name: 'fixture',
  version: '1.0.0',
  dependencies: { alpha: '^1.2.3', beta: '~2.0.0' },
  devDependencies: { vitest: '^3.0.0' },
  bundleDependencies: ['alpha'],
};
const consistentLock = {
  name: 'fixture',
  lockfileVersion: 3,
  packages: {
    '': {
      name: 'fixture',
      version: '1.0.0',
      dependencies: { alpha: '^1.2.3', beta: '~2.0.0' },
      devDependencies: { vitest: '^3.0.0' },
      bundleDependencies: ['alpha'],
    },
    'node_modules/alpha': { version: '1.2.9' },
  },
};

describe('runLockfileConsistencyCheck', () => {
  it('passes a manifest whose declared specs the lock root mirrors', () => {
    const root = fixture({ 'package.json': consistentPkg, 'package-lock.json': consistentLock });
    try {
      expect(runLockfileConsistencyCheck(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the real repository manifests', () => {
    expect(runLockfileConsistencyCheck(process.cwd())).toBe(true);
  });

  it('fails a dependency spec that drifted between manifest and lock', () => {
    const root = fixture({
      'package.json': { ...consistentPkg, dependencies: { alpha: '^1.3.0', beta: '~2.0.0' } },
      'package-lock.json': consistentLock,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runLockfileConsistencyCheck(root)).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(reported).toContain('dependencies.alpha');
      expect(reported).toContain('"^1.3.0"');
      expect(reported).toContain('"^1.2.3"');
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails a dependency the manifest declares but the lock root never recorded', () => {
    const root = fixture({
      'package.json': { ...consistentPkg, dependencies: { alpha: '^1.2.3', beta: '~2.0.0', gamma: '^4.0.0' } },
      'package-lock.json': consistentLock,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runLockfileConsistencyCheck(root)).toBe(false);
      expect(errors.mock.calls.map((call) => String(call[0])).join('\n')).toContain('dependencies.gamma');
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails a dependency the lock root still records after the manifest dropped it', () => {
    const root = fixture({
      'package.json': { ...consistentPkg, dependencies: { alpha: '^1.2.3' } },
      'package-lock.json': consistentLock,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runLockfileConsistencyCheck(root)).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(reported).toContain('dependencies.beta');
      expect(reported).toContain('absent from package.json');
    } finally {
      errors.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails bundleDependencies drift in either direction', () => {
    const extra = fixture({
      'package.json': { ...consistentPkg, bundleDependencies: ['alpha', 'delta'] },
      'package-lock.json': consistentLock,
    });
    const missing = fixture({
      'package.json': { ...consistentPkg, bundleDependencies: undefined },
      'package-lock.json': consistentLock,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runLockfileConsistencyCheck(extra)).toBe(false);
      expect(runLockfileConsistencyCheck(missing)).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(reported).toContain('bundleDependencies.delta');
      expect(reported).toContain('bundleDependencies.alpha');
    } finally {
      errors.mockRestore();
      rmSync(extra, { recursive: true, force: true });
      rmSync(missing, { recursive: true, force: true });
    }
  });

  it('accepts the bundledDependencies alias on the manifest side', () => {
    const { bundleDependencies: _drop, ...rest } = consistentPkg;
    const root = fixture({
      'package.json': { ...rest, bundledDependencies: ['alpha'] },
      'package-lock.json': consistentLock,
    });
    try {
      expect(runLockfileConsistencyCheck(root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed on a missing manifest, a missing lock root and malformed JSON', () => {
    const noPkg = fixture({ 'package-lock.json': consistentLock });
    const noLockRoot = fixture({
      'package.json': consistentPkg,
      'package-lock.json': { lockfileVersion: 3, packages: { 'node_modules/alpha': {} } },
    });
    const badJson = fixture({ 'package.json': '{bad', 'package-lock.json': consistentLock });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runLockfileConsistencyCheck(noPkg)).toBe(false);
      expect(runLockfileConsistencyCheck(noLockRoot)).toBe(false);
      expect(runLockfileConsistencyCheck(badJson)).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(reported).toContain('package.json');
      expect(reported).toContain("packages['']");
    } finally {
      errors.mockRestore();
      rmSync(noPkg, { recursive: true, force: true });
      rmSync(noLockRoot, { recursive: true, force: true });
      rmSync(badJson, { recursive: true, force: true });
    }
  });

  it('fails a non-string dependency spec and a non-object section', () => {
    const badSpec = fixture({
      'package.json': { ...consistentPkg, dependencies: { alpha: 12 } },
      'package-lock.json': consistentLock,
    });
    const badSection = fixture({
      'package.json': { ...consistentPkg, devDependencies: ['vitest'] },
      'package-lock.json': consistentLock,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runLockfileConsistencyCheck(badSpec)).toBe(false);
      expect(runLockfileConsistencyCheck(badSection)).toBe(false);
      const reported = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(reported).toContain('spec is not a string');
      expect(reported).toContain('is not an object');
    } finally {
      errors.mockRestore();
      rmSync(badSpec, { recursive: true, force: true });
      rmSync(badSection, { recursive: true, force: true });
    }
  });
});
