import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { imessageStateDir } from '../src/core/integrations/imessage.js';
import { LEADER_REPLIES_LEDGER_FILE, readLeaderRepliesLedger } from '../src/core/comms/leader-replies-ledger.js';
import { readUnifiedInbox } from '../src/core/comms/unified-inbox.js';

const NOW = Date.parse('2026-11-07T12:00:00Z');
const H_FAILED = 'a'.repeat(64);
const H_SENT = 'b'.repeat(64);
const iso = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
const row = (hash: string, status: string, minutesAgo: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ at: iso(minutesAgo), hash, status, ...extra });

let root: string, runsDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ledger-corruption-1079s-'));
  runsDir = join(root, 'runs');
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function writeLedger(lines: string[]): void {
  const dir = imessageStateDir(runsDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, LEADER_REPLIES_LEDGER_FILE), lines.join('\n') + '\n', { mode: 0o600 });
}
const readLedger = () => readLeaderRepliesLedger({ runsDir, now: () => NOW });

describe('leader replies ledger corruption (1079S)', () => {
  it('stays healthy for a fully valid ledger, with a start marker and extra fields', async () => {
    writeLedger([row('start', 'baseline', 90), row(H_SENT, 'pending', 80, { future: 1 }), row(H_SENT, 'sent', 79, { id: 'x' }), '', '   \t ']);
    expect(await readLedger()).toEqual({ state: 'healthy', items: [] });
  });

  it('treats whitespace-only lines as harmless', async () => {
    writeLedger(['  ', row(H_SENT, 'sent', 5), '\t', '']);
    expect((await readLedger()).state).toBe('healthy');
  });

  it('degrades a malformed-only ledger instead of reporting healthy zero', async () => {
    writeLedger(['{not json', 'garbage']);
    expect(await readLedger()).toEqual({ state: 'degraded', items: [] });
  });

  it('degrades when a valid sent row is followed by an invalid trailing line, without inventing items', async () => {
    writeLedger([row(H_SENT, 'pending', 20), row(H_SENT, 'sent', 19), '{"at":']);
    expect(await readLedger()).toEqual({ state: 'degraded', items: [] });
  });

  it('keeps a provable failed item while degrading for a mixed invalid-JSON line', async () => {
    writeLedger([row(H_FAILED, 'pending', 30), '{broken', row(H_FAILED, 'failed', 29)]);
    const result = await readLedger();
    expect(result.state).toBe('degraded');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ hash: H_FAILED, state: 'failed', failedAttempts: 1 });
  });

  it('keeps a provable orphaned item while degrading', async () => {
    writeLedger(['null', row(H_FAILED, 'pending', 180)]);
    const result = await readLedger();
    expect(result.state).toBe('degraded');
    expect(result.items.map((i) => [i.hash, i.state])).toEqual([[H_FAILED, 'orphaned']]);
  });

  it.each([
    ['non-object JSON', '42'],
    ['array record', '[1,2]'],
    ['null record', 'null'],
    ['string record', '"hi"'],
    ['invalid date', JSON.stringify({ at: 'not-a-date', hash: H_SENT, status: 'sent' })],
    ['missing date', JSON.stringify({ hash: H_SENT, status: 'sent' })],
    ['short hash', JSON.stringify({ at: iso(1), hash: 'abc', status: 'sent' })],
    ['uppercase hash', JSON.stringify({ at: iso(1), hash: 'A'.repeat(64), status: 'sent' })],
    ['non-string hash', JSON.stringify({ at: iso(1), hash: 7, status: 'sent' })],
    ['unknown status', JSON.stringify({ at: iso(1), hash: H_SENT, status: 'delivered' })],
    ['non-string status', JSON.stringify({ at: iso(1), hash: H_SENT, status: 1 })],
  ])('degrades on off-contract record: %s', async (_name, line) => {
    writeLedger([row(H_SENT, 'sent', 10), line]);
    expect(await readLedger()).toEqual({ state: 'degraded', items: [] });
  });

  it('never treats a corrupt row as delivery: a bad "sent" does not clear a failed hash', async () => {
    writeLedger([row(H_FAILED, 'failed', 30), JSON.stringify({ at: 'bogus', hash: H_FAILED, status: 'sent' })]);
    const result = await readLedger();
    expect(result.state).toBe('degraded');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ hash: H_FAILED, state: 'failed' });
  });

  it('keeps missing accurate with no ledger file', async () => {
    expect(await readLedger()).toEqual({ state: 'missing', items: [] });
  });

  it('surfaces through the unified inbox as degraded, retaining the valid failed reply', async () => {
    writeLedger([row(H_FAILED, 'pending', 30), 'not json at all', row(H_FAILED, 'failed', 29)]);
    const inbox = await readUnifiedInbox({
      runsDir, busRoot: join(root, 'bus'), now: () => NOW,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readOwnerPair: () => ({ status: 'missing' }),
      readWorkBoard: () => ({ items: [], inbox: 'ok', truncated: false, claims: 'available', coordination: 'available' }),
    });
    expect(inbox.sources['leader-replies']).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter((i) => i.source === 'leader-replies').map((i) => i.id)).toEqual([`leader-replies:${H_FAILED}`]);
  });

  it('inbox reports degraded, not healthy zero, for a malformed-only ledger', async () => {
    writeLedger(['{oops']);
    const inbox = await readUnifiedInbox({
      runsDir, busRoot: join(root, 'bus'), now: () => NOW,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readOwnerPair: () => ({ status: 'missing' }),
      readWorkBoard: () => ({ items: [], inbox: 'ok', truncated: false, claims: 'available', coordination: 'available' }),
    });
    expect(inbox.sources['leader-replies'].state).toBe('degraded');
  });
});
