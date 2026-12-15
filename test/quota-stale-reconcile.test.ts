import { mkdtempSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reconcileStaleQuotaPending } from '../src/core/resources/quota-stale-reconcile.js';

function root(marker?: object, lock = false) {
  const dir = mkdtempSync(join(tmpdir(), 'quota-reconcile-'));
  if (marker) writeFileSync(join(dir, '.resource-quota-refresh-pending.json'), JSON.stringify(marker));
  if (lock) writeFileSync(join(dir, '.resource-quota-refresh.lock'), '{}');
  return dir;
}

describe('reconcileStaleQuotaPending', () => {
  it('reports none when there is no marker', () => {
    expect(reconcileStaleQuotaPending({ root: root() }).state).toBe('none');
  });
  it('treats a dead owner without a lock as stale and only moves it with apply', () => {
    const dir = root({ ownerPid: 999999999 });
    expect(reconcileStaleQuotaPending({ root: dir }).state).toBe('stale');
    expect(existsSync(join(dir, '.resource-quota-refresh-pending.json'))).toBe(true);
    const moved = reconcileStaleQuotaPending({ root: dir, apply: true });
    expect(moved.state).toBe('moved');
    expect(existsSync(join(dir, '.resource-quota-refresh-pending.json'))).toBe(false);
    expect(readdirSync(dir).some((n) => n.startsWith('.resource-quota-refresh-pending.json.stale-'))).toBe(true);
  });
  it('never moves a marker whose owner is alive', () => {
    const dir = root({ ownerPid: process.pid });
    expect(reconcileStaleQuotaPending({ root: dir, apply: true }).state).toBe('live');
    expect(existsSync(join(dir, '.resource-quota-refresh-pending.json'))).toBe(true);
  });
  it('never moves a marker while a collector lock exists', () => {
    const dir = root({ ownerPid: 999999999 }, true);
    expect(reconcileStaleQuotaPending({ root: dir, apply: true }).state).toBe('live');
  });
  it('leaves a marker without an owner pid alone', () => {
    const dir = root({ ownerToken: 'x' });
    expect(reconcileStaleQuotaPending({ root: dir, apply: true }).state).toBe('unknown');
  });
});
