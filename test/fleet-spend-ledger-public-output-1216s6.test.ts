import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet.js';

const loaders = { 'spend-ledger': () => import('../src/cli/fleet-spend-ledger.js') };
const marker = 'sk-' + 'a'.repeat(32);
const row = {
  ts: '2026-12-16', poolId: 'pool-a', billing: 'credit', balanceKnown: true, expiryKnown: false,
  complexity: 'low', risk: 'medium', backend: 'backend', accountId: 'private-account', model: 'model',
  escalations: 1, verification: 'passed', ci: 'unknown', merged: false, timeMs: 123, quota: 5, cost: null,
};
afterEach(() => vi.restoreAllMocks());

it('scrubs public output and leaves the ledger untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-public-'));
  try {
    const file = join(dir, `ledger-${marker}\npath.jsonl`);
    const content = [row, { ...row, ts: `start\nFORGED\u001b[31m ${marker}`, poolId: `pool\nFAKE ${marker}`, backend: marker, model: marker }]
      .map(value => JSON.stringify(value)).join('\n') + '\n';
    writeFileSync(file, content);
    const output: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s?: unknown) => { output.push(String(s)); });
    vi.spyOn(console, 'error').mockImplementation((s?: unknown) => { errors.push(String(s)); });
    expect(await cmdFleet(['spend-ledger', '--file', file, '--json'], loaders)).toBe(0);
    const json = output.join('\n');
    const report = JSON.parse(json);
    expect(report.rows[0]).toMatchObject({ ts: row.ts, poolId: row.poolId, backend: row.backend, model: row.model, quota: 5, cost: null, timeMs: 123 });
    expect(report.rows[0]).not.toHaveProperty('accountId');
    expect(report.measured.cost).toEqual({ known: 0, unknown: 2, total: null });
    expect(json).not.toContain(marker);
    expect(json).not.toContain('private-account');
    output.length = 0;
    expect(await cmdFleet(['spend-ledger', '--file', file], loaders)).toBe(0);
    const text = output.join('\n');
    expect(output).toHaveLength(5);
    expect(output[1]).toBe('Evidence: complete.');
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('\r');
    expect(text).not.toContain('\nFORGED');
    expect(text).not.toContain('\nFAKE');
    expect(text).not.toContain(marker);
    expect(text).not.toContain('private-account');
    expect(errors).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(content);
    output.length = 0;
    expect(await cmdFleet(['spend-ledger', '--file', `${file}-missing`, '--json'], loaders)).toBe(2);
    expect(JSON.parse(output.join('\n')).status).toBe('unavailable');
    expect(output.join('\n')).not.toContain(marker);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
