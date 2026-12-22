import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actionableMessage } from '../src/cli/errors.js';
import { cmdFleetAppAwait } from '../src/cli/fleet-app-await.js';
import { cmdFleetProof } from '../src/cli/fleet-proof.js';
import { cmdGrowth } from '../src/cli/growth.js';
import { cmdPrs } from '../src/cli/prs.js';
import { cmdPulseMemory } from '../src/cli/pulse-memory.js';
import { cmdResourcesPlan } from '../src/cli/resources-plan.js';
import { cmdUsageResourceEvidence } from '../src/cli/usage-resource-evidence.js';

let dir: string;
let errors: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'errmsg-1221-'));
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.join(' ')); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

/** Every message names what happened, why, and a fix line; none carries a stack. */
function expectActionable(text: string): void {
  expect(text).toMatch(/\nWhy: .+/);
  expect(text).toMatch(/\nFix: .+/);
  expect(text).not.toMatch(/\n\s+at .+\(.+:\d+:\d+\)/);
}

describe('actionableMessage', () => {
  it('lays out what, why and fix on separate lines', () => {
    expect(actionableMessage('Thing failed.', 'it was closed.', 'Run `phm doctor`.'))
      .toBe('Thing failed.\nWhy: it was closed.\nFix: Run `phm doctor`.');
  });
});

describe('failures that used to be a bare one-liner', () => {
  it('growth: relative --prs path shows an absolute example', async () => {
    expect(await cmdGrowth(['--prs', 'prs.json'])).toBe(2);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('phm growth --prs');
  });

  it('growth: unreadable --prs export', async () => {
    expect(await cmdGrowth(['--prs', join(dir, 'missing.json')])).toBe(1);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('Pull export could not be read.');
  });

  it('pulse memory: unreadable samples file', async () => {
    expect(await cmdPulseMemory(['--samples', join(dir, 'missing.json')])).toBe(1);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('phm pulse memory --help');
  });

  it('usage resource evidence: missing targets file', async () => {
    expect(await cmdUsageResourceEvidence(['--targets', join(dir, 'missing.json'), '--runs-dir', dir])).toBe(1);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('chmod 700');
  });

  it('resources plan: advice cannot be written', async () => {
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, 'x');
    expect(await cmdResourcesPlan(['--write-advice', '--runs-dir', file])).toBe(1);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('--runs-dir <absolute-path>');
  });

  it('fleet proof: capture from a missing repo', async () => {
    const code = await cmdFleetProof(['capture', '--repo', join(dir, 'repo'), '--git-dir', join(dir, 'git'), '--base', 'main', '--output', join(dir, 'out')]);
    expect(code).toBe(1);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('phm fleet proof');
  });

  it('prs triage: gh missing', async () => {
    vi.stubEnv('PATH', dir);
    expect(await cmdPrs(['triage', '--repo', 'ashlrai/phantom', '--limit', '1', '--json'])).toBe(1);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('gh auth status');
  });

  it('fleet app-await: no app control script', async () => {
    expect(await cmdFleetAppAwait(['Phantom', '--state', 'running'], { locateScript: () => null })).toBe(1);
    expectActionable(errors.join('\n'));
    expect(errors.join('\n')).toContain('phm fleet bridge-install --apply');
  });
});
