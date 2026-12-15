import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAIM_NOTICE_CLOCKS_FILENAME,
  CLAIM_NOTICE_PREV_FILENAME,
  CLAIM_NOTICE_SENT_FILENAME,
  CLAIM_NOTICE_STATE_KEY_MAX,
  CLAIM_NOTICE_STATE_MAX_BYTES,
  CLAIM_NOTICE_STATE_MAX_ITEMS,
  CLAIM_NOTICE_STATE_MAX_KEYS,
  CLAIM_NOTICE_STATE_MAX_ROWS,
  CLAIM_NOTICE_STATE_WARN_RATIO,
  claimNoticeStateBacklogItems,
  claimNoticeStateCells,
  scanClaimNoticeLedgerRows,
  scanClaimNoticePrev,
  scanClaimNoticeStore,
} from '../src/core/improve/claim-notice-state-backlog.js';
import { CLAIM_NOTICE_SENT_MAX_KEYS } from '../src/core/fleet/claim-notice-send.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);
const REPO = 'ashlrai/phantom';
const NOW = 1_800_000_000_000;

let home: string;
let savedHome: string | undefined;
let savedRuns: string | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'claim-notice-state-backlog-'));
  savedHome = process.env['HOME'];
  savedRuns = process.env['ASHLR_RUNS_DIR'];
  process.env['HOME'] = home;
  delete process.env['ASHLR_RUNS_DIR'];
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  if (savedRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
  else process.env['ASHLR_RUNS_DIR'] = savedRuns;
  await rm(home, { recursive: true, force: true });
});

/** One sent/clocks ledger row in the writer's v1 shape. */
function ledgerRow(key: string, at = NOW - 60_000, v = 1): string {
  return J({ v, at, key });
}

/** N valid ledger rows with short distinct keys. */
function ledgerRows(count: number, at = NOW - 60_000): string[] {
  const rows: string[] = [];
  for (let i = 0; i < count; i += 1) rows.push(ledgerRow(`key-${i}`, at));
  return rows;
}

/** One prev claims[] row in the reader's claimShape. */
function claimRow(spec: { id?: string; repo?: string; task?: string; agent?: string; claimedAt?: number; expiresAt?: number } = {}): Record<string, unknown> {
  return {
    id: spec.id ?? 'claim-1',
    repo: spec.repo ?? 'ashlrai/phantom',
    task: spec.task ?? 'RQ-TEST',
    agent: spec.agent ?? 'agent-1',
    claimedAt: spec.claimedAt ?? NOW - 3_600_000,
    expiresAt: spec.expiresAt ?? NOW + 3_600_000,
  };
}

/** One prev messages[] row in the reader's messageShape. */
function messageRow(spec: { id?: string; from?: string; to?: string; body?: string; at?: number; expiresAt?: number } = {}): Record<string, unknown> {
  return {
    id: spec.id ?? 'msg-1',
    from: spec.from ?? 'agent-1',
    to: spec.to ?? 'owner',
    body: spec.body ?? 'hello',
    at: spec.at ?? NOW - 60_000,
    expiresAt: spec.expiresAt ?? NOW + 3_600_000,
  };
}

/** A prev snapshot document in the writer's v1 shape. */
function prevDoc(spec: { claims?: unknown; messages?: unknown; asOf?: number; state?: string; v?: number } = {}): string {
  return J({
    v: spec.v ?? 1,
    state: spec.state ?? 'known',
    claims: spec.claims ?? [],
    messages: spec.messages ?? [],
    asOf: spec.asOf ?? NOW - 30_000,
  });
}

/** Write files under <home>/<runsDirName>; returns the runs dir. */
function writeStore(files: Record<string, string>, runsDirName = '.ashlr-runs'): string {
  const dir = join(home, runsDirName);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
  }
  return join(home, runsDirName);
}

const sentPath = (dir: string): string => join(dir, CLAIM_NOTICE_SENT_FILENAME);
const clocksPath = (dir: string): string => join(dir, CLAIM_NOTICE_CLOCKS_FILENAME);
const prevPath = (dir: string): string => join(dir, CLAIM_NOTICE_PREV_FILENAME);

