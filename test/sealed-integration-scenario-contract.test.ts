import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonical, digest, readArtifactSnapshot } from '../src/core/universe/artifacts.js';
import { assertSealedIntegrationScenario, runSealedIntegrationScenario } from '../src/core/universe/sealed-integration-scenario.js';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

// The sealed checkout scenario: subtotal 1000 cents, accepted iff subtotal + fee <= limit.
const scenario = {
  id: 'checkout-budget-v1', subtotalCents: 1000, feePath: 'fee-cents.json', limitPath: 'budget-cents.json', expectedAccepted: true,
};
const pin = { id: 'checkout-budget-v1' as const, digest: digest(canonical(scenario)) };

function artifact(files: Record<string, string>): { path: string; digest: string } {
  const path = mkdtempSync(join(tmpdir(), 'sealed-scn-')); roots.push(path);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  return { path, digest: readArtifactSnapshot(path).digest };
}
const verdict = (files: Record<string, string>) => {
  const a = artifact(files);
  const r = runSealedIntegrationScenario(pin, a.path, a.digest);
  return { r, out: JSON.parse(r.stdout) as { passed: boolean; score: number } };
};

describe('assertSealedIntegrationScenario', () => {
  it('accepts the pinned identity and digest', () => {
    expect(() => assertSealedIntegrationScenario(pin)).not.toThrow();
  });
  it('rejects a wrong digest or id', () => {
    expect(() => assertSealedIntegrationScenario({ ...pin, digest: 'f'.repeat(64) })).toThrow(/mismatch/);
    expect(() => assertSealedIntegrationScenario({ ...pin, id: 'other' as 'checkout-budget-v1' })).toThrow(/mismatch/);
  });
});

describe('runSealedIntegrationScenario', () => {
  it('passes when subtotal plus fee fits the limit, including exactly at the limit', () => {
    for (const files of [{ 'fee-cents.json': '100', 'budget-cents.json': '1200' }, { 'fee-cents.json': '100\n', 'budget-cents.json': '1100\n' }]) {
      const { r, out } = verdict(files);
      expect(out).toEqual({ passed: true, score: 1, metrics: {} });
      expect(r).toMatchObject({ exitCode: 0, stderr: '', timedOut: false, cancelled: false });
    }
  });

  it('fails when the fee pushes the total over the limit', () => {
    expect(verdict({ 'fee-cents.json': '101', 'budget-cents.json': '1100' }).out).toMatchObject({ passed: false, score: 0 });
  });

  it.each([
    ['missing fee file', { 'budget-cents.json': '5000' }],
    ['missing limit file', { 'fee-cents.json': '1' }],
    ['non-numeric', { 'fee-cents.json': 'abc', 'budget-cents.json': '5000' }],
    ['negative', { 'fee-cents.json': '-1', 'budget-cents.json': '5000' }],
    ['leading zero', { 'fee-cents.json': '01', 'budget-cents.json': '5000' }],
    ['decimal', { 'fee-cents.json': '1.5', 'budget-cents.json': '5000' }],
    ['more than nine digits', { 'fee-cents.json': '1', 'budget-cents.json': '1234567890' }],
    ['oversized data', { 'fee-cents.json': '1'.padEnd(40, ' ') + '1', 'budget-cents.json': '5000' }],
  ])('scores zero, not an error, for %s', (_name, files) => {
    expect(verdict(files).out).toMatchObject({ passed: false, score: 0 });
  });

  it('refuses a mismatched pin before reading the artifact', () => {
    const a = artifact({});
    expect(() => runSealedIntegrationScenario({ ...pin, digest: '0'.repeat(64) }, join(a.path, 'nope'), a.digest)).toThrow(/mismatch/);
  });

  it('refuses an artifact that changed since it was digested', () => {
    const a = artifact({ 'fee-cents.json': '1', 'budget-cents.json': '5000' });
    writeFileSync(join(a.path, 'fee-cents.json'), '2');
    expect(() => runSealedIntegrationScenario(pin, a.path, a.digest)).toThrow(/changed before evaluation/);
  });

  it('refuses artifacts carrying Git metadata', () => {
    const a = artifact({ 'fee-cents.json': '1', 'budget-cents.json': '5000' });
    mkdirSync(join(a.path, '.git'));
    expect(() => runSealedIntegrationScenario(pin, a.path, a.digest)).toThrow(/Git metadata/);
  });
});
