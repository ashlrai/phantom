/**
 * RQ-SEC-KILL-ACTOR-LEDGER-1215: every setKill toggle is attributed in the
 * hash-chained authority ledger (kill:on / kill:off with actor + parent
 * process), KILL engages even when the ledger refuses, and the authority
 * clamp (which ledgers for itself) is never double-ledgered. HOME-isolated.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/authority/surface.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/authority/surface.js')>()),
  currentHostBinding: () => 'a'.repeat(64),
}));

import { appendLedger, ledgerPath, ledgerSnapshot, readLedger, resetLedgerCachesForTest } from '../src/core/authority/ledger.js';
import { clearStop, stopAutonomy } from '../src/core/authority/clamp.js';
import { killSwitchOn, setKill } from '../src/core/sandbox/policy.js';
import { withTempHome } from './helpers/authority-310b.js';

let restore: () => void;
let home: string;

beforeEach(() => {
  const t = withTempHome('kill-actor-ledger-');
  restore = t.restore;
  home = t.home;
  resetLedgerCachesForTest();
});

afterEach(() => {
  resetLedgerCachesForTest();
  restore();
});

async function killRows() {
  const read = await readLedger();
  return { chain: read.chain, rows: read.entries.filter((e) => e.kind === 'kill:on' || e.kind === 'kill:off') };
}

describe('setKill ledger attribution', () => {
  it('setKill(true) appends exactly one kill:on entry with actor, pid and ppid', async () => {
    const r = setKill(true, { actor: 'mason', via: 'fleet kill', reason: 'operator stop' });
    expect(r.ok).toBe(true);
    expect(killSwitchOn()).toBe(true);
    const { rows, chain } = await killRows();
    expect(chain).toBe('ok');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('kill:on');
    expect(rows[0]!.actor).toBe('mason');
    expect(rows[0]!.data).toMatchObject({ reason: 'operator stop', via: 'fleet kill', pid: process.pid, ppid: process.ppid });
  });

  it('setKill(false) appends exactly one kill:off entry; unattributed callers record actor unknown', async () => {
    setKill(true, { actor: 'daemon', via: 'stopDaemon' });
    const off = setKill(false);
    expect(off.ok).toBe(true);
    expect(killSwitchOn()).toBe(false);
    const { rows } = await killRows();
    expect(rows.map((r) => r.kind)).toEqual(['kill:on', 'kill:off']);
    expect(rows[1]!.actor).toBe('unknown');
    expect(rows[1]!.data).toMatchObject({ via: 'setKill', pid: process.pid, ppid: process.ppid });
  });

  it('parentCommand is a bare command name: no path, no arguments, at most 64 chars', async () => {
    setKill(true, { actor: 'mason', via: 'test' });
    const { rows } = await killRows();
    const parent = (rows[0]!.data as { parentCommand?: string }).parentCommand;
    if (parent !== undefined) {
      expect(parent).not.toMatch(/[\s/]/);
      expect(parent.length).toBeLessThanOrEqual(64);
    }
  });

  it('a failing ledger append still leaves KILL engaged and audits kill:ledger-error', async () => {
    // A directory where the ledger file must be makes every append refuse.
    mkdirSync(join(home, '.ashlr', 'authority'), { recursive: true, mode: 0o700 });
    mkdirSync(ledgerPath(), { recursive: true });
    const r = setKill(true, { actor: 'mason', via: 'fleet kill' });
    expect(r.ok).toBe(true);
    expect(killSwitchOn()).toBe(true);
    const auditDir = join(home, '.ashlr', 'audit');
    const all = readdirSync(auditDir).map((f) => readFileSync(join(auditDir, f), 'utf8')).join('\n');
    expect(all).toContain('kill:on');
    expect(all).toContain('kill:ledger-error');
    rmSync(ledgerPath(), { recursive: true, force: true });
  });

  it('the authority clamp produces exactly one entry per toggle (no duplicate from setKill)', async () => {
    const stopped = stopAutonomy({ actor: 'mason', reason: 'test', waitMs: 0 });
    expect(stopped.armed).toBe(true);
    let { rows } = await killRows();
    expect(rows.map((r) => r.kind)).toEqual(['kill:on']);
    const cleared = clearStop({ actor: 'mason', reason: 'test', waitMs: 2_000 });
    expect(cleared.ok).toBe(true);
    ({ rows } = await killRows());
    expect(rows.map((r) => r.kind)).toEqual(['kill:on', 'kill:off']);
  });

  it('an unattributed ledger row verifies in the hash chain with other entries', async () => {
    appendLedger({ kind: 'note', actor: 'daemon', grantId: null, repo: null, data: { topic: 't', detail: 'd' } });
    setKill(true, { actor: 'leader', via: 'x' });
    setKill(false, { actor: 'leader', via: 'x' });
    expect(ledgerSnapshot().chain).toBe('ok');
  });
});