describe('claim-notice-state bounds drift guard', () => {
  it('mirrors the readers\' hard bounds exactly', () => {
    // The fold duplicates the bounds rather than importing the fleet
    // notice machinery into the Tier-1 closure. LEDGER_MAX_BYTES and
    // PREV_MAX_BYTES in src/core/fleet/claim-notice-send.ts are both
    // 4 MiB, SNAPSHOT_MAX_ROWS is 5000 and CLAIM_NOTICE_SENT_MAX_KEYS
    // is 5000 — asserted here so a drift on either side fails loudly.
    expect(CLAIM_NOTICE_STATE_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(CLAIM_NOTICE_STATE_MAX_ROWS).toBe(5000);
    expect(CLAIM_NOTICE_STATE_MAX_KEYS).toBe(CLAIM_NOTICE_SENT_MAX_KEYS);
    expect(CLAIM_NOTICE_STATE_MAX_ITEMS).toBeGreaterThan(0);
    expect(CLAIM_NOTICE_STATE_WARN_RATIO).toBeGreaterThan(0);
    expect(CLAIM_NOTICE_STATE_WARN_RATIO).toBeLessThan(1);
  });
});

describe('scanClaimNoticeLedgerRows — sent', () => {
  it('reports absent for a missing file and trusted for an empty one', () => {
    const missing = join(home, 'no-such-runs');
    expect(scanClaimNoticeLedgerRows(sentPath(missing), 'sent').state).toBe('absent');
    const runsDir = writeStore({ [CLAIM_NOTICE_SENT_FILENAME]: '' });
    const scan = scanClaimNoticeLedgerRows(sentPath(runsDir), 'sent');
    expect(scan.state).toBe('trusted');
    expect(scan.rows).toBe(0);
    expect(scan.validRows).toBe(0);
    expect(scan.bytes).toBe(0);
  });

  it('folds valid rows into rows/census', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_SENT_FILENAME]: [
        ledgerRow('key-a', NOW - 120_000),
        ledgerRow('key-b', NOW - 60_000),
        '',
      ].join('\n') + '\n',
    });
    const scan = scanClaimNoticeLedgerRows(sentPath(runsDir), 'sent', { nowMs: NOW });
    expect(scan.state).toBe('trusted');
    expect(scan.rows).toBe(2);
    expect(scan.validRows).toBe(2);
    expect(scan.invalidRows).toBe(0);
    expect(scan.atMinMs).toBe(NOW - 120_000);
    expect(scan.atMaxMs).toBe(NOW - 60_000);
    expect(scan.futureRows).toBeNull();
  });

  it('marks any invalid row untrusted — one torn line poisons the whole file', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_SENT_FILENAME]: [
        ledgerRow('key-a'),
        '{"v":1,"at":1800000000000,"key":"key-b', // torn tail
        'not json at all',
        ledgerRow('key-c', NOW - 60_000, 2), // wrong schema version
        ledgerRow('key-d', -5), // negative at fails safeInt
        ledgerRow('x'.repeat(CLAIM_NOTICE_STATE_KEY_MAX + 1)), // oversized key
        ledgerRow(''), // empty key fails bounded()
      ].join('\n') + '\n',
    });
    const scan = scanClaimNoticeLedgerRows(sentPath(runsDir), 'sent', { nowMs: NOW });
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toEqual(['invalid-rows']);
    expect(scan.rows).toBe(7);
    expect(scan.validRows).toBe(1);
    expect(scan.invalidRows).toBe(6);
  });

  it('does NOT flag future-dated or over-cap rows for sent — the reader has no such bound', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_SENT_FILENAME]: [
        ledgerRow('key-a', NOW + 86_400_000), // a day in the future: harmless for sent
        ...ledgerRows(CLAIM_NOTICE_STATE_MAX_KEYS), // at the key bound: still trusted on read
      ].join('\n') + '\n',
    });
    const scan = scanClaimNoticeLedgerRows(sentPath(runsDir), 'sent', { nowMs: NOW });
    expect(scan.state).toBe('trusted');
    expect(scan.rows).toBe(CLAIM_NOTICE_STATE_MAX_KEYS + 1);
    expect(scan.causes).toEqual([]);
  });

  it('marks a file over the byte bound oversize without claiming a row census', () => {
    const runsDir = writeStore({ [CLAIM_NOTICE_SENT_FILENAME]: '' });
    const file = sentPath(runsDir);
    // Long keys (bounded at 4096) reach the byte bound with few rows.
    const rows: string[] = [];
    let size = 0;
    const target = CLAIM_NOTICE_STATE_MAX_BYTES + 4096;
    while (size < target) {
      const line = ledgerRow(`k${rows.length}-${'x'.repeat(4000)}`);
      rows.push(line);
      size += line.length + 1;
    }
    writeFileSync(file, rows.join('\n') + '\n');
    const scan = scanClaimNoticeLedgerRows(file, 'sent');
    expect(scan.state).toBe('oversize');
    expect(scan.causes).toEqual(['oversize']);
    expect(scan.bytes).toBeGreaterThan(CLAIM_NOTICE_STATE_MAX_BYTES);
    expect(scan.rows).toBeNull();
    expect(scan.validRows).toBeNull();
  });

  it('marks a non-file or symlinked store unreadable', () => {
    const dir = join(home, '.ashlr-runs');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, CLAIM_NOTICE_SENT_FILENAME));
    expect(scanClaimNoticeLedgerRows(join(dir, CLAIM_NOTICE_SENT_FILENAME), 'sent').state).toBe('unreadable');
    const other = join(home, 'elsewhere');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'real.jsonl'), ledgerRow('k') + '\n');
    const linkDir = join(home, 'link-runs');
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(join(other, 'real.jsonl'), join(linkDir, CLAIM_NOTICE_SENT_FILENAME));
    const scan = scanClaimNoticeLedgerRows(join(linkDir, CLAIM_NOTICE_SENT_FILENAME), 'sent');
    expect(scan.state).toBe('unreadable');
    expect(scan.causes).toEqual(['unreadable']);
  });
});

