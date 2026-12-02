import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DRAFTS_MIN_DROPPED,
  DRAFTS_READ_MAX,
  draftsBacklogItems,
  foldDraftsRows,
} from '../src/core/improve/drafts-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const REPO = 'ashlrai/phantom';
const J = (o: unknown): string => JSON.stringify(o);

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'drafts-backlog-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The writer's digest recipe (cos/drafts.ts draftDigest), recomputed for fixtures. */
function digestOf(to: string, subject: string, body: string): string {
  return createHash('sha256').update(`${to}\n${subject}\n${body}`).digest('hex');
}

/**
 * One Draft-shaped row. Overrides merge last so a fixture can break any
 * single contract field; `digest: null` writes a literal wrong digest.
 */
function draftLine(spec: {
  id?: string; status?: string; channel?: string; to?: string; subject?: string;
  body?: string; source?: string; digest?: string | null; createdAt?: string;
  decidedAt?: unknown; extra?: Record<string, unknown>;
} = {}): string {
  const to = spec.to ?? 'reviewer@example.com';
  const subject = spec.subject ?? 'Quarterly sync notes';
  const body = spec.body ?? 'Thanks for the review — notes attached.';
  const source = spec.source ?? 'outbox/reply-01.txt';
  const record: Record<string, unknown> = {
    id: spec.id ?? 'd-0123456789abcdef',
    status: spec.status ?? 'pending',
    channel: spec.channel ?? 'email',
    to,
    subject,
    body,
    source,
    digest: spec.digest === null ? 'f'.repeat(64) : (spec.digest ?? digestOf(to, subject, body)),
    createdAt: spec.createdAt ?? '2026-11-20T12:00:00.000Z',
  };
  if (spec.decidedAt !== undefined) record['decidedAt'] = spec.decidedAt;
  return J({ ...record, ...spec.extra });
}

/** Write ledger text to <home>/<runsDirName>/drafts/drafts.jsonl and return its path. */
function writeDrafts(lines: string[], runsDirName = 'runs'): string {
  const dir = join(home, runsDirName, 'drafts');
  const file = join(dir, 'drafts.jsonl');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

describe('foldDraftsRows', () => {
  it('keeps usable records out of the tally and classifies every drop class', () => {
    const tally = foldDraftsRows([
      draftLine(),
      draftLine({ id: 'd-ffffffffffffffff', status: 'approved', decidedAt: '2026-11-21T00:00:00.000Z' }),
      '',
      'not json at all',
      J([1, 2, 3]),
      draftLine({ id: 'bad-id' }),
      draftLine({ status: 'sent' }),
      draftLine({ channel: 'sms' }),
      draftLine({ createdAt: 'not-a-date' }),
      draftLine({ decidedAt: 42 }),
      draftLine({ digest: null }),
      draftLine({ body: 'token AKIAIOSFODNN7EXAMPLE inside' }),
    ].join('\n'));
    // Two valid records + one blank are kept/skipped; nine lines drop:
    // 1 unparseable, 6 off-contract, 1 digest-mismatch, 1 secret-shape.
    expect(tally.total).toBe(9);
    expect(tally.byClass).toEqual({
      unparseable: 1,
      'off-contract': 6,
      'digest-mismatch': 1,
      'secret-shape': 1,
    });
    expect(tally.examples['unparseable']).toEqual([4]);
    expect(tally.examples['digest-mismatch']).toEqual([11]);
    expect(tally.examples['secret-shape']).toEqual([12]);
  });

  it('caps example line numbers per class', () => {
    const bad = Array.from({ length: 8 }, (_, i) => `broken-${i}`);
    const tally = foldDraftsRows(bad.join('\n'));
    expect(tally.total).toBe(8);
    expect(tally.examples['unparseable']).toHaveLength(5);
  });
});

describe('draftsBacklogItems', () => {
  const droppedLines = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => `corrupt-line-${i}`);

  it('emits one dropped-records item only at the emit bar, fleet repo only', async () => {
    // Below the bar: two dropped lines among valid records → nothing.
    const quiet = writeDrafts([draftLine(), ...droppedLines(2)]);
    expect(await draftsBacklogItems({ repo: REPO, journalPath: quiet })).toEqual([]);

    const file = writeDrafts([draftLine(), ...droppedLines(DRAFTS_MIN_DROPPED)]);
    expect(await draftsBacklogItems({ repo: 'someone/else', journalPath: file })).toEqual([]);
    expect(await draftsBacklogItems({ repo: 'not a repo', journalPath: file })).toEqual([]);
    const items = await draftsBacklogItems({ repo: 'AshlrAI/Phantom', journalPath: file });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      repo: 'AshlrAI/Phantom',
      area: 'drafts-store-dropped',
      priority: 3,
    });
    expect(items[0]!.id).toMatch(/^drafts-dropped-[0-9a-f]{16}$/);
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('never emits draft field content into the prompt', async () => {
    const file = writeDrafts([
      draftLine({ to: 'SECRET-TO@example.com', subject: 'SECRET-SUBJECT', body: 'SECRET-BODY', source: 'SECRET-SOURCE' }),
      ...droppedLines(DRAFTS_MIN_DROPPED),
    ]);
    const items = await draftsBacklogItems({ repo: REPO, journalPath: file });
    expect(items).toHaveLength(1);
    const prompt = items[0]!.prompt;
    for (const secret of ['SECRET-TO', 'SECRET-SUBJECT', 'SECRET-BODY', 'SECRET-SOURCE', 'reviewer@example.com', 'Quarterly sync notes']) {
      expect(prompt).not.toContain(secret);
    }
    expect(prompt).toContain(String(DRAFTS_MIN_DROPPED));
    expect(prompt).toContain('unparseable JSON');
  });

  it('yields nothing for a missing file and derives stable ids', async () => {
    expect(await draftsBacklogItems({ repo: REPO, journalPath: join(home, 'nope.jsonl') })).toEqual([]);
    const file = writeDrafts(droppedLines(DRAFTS_MIN_DROPPED));
    const first = await draftsBacklogItems({ repo: REPO, journalPath: file });
    const second = await draftsBacklogItems({ repo: REPO, journalPath: file });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default ledger path under the runs dir', async () => {
    writeDrafts(droppedLines(DRAFTS_MIN_DROPPED), 'custom-runs');
    const items = await draftsBacklogItems({ repo: REPO, runsDir: join(home, 'custom-runs') });
    expect(items).toHaveLength(1);
  });

  it('states truncation as a lower bound, never an oversize item', async () => {
    // Pad past the retained bound with NUL bytes: the tail window keeps the
    // newest complete lines plus one giant unparseable NUL tail, so the
    // cell still clears the bar and the prompt must say lower bound.
    const file = writeDrafts(droppedLines(20));
    await truncate(file, DRAFTS_READ_MAX + 64);
    const items = await draftsBacklogItems({ repo: REPO, journalPath: file });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('appends drafts items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // discoverBacklog calls the feed with no path overrides, so the feed
      // resolves $ASHLR_RUNS_DIR — point it at this test's runs dir.
      process.env['ASHLR_RUNS_DIR'] = join(home, 'runs');
      writeDrafts(droppedLines(DRAFTS_MIN_DROPPED));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const landed = first.items.filter((i) => i.id.startsWith('drafts-dropped-'));
      expect(landed.length).toBeGreaterThanOrEqual(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(landed)).toBe(landed.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('drafts-dropped-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('drafts-dropped-'))).toHaveLength(landed.length);
    } finally {
      vi.useRealTimers();
      delete process.env['ASHLR_RUNS_DIR'];
    }
  });
});
