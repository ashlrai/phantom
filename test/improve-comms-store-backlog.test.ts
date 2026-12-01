import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMMS_STORE_MIN_RECURRING,
  COMMS_STORE_READ_MAX,
  commsStoreBacklogItems,
  foldCommsArchiveRows,
  foldCommsDraftsRows,
  foldCommsOwnerThreadRows,
  foldCommsSendLogRows,
} from '../src/core/improve/comms-store-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const REPO = 'ashlrai/phantom';
const J = (o: unknown): string => JSON.stringify(o);

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'comms-store-backlog-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures — one contract-valid row per ledger, overrides merge last.
// ---------------------------------------------------------------------------

function draftLine(spec: Record<string, unknown> = {}): string {
  return J({
    id: 'c-0123456789abcdef',
    status: 'pending',
    transport: 'email',
    recipient: 'reviewer@example.com',
    subject: 'Re: quarterly sync',
    body: 'Sounds good — sending notes over.',
    messageId: '<m1@example.com>',
    createdAt: '2026-11-20T12:00:00.000Z',
    ...spec,
  });
}

function sentDraftLine(spec: Record<string, unknown> = {}): string {
  return draftLine({ status: 'sent', resolvedAt: '2026-11-20T13:00:00.000Z', ...spec });
}

function sendLogLine(spec: Record<string, unknown> = {}): string {
  return J({
    at: '2026-11-20T14:00:00.000Z',
    transport: 'email',
    recipient: 'reviewer@example.com',
    credentialHandle: null,
    result: 'sent',
    ...spec,
  });
}

function archiveLine(spec: Record<string, unknown> = {}): string {
  return J({ id: 'msg-0001', at: '2026-11-20T10:00:00.000Z', subject: 'Hello', ...spec });
}

function noticeLine(spec: Record<string, unknown> = {}): string {
  return J({
    at: '2026-11-20T12:00:01.000Z',
    kind: 'draft',
    draftId: 'c-0123456789abcdef',
    transport: 'email',
    recipient: 'reviewer@example.com',
    ...spec,
  });
}

/** Write ledger files into <home>/<storeName>/ and return the store dir. */
function writeStore(files: Record<string, string[]>, storeName = 'comms-agent'): string {
  const dir = join(home, storeName);
  mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) {
    writeFileSync(join(dir, name), lines.join('\n') + '\n');
  }
  return dir;
}

const corrupt = (n: number): string[] => Array.from({ length: n }, (_, i) => `corrupt-line-${i}`);

// ---------------------------------------------------------------------------
// Folds — each mirrors its ledger's own reader gates.
// ---------------------------------------------------------------------------

describe('foldCommsDraftsRows', () => {
  it('keeps contract-valid rows out of the tally, collects their ids, classifies drops', () => {
    const { tally, draftIds } = foldCommsDraftsRows([
      draftLine(),
      sentDraftLine({ id: 'c-ffffffffffffffff' }),
      '',
      'not json at all',
      J([1, 2, 3]),
      draftLine({ transport: 'carrier-pigeon' }),
      draftLine({ status: 'sent' }), // sent without resolvedAt
      draftLine({ status: 'queued' }),
      draftLine({ body: `key ${['sk', 'ABCDEFGHIJKLMNOP'].join('-')} inside` }),
      draftLine({ messageId: 42 }),
    ].join('\n'));
    // Two valid + one blank kept/skipped; seven lines drop:
    // 1 unparseable, 6 off-contract.
    expect(tally.total).toBe(7);
    expect(tally.byClass).toEqual({ unparseable: 1, 'off-contract': 6 });
    expect(tally.examples['unparseable']).toEqual([4]);
    expect(draftIds).toEqual(new Set(['c-0123456789abcdef', 'c-ffffffffffffffff']));
  });
});

describe('foldCommsSendLogRows', () => {
  it('mirrors readSendLog: result/transport/recipient only — at and credentialHandle stay unchecked', () => {
    const tally = foldCommsSendLogRows([
      sendLogLine(),
      sendLogLine({ result: 'refused' }),
      sendLogLine({ transport: 'smoke-signal' }),
      sendLogLine({ recipient: 7 }),
      J('just a string'),
      '{broken',
      // readSendLog never checks `at` or `credentialHandle` — these stay valid.
      J({ result: 'sent', transport: 'bus', recipient: 'lane-1' }),
      J({ result: 'sent', transport: 'slack', recipient: 'chan', credentialHandle: 'not-a-handle', at: 'garbage' }),
    ].join('\n'));
    // 8 non-blank lines: 5 drop (refused result, bad transport, numeric
    // recipient, string row, unparseable), 3 stay valid.
    expect(tally.total).toBe(5);
    expect(tally.byClass).toEqual({ unparseable: 1, 'off-contract': 4 });
  });
});