describe('scanClaimNoticeLedgerRows — clocks', () => {
  it('flags rows-over-cap at the noticeTime bound as untrusted', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(CLAIM_NOTICE_STATE_MAX_KEYS).join('\n') + '\n',
    });
    const scan = scanClaimNoticeLedgerRows(clocksPath(runsDir), 'clocks', { nowMs: NOW });
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toEqual(['rows-over-cap']);
    expect(scan.validRows).toBe(CLAIM_NOTICE_STATE_MAX_KEYS);
  });

  it('flags future-dated rows — noticeTime throws for their keys', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_CLOCKS_FILENAME]: [
        ledgerRow('key-future', NOW + 3_600_000),
        ledgerRow('key-fresh', NOW + 30_000), // inside the skew allowance
        ledgerRow('key-past', NOW - 60_000),
      ].join('\n') + '\n',
    });
    const scan = scanClaimNoticeLedgerRows(clocksPath(runsDir), 'clocks', { nowMs: NOW });
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toEqual(['future-rows']);
    expect(scan.futureRows).toBe(1);
  });

  it('stays trusted below both consumer bounds', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_CLOCKS_FILENAME]: [
        ledgerRow('key-a', NOW - 60_000),
        ledgerRow('key-b', NOW + 30_000),
      ].join('\n') + '\n',
    });
    const scan = scanClaimNoticeLedgerRows(clocksPath(runsDir), 'clocks', { nowMs: NOW });
    expect(scan.state).toBe('trusted');
    expect(scan.futureRows).toBe(0);
    expect(scan.causes).toEqual([]);
  });
});

describe('scanClaimNoticePrev', () => {
  it('reports absent for a missing file and trusted for a valid snapshot', () => {
    const missing = join(home, 'no-such-runs');
    expect(scanClaimNoticePrev(prevPath(missing)).state).toBe('absent');
    const runsDir = writeStore({
      [CLAIM_NOTICE_PREV_FILENAME]: prevDoc({
        claims: [claimRow({ id: 'c1' }), claimRow({ id: 'c2' })],
        messages: [messageRow({ id: 'm1' })],
      }),
    });
    const scan = scanClaimNoticePrev(prevPath(runsDir));
    expect(scan.state).toBe('trusted');
    expect(scan.claims).toBe(2);
    expect(scan.badClaims).toBe(0);
    expect(scan.messages).toBe(1);
    expect(scan.badMessages).toBe(0);
    expect(scan.bytes).toBeGreaterThan(0);
  });

  it('treats an empty claims/messages snapshot as trusted', () => {
    const runsDir = writeStore({ [CLAIM_NOTICE_PREV_FILENAME]: prevDoc({ state: 'unknown' }) });
    const scan = scanClaimNoticePrev(prevPath(runsDir));
    expect(scan.state).toBe('trusted');
    expect(scan.claims).toBe(0);
    expect(scan.messages).toBe(0);
  });

  it('marks unparseable JSON untrusted', () => {
    const runsDir = writeStore({ [CLAIM_NOTICE_PREV_FILENAME]: '{"v":1,"state":"known"' });
    const scan = scanClaimNoticePrev(prevPath(runsDir));
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toEqual(['unparseable']);
  });

  it('marks a non-object JSON value untrusted', () => {
    const runsDir = writeStore({ [CLAIM_NOTICE_PREV_FILENAME]: '[1,2,3]' });
    const scan = scanClaimNoticePrev(prevPath(runsDir));
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toEqual(['not-a-record']);
  });

  it('names every contract deviation as a cause', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_PREV_FILENAME]: prevDoc({
        v: 2,
        state: 'bogus',
        asOf: -1,
        claims: 'not-an-array',
        messages: [messageRow({ id: 'm1' }), { id: 'bad' }],
      }),
    });
    const scan = scanClaimNoticePrev(prevPath(runsDir));
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toEqual([
      'asof-invalid', 'claims-not-array', 'message-rows-invalid', 'state-invalid', 'v-mismatch',
    ]);
    expect(scan.messages).toBe(2);
    expect(scan.badMessages).toBe(1);
    expect(scan.claims).toBeNull();
    expect(scan.badClaims).toBeNull();
  });

  it('flags claims and messages over the row bound separately', () => {
    const claims = Array.from({ length: CLAIM_NOTICE_STATE_MAX_ROWS + 1 }, (_, i) => claimRow({ id: `c${i}` }));
    const runsDir = writeStore({ [CLAIM_NOTICE_PREV_FILENAME]: prevDoc({ claims }) });
    const scan = scanClaimNoticePrev(prevPath(runsDir));
    expect(scan.state).toBe('untrusted');
    expect(scan.causes).toContain('claims-over-cap');
    expect(scan.claims).toBe(CLAIM_NOTICE_STATE_MAX_ROWS + 1);
  });

  it('marks a file over the byte bound oversize without claiming a census', () => {
    const runsDir = writeStore({ [CLAIM_NOTICE_PREV_FILENAME]: '' });
    const file = prevPath(runsDir);
    // Message bodies near the 8192-char bound reach 4 MiB with ~500 rows.
    const messages = Array.from({ length: 520 }, (_, i) =>
      messageRow({ id: `m${i}`, body: 'x'.repeat(8000) }));
    writeFileSync(file, prevDoc({ messages }));
    const scan = scanClaimNoticePrev(file);
    expect(scan.state).toBe('oversize');
    expect(scan.causes).toEqual(['oversize']);
    expect(scan.bytes).toBeGreaterThan(CLAIM_NOTICE_STATE_MAX_BYTES);
    expect(scan.claims).toBeNull();
    expect(scan.messages).toBeNull();
  });

  it('marks a non-file or symlinked store unreadable', () => {
    const dir = join(home, '.ashlr-runs');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, CLAIM_NOTICE_PREV_FILENAME));
    expect(scanClaimNoticePrev(join(dir, CLAIM_NOTICE_PREV_FILENAME)).state).toBe('unreadable');
    const other = join(home, 'elsewhere');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'real.json'), prevDoc());
    const linkDir = join(home, 'link-runs');
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(join(other, 'real.json'), join(linkDir, CLAIM_NOTICE_PREV_FILENAME));
    const scan = scanClaimNoticePrev(join(linkDir, CLAIM_NOTICE_PREV_FILENAME));
    expect(scan.state).toBe('unreadable');
    expect(scan.causes).toEqual(['unreadable']);
  });
});