describe('foldCommsArchiveRows', () => {
  it('mirrors readArchiveIds: a parsed object with a non-empty string id', () => {
    const tally = foldCommsArchiveRows([
      archiveLine(),
      archiveLine({ id: 'msg-0002', extra: { nested: true } }),
      archiveLine({ id: '' }),
      archiveLine({ id: 99 }),
      J({ subject: 'no id field' }),
      '[1,2,3]',
      'broken{',
    ].join('\n'));
    // 7 non-blank lines: 2 valid, 5 drop.
    expect(tally.total).toBe(5);
    expect(tally.byClass).toEqual({ unparseable: 1, 'off-contract': 4 });
  });
});

describe('foldCommsOwnerThreadRows', () => {
  it('mirrors the OwnerThreadNotice producer contract and collects notice draftIds', () => {
    const { tally, draftIds } = foldCommsOwnerThreadRows([
      noticeLine(),
      noticeLine({ draftId: 'c-ffffffffffffffff', transport: 'imessage' }),
      noticeLine({ kind: 'note' }),
      noticeLine({ draftId: '' }),
      noticeLine({ transport: 'pigeon' }),
      J({ at: 'x' }), // missing kind/draftId/transport/recipient
      'torn{',
    ].join('\n'));
    // 7 non-blank lines: 2 valid, 5 drop.
    expect(tally.total).toBe(5);
    expect(tally.byClass).toEqual({ unparseable: 1, 'off-contract': 4 });
    expect(draftIds).toEqual(new Set(['c-0123456789abcdef', 'c-ffffffffffffffff']));
  });
});

// ---------------------------------------------------------------------------
// commsStoreBacklogItems — emit bars, repo gate, orphan cross-check.
// ---------------------------------------------------------------------------