describe('scanClaimNoticeStore dispatch', () => {
  it('routes each store id to its own scan', () => {
    const dir = join(home, 'empty-runs');
    expect(scanClaimNoticeStore('prev', prevPath(dir)).store).toBe('prev');
    expect(scanClaimNoticeStore('sent', sentPath(dir)).store).toBe('sent');
    expect(scanClaimNoticeStore('clocks', clocksPath(dir)).store).toBe('clocks');
  });
});

describe('claimNoticeStateCells', () => {
  it('emits nothing for absent or below-threshold trusted scans', () => {
    expect(claimNoticeStateCells(scanClaimNoticePrev(join(home, 'nope', CLAIM_NOTICE_PREV_FILENAME)))).toEqual([]);
    const runsDir = writeStore({
      [CLAIM_NOTICE_SENT_FILENAME]: ledgerRows(3).join('\n') + '\n',
      [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(2).join('\n') + '\n',
      [CLAIM_NOTICE_PREV_FILENAME]: prevDoc({ claims: [claimRow()] }),
    });
    for (const store of ['prev', 'sent', 'clocks'] as const) {
      const file = store === 'prev' ? prevPath(runsDir) : store === 'sent' ? sentPath(runsDir) : clocksPath(runsDir);
      const scan = scanClaimNoticeStore(store, file, { nowMs: NOW });
      expect(scan.state).toBe('trusted');
      expect(claimNoticeStateCells(scan)).toEqual([]);
    }
  });

  it('emits one store-untrusted cell naming every cause per store', () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_SENT_FILENAME]: 'garbage{{{\n',
      [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(CLAIM_NOTICE_STATE_MAX_KEYS).join('\n') + '\n',
      [CLAIM_NOTICE_PREV_FILENAME]: '{"v":2}\n',
    });
    const sent = claimNoticeStateCells(scanClaimNoticeLedgerRows(sentPath(runsDir), 'sent'));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.kind).toBe('store-untrusted');
    expect(sent[0]!.causes).toEqual(['invalid-rows']);
    const clocks = claimNoticeStateCells(scanClaimNoticeLedgerRows(clocksPath(runsDir), 'clocks', { nowMs: NOW }));
    expect(clocks[0]!.causes).toEqual(['rows-over-cap']);
    const prev = claimNoticeStateCells(scanClaimNoticePrev(prevPath(runsDir)));
    expect(prev[0]!.causes).toEqual(['v-mismatch', 'state-invalid', 'asof-invalid', 'claims-not-array', 'messages-not-array'].sort());
  });

  it('emits capacity-bytes at the warn ratio and capacity-rows independently', () => {
    // Byte pressure on sent: long keys reach 75% of 4 MiB with ~800 rows.
    const warnBytes = Math.ceil(CLAIM_NOTICE_STATE_MAX_BYTES * CLAIM_NOTICE_STATE_WARN_RATIO);
    const rows: string[] = [];
    let size = 0;
    while (size < warnBytes) {
      const line = ledgerRow(`k${rows.length}-${'x'.repeat(3900)}`);
      rows.push(line);
      size += line.length + 1;
    }
    const runsDir = writeStore({ [CLAIM_NOTICE_SENT_FILENAME]: rows.join('\n') + '\n' });
    const scan = scanClaimNoticeLedgerRows(sentPath(runsDir), 'sent');
    expect(scan.state).toBe('trusted');
    expect(scan.bytes!).toBeGreaterThanOrEqual(warnBytes);
    expect(scan.bytes!).toBeLessThan(CLAIM_NOTICE_STATE_MAX_BYTES);
    const cells = claimNoticeStateCells(scan);
    expect(cells.map((c) => c.kind)).toEqual(['capacity-bytes']);
    expect(cells[0]!.bytesRatio!).toBeGreaterThanOrEqual(CLAIM_NOTICE_STATE_WARN_RATIO);

    // Row pressure on clocks: 75% of the key bound warns before the hard cap.
    const rowCount = Math.ceil(CLAIM_NOTICE_STATE_MAX_KEYS * CLAIM_NOTICE_STATE_WARN_RATIO);
    const runsDir2 = writeStore({ [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(rowCount).join('\n') + '\n' });
    const scan2 = scanClaimNoticeLedgerRows(clocksPath(runsDir2), 'clocks', { nowMs: NOW });
    expect(scan2.state).toBe('trusted');
    const cells2 = claimNoticeStateCells(scan2);
    expect(cells2.map((c) => c.kind)).toEqual(['capacity-rows']);
    expect(cells2[0]!.rowsRatio!).toBeGreaterThanOrEqual(CLAIM_NOTICE_STATE_WARN_RATIO);

    // Prev row pressure: claims at 75% of SNAPSHOT_MAX_ROWS.
    const claimCount = Math.ceil(CLAIM_NOTICE_STATE_MAX_ROWS * CLAIM_NOTICE_STATE_WARN_RATIO);
    const runsDir3 = writeStore({
      [CLAIM_NOTICE_PREV_FILENAME]: prevDoc({
        claims: Array.from({ length: claimCount }, (_, i) => claimRow({ id: `c${i}` })),
      }),
    });
    const scan3 = scanClaimNoticePrev(prevPath(runsDir3));
    expect(scan3.state).toBe('trusted');
    const cells3 = claimNoticeStateCells(scan3);
    expect(cells3.map((c) => c.kind)).toEqual(['capacity-rows']);
    expect(cells3[0]!.rowsRatio!).toBeCloseTo(claimCount / CLAIM_NOTICE_STATE_MAX_ROWS, 5);
  });
});

describe('claimNoticeStateBacklogItems', () => {
  it('emits a store-untrusted item per broken store with stable ids', async () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_PREV_FILENAME]: '{"v":1,"state":"known"',
      [CLAIM_NOTICE_SENT_FILENAME]: 'garbage{{{\n',
      [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(CLAIM_NOTICE_STATE_MAX_KEYS).join('\n') + '\n',
    });
    const items = await claimNoticeStateBacklogItems({ repo: REPO, runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(3);
    const byArea = new Map(items.map((i) => [i.area, i]));
    const prev = byArea.get('claim-notice-prev-store-untrusted')!;
    expect(prev.priority).toBe(3);
    expect(prev.repo).toBe(REPO);
    expect(prev.prompt).toContain('unparseable');
    expect(prev.prompt).toContain('prev-unavailable');
    expect(validBacklogItem(prev)).not.toBeNull();
    const sent = byArea.get('claim-notice-sent-store-untrusted')!;
    expect(sent.prompt).toContain('invalid-rows');
    expect(sent.prompt).toContain('ledger-unavailable');
    expect(validBacklogItem(sent)).not.toBeNull();
    const clocks = byArea.get('claim-notice-clocks-store-untrusted')!;
    expect(clocks.prompt).toContain('rows-over-cap');
    expect(clocks.prompt).toContain('notice clock capacity');
    expect(validBacklogItem(clocks)).not.toBeNull();

    const again = await claimNoticeStateBacklogItems({ repo: REPO, runsDir, now: new Date(NOW) });
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('emits capacity items with measured ratios', async () => {
    const rowCount = Math.ceil(CLAIM_NOTICE_STATE_MAX_KEYS * CLAIM_NOTICE_STATE_WARN_RATIO);
    const runsDir = writeStore({ [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(rowCount).join('\n') + '\n' });
    const items = await claimNoticeStateBacklogItems({ repo: REPO, runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.area).toBe('claim-notice-clocks-capacity-rows');
    expect(items[0]!.prompt).toContain(`${rowCount} rows`);
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('stays quiet on missing, empty, healthy and non-fleet stores', async () => {
    expect(await claimNoticeStateBacklogItems({ repo: REPO, runsDir: join(home, 'nope'), now: new Date(NOW) })).toEqual([]);
    const empty = writeStore({}, 'empty-runs');
    expect(await claimNoticeStateBacklogItems({ repo: REPO, runsDir: empty, now: new Date(NOW) })).toEqual([]);
    const healthy = writeStore({
      [CLAIM_NOTICE_SENT_FILENAME]: ledgerRows(4).join('\n') + '\n',
      [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(2).join('\n') + '\n',
      [CLAIM_NOTICE_PREV_FILENAME]: prevDoc({ claims: [claimRow()] }),
    }, 'healthy-runs');
    expect(await claimNoticeStateBacklogItems({ repo: REPO, runsDir: healthy, now: new Date(NOW) })).toEqual([]);
    // Repo gate: the stores describe this install only.
    const bad = writeStore({ [CLAIM_NOTICE_SENT_FILENAME]: 'garbage{{{\n' }, 'bad-runs');
    expect(await claimNoticeStateBacklogItems({ repo: 'ashlrai/other', runsDir: bad, now: new Date(NOW) })).toEqual([]);
    expect(await claimNoticeStateBacklogItems({ repo: 'other', runsDir: bad, now: new Date(NOW) })).toEqual([]);
    expect(await claimNoticeStateBacklogItems({ repo: '', runsDir: bad, now: new Date(NOW) })).toEqual([]);
    expect(await claimNoticeStateBacklogItems({ repo: 'not a repo!!', runsDir: bad, now: new Date(NOW) })).toEqual([]);
  });

  it('honors ASHLR_RUNS_DIR and homeDir resolution', async () => {
    const custom = join(home, 'custom-runs');
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, CLAIM_NOTICE_SENT_FILENAME), 'garbage{{{\n');
    process.env['ASHLR_RUNS_DIR'] = custom;
    expect(await claimNoticeStateBacklogItems({ repo: REPO, now: new Date(NOW) })).toHaveLength(1);
    delete process.env['ASHLR_RUNS_DIR'];

    const altHome = join(home, 'alt-home');
    mkdirSync(join(altHome, '.ashlr-runs'), { recursive: true });
    writeFileSync(join(altHome, '.ashlr-runs', CLAIM_NOTICE_CLOCKS_FILENAME), 'garbage{{{\n');
    expect(await claimNoticeStateBacklogItems({ repo: REPO, homeDir: altHome, now: new Date(NOW) })).toHaveLength(1);
    expect(await claimNoticeStateBacklogItems({ repo: REPO, homeDir: join(home, 'empty-home'), now: new Date(NOW) })).toEqual([]);
  });

  it('caps emitted items at the limit', async () => {
    const runsDir = writeStore({
      [CLAIM_NOTICE_PREV_FILENAME]: '{"v":1,"state":"known"',
      [CLAIM_NOTICE_SENT_FILENAME]: 'garbage{{{\n',
      [CLAIM_NOTICE_CLOCKS_FILENAME]: ledgerRows(CLAIM_NOTICE_STATE_MAX_KEYS).join('\n') + '\n',
    });
    const items = await claimNoticeStateBacklogItems({ repo: REPO, runsDir, now: new Date(NOW) });
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    const limited = await claimNoticeStateBacklogItems({ repo: REPO, runsDir, now: new Date(NOW), limit: 2 });
    expect(limited).toHaveLength(2);
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });
});

describe('discoverBacklog integration [improve-claim-notice-state-backlog]', () => {
  it('surfaces store health through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // discoverBacklog calls the feed with no path overrides, so the feed
      // resolves <home>/.ashlr-runs — HOME is this test's temp dir.
      writeStore({
        [CLAIM_NOTICE_PREV_FILENAME]: '{"v":1,"state":"known"',
        [CLAIM_NOTICE_SENT_FILENAME]: 'garbage{{{\n',
      });
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') {
          return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        }
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const landed = first.items.filter((i) => i.id.startsWith('claim-notice-'));
      expect(landed).toHaveLength(2);
      expect(new Set(landed.map((i) => i.area))).toEqual(new Set([
        'claim-notice-prev-store-untrusted',
        'claim-notice-sent-store-untrusted',
      ]));
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(landed)).toBe(landed.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('claim-notice-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('claim-notice-'))).toHaveLength(landed.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