describe('commsStoreBacklogItems', () => {
  it('emits one item per damaged ledger only at the emit bar, fleet repo only', async () => {
    const quiet = writeStore({ 'drafts.jsonl': [draftLine(), ...corrupt(2)] });
    expect(await commsStoreBacklogItems({ repo: REPO, storeDir: quiet })).toEqual([]);

    const store = writeStore({
      'drafts.jsonl': [draftLine(), ...corrupt(COMMS_STORE_MIN_RECURRING)],
      'send-log.jsonl': [sendLogLine(), ...corrupt(COMMS_STORE_MIN_RECURRING)],
      'archive.jsonl': [archiveLine(), ...corrupt(COMMS_STORE_MIN_RECURRING)],
      'owner-thread.jsonl': [noticeLine(), ...corrupt(COMMS_STORE_MIN_RECURRING)],
    });
    expect(await commsStoreBacklogItems({ repo: 'someone/else', storeDir: store })).toEqual([]);
    expect(await commsStoreBacklogItems({ repo: 'not a repo', storeDir: store })).toEqual([]);

    const items = await commsStoreBacklogItems({ repo: 'AshlrAI/Phantom', storeDir: store });
    // Four damaged ledgers → four drop cells; the notices all name the
    // one surviving draft id, so no orphan cell.
    expect(items).toHaveLength(4);
    const areas = items.map((i) => i.area).sort();
    expect(areas).toEqual([
      'comms-store-archive-dropped',
      'comms-store-drafts-dropped',
      'comms-store-owner-thread-damaged',
      'comms-store-send-log-dropped',
    ]);
    for (const item of items) {
      expect(item).toMatchObject({ repo: 'AshlrAI/Phantom', priority: 3 });
      expect(item.id).toMatch(/^comms-store-[a-z-]+-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
    }
  });

  it('never emits ledger field content into the prompt', async () => {
    const store = writeStore({
      'drafts.jsonl': [
        draftLine({ recipient: 'SECRET-TO@example.com', subject: 'SECRET-SUBJECT', body: 'SECRET-BODY', messageId: 'SECRET-MSG' }),
        ...corrupt(COMMS_STORE_MIN_RECURRING),
      ],
    });
    const items = await commsStoreBacklogItems({ repo: REPO, storeDir: store });
    expect(items).toHaveLength(1);
    const prompt = items[0]!.prompt;
    for (const secret of ['SECRET-TO', 'SECRET-SUBJECT', 'SECRET-BODY', 'SECRET-MSG', 'reviewer@example.com', 'quarterly sync']) {
      expect(prompt).not.toContain(secret);
    }
    expect(prompt).toContain('drafts.jsonl');
    expect(prompt).toContain('unparseable JSON');
  });

  it('yields nothing for a missing store and derives stable ids', async () => {
    expect(await commsStoreBacklogItems({ repo: REPO, storeDir: join(home, 'nope') })).toEqual([]);
    const store = writeStore({ 'drafts.jsonl': corrupt(COMMS_STORE_MIN_RECURRING) });
    const first = await commsStoreBacklogItems({ repo: REPO, storeDir: store });
    const second = await commsStoreBacklogItems({ repo: REPO, storeDir: store });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default store path under the runs dir', async () => {
    writeStore({ 'drafts.jsonl': corrupt(COMMS_STORE_MIN_RECURRING) }, join('custom-runs', 'comms-agent'));
    const items = await commsStoreBacklogItems({ repo: REPO, runsDir: join(home, 'custom-runs') });
    expect(items).toHaveLength(1);
  });

  it('states truncation as a lower bound, never an oversize item', async () => {
    const store = writeStore({ 'send-log.jsonl': corrupt(20) });
    await truncate(join(store, 'send-log.jsonl'), COMMS_STORE_READ_MAX + 64);
    const items = await commsStoreBacklogItems({ repo: REPO, storeDir: store });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('emits the orphan cell only when the drafts read proves absence', async () => {
    const orphanNotices = [
      noticeLine({ draftId: 'c-aaaaaaaaaaaaaaaa' }),
      noticeLine({ draftId: 'c-bbbbbbbbbbbbbbbb' }),
      noticeLine({ draftId: 'c-cccccccccccccccc' }),
      noticeLine(), // names the surviving draft — not an orphan
    ];
    // Drafts store holds only c-0123456789abcdef → three orphans.
    const store = writeStore({
      'drafts.jsonl': [draftLine()],
      'owner-thread.jsonl': orphanNotices,
    });
    const items = await commsStoreBacklogItems({ repo: REPO, storeDir: store });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'comms-store-owner-thread-orphan', priority: 3 });
    expect(items[0]!.prompt).toContain('3 owner notice(s)');
    expect(items[0]!.prompt).toContain('complete');

    // Below the orphan bar → silent.
    const few = writeStore({
      'drafts.jsonl': [draftLine()],
      'owner-thread.jsonl': orphanNotices.slice(0, 2),
    });
    expect(await commsStoreBacklogItems({ repo: REPO, storeDir: few })).toEqual([]);

    // A verified-absent drafts store orphans every notice.
    const noDrafts = writeStore({ 'owner-thread.jsonl': orphanNotices });
    const missing = await commsStoreBacklogItems({ repo: REPO, storeDir: noDrafts });
    expect(missing.map((i) => i.area)).toEqual(['comms-store-owner-thread-orphan']);
    expect(missing[0]!.prompt).toContain('missing');
  });

  it('keeps the orphan cell silent when the drafts tail cannot prove absence', async () => {
    const store = writeStore({
      'drafts.jsonl': [draftLine(), ...corrupt(20)],
      'owner-thread.jsonl': [
        noticeLine({ draftId: 'c-aaaaaaaaaaaaaaaa' }),
        noticeLine({ draftId: 'c-bbbbbbbbbbbbbbbb' }),
        noticeLine({ draftId: 'c-cccccccccccccccc' }),
      ],
    });
    // Truncate drafts.jsonl past the retained bound: the tail window no
    // longer proves which draft ids survive → orphaning stays unknown.
    await truncate(join(store, 'drafts.jsonl'), COMMS_STORE_READ_MAX + 64);
    const items = await commsStoreBacklogItems({ repo: REPO, storeDir: store });
    expect(items.map((i) => i.area)).not.toContain('comms-store-owner-thread-orphan');
    // The drafts damage cell may still fire on the retained slice; the
    // assertion above is the contract — orphan evidence needs a whole read.
  });

  it('appends comms-store items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      process.env['ASHLR_RUNS_DIR'] = join(home, 'runs');
      writeStore({ 'drafts.jsonl': corrupt(COMMS_STORE_MIN_RECURRING) }, join('runs', 'comms-agent'));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const landed = first.items.filter((i) => i.id.startsWith('comms-store-'));
      expect(landed.length).toBeGreaterThanOrEqual(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(landed)).toBe(landed.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('comms-store-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('comms-store-'))).toHaveLength(landed.length);
    } finally {
      vi.useRealTimers();
      delete process.env['ASHLR_RUNS_DIR'];
    }
  });
});
