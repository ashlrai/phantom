/**
 * learn.pruned.v1 journal — the learn store's retention-prune evidence.
 * pruneRetros (retros past MAX_RETROS) and updateKnowledge's pruneNotes
 * (notes past MAX_NOTES) journal every drop to ~/.ashlr/learn/pruned.jsonl;
 * readLearnPruned folds it back under a bounded tail read. HOME is isolated
 * by test/setup/home.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { learnHome, learnPrunedPath, pruneRetros, readKnowledge, readLearnPruned, recordLearnPrune, updateKnowledge } from '../src/core/learn/retro/store.js';
import type { KnowledgeNoteV1, RetroV1 } from '../src/core/learn/retro/types.js';

const NOW = '2026-12-01T12:00:00.000Z';

function note(id: string, over: Partial<KnowledgeNoteV1> = {}): KnowledgeNoteV1 {
  return {
    v: 1,
    id,
    text: `Lesson text for ${id}`,
    scope: { repo: null, pathGlobs: [], taskKinds: [] },
    status: 'pending',
    retroId: null,
    source: 'fleet',
    createdAt: NOW,
    decidedAt: null,
    edited: false,
    hits: 0,
    lastHitAt: null,
    seen: 1,
    agentsMdTaskId: null,
    ...over,
  };
}

function retro(id: string, endedAt: string, endKind: RetroV1['endKind'] = 'failed'): RetroV1 {
  return {
    v: 1,
    id,
    sourceKey: `test:${id}`,
    source: 'fleet',
    taskId: `task-${id}`,
    repo: 'ashlrai/phantom',
    endKind,
    endedAt,
    taskKind: 'fix',
    asked: 'do the thing',
    happened: 'it ended',
    rootCause: null,
    doDifferently: [],
    betterPrompt: null,
    candidates: [],
    paths: [],
    model: null,
    createdAt: endedAt,
  };
}

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ashlr-learn-prune-'));
  // The learn store resolves homedir()/.ashlr/learn, not ASHLR_HOME — clear
  // it so notes other suites left in this worker's home cannot leak in.
  rmSync(join(homedir(), '.ashlr', 'learn'), { recursive: true, force: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('recordLearnPrune / readLearnPruned', () => {
  it('round-trips a notes row with exact pending/rejected tallies', async () => {
    await recordLearnPrune('notes', [
      { id: 'kn_aaaaaaaaaaaaaaaa', kind: 'pending', at: NOW, seen: 3, repo: 'ashlrai/phantom', source: 'fleet', text: 'a lesson' },
      { id: 'kn_bbbbbbbbbbbbbbbb', kind: 'pending', at: NOW, seen: 1, repo: null, source: 'cloud' },
      { id: 'kn_cccccccccccccccc', kind: 'rejected', at: NOW, repo: null, source: 'mason' },
    ], NOW);
    const read = await readLearnPruned();
    expect(read.state).toBe('read');
    expect(read.invalidRows).toBe(0);
    expect(read.rows).toHaveLength(1);
    const row = read.rows[0]!;
    expect(row).toMatchObject({ v: 1, at: NOW, kind: 'notes', dropped: 3, pending: 2, rejected: 1 });
    expect(row.items).toHaveLength(3);
    expect(row.items[0]).toMatchObject({ id: 'kn_aaaaaaaaaaaaaaaa', kind: 'pending', seen: 3, text: 'a lesson' });
  });

  it('round-trips a retros row without status tallies', async () => {
    await recordLearnPrune('retros', [
      { id: 'rt_0123456789abcdef0123', kind: 'gate-refused', at: NOW, repo: 'ashlrai/phantom', source: 'fleet' },
    ], NOW);
    const read = await readLearnPruned();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({ kind: 'retros', dropped: 1 });
    expect(read.rows[0]!.pending).toBeUndefined();
    expect(read.rows[0]!.rejected).toBeUndefined();
  });

  it('refuses malformed writes — bad kind, bad clock, empty item list', async () => {
    await recordLearnPrune('bogus' as never, [{ id: 'x', kind: 'pending', at: NOW }], NOW);
    await recordLearnPrune('notes', [{ id: 'x', kind: 'pending', at: NOW }], 'not-a-date');
    await recordLearnPrune('notes', [], NOW);
    const read = await readLearnPruned();
    expect(read.state).toBe('missing');
    expect(read.rows).toEqual([]);
  });

  it('caps the item sample while dropped still counts the full set', async () => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      id: `kn_${String(i).padStart(16, '0')}`, kind: 'pending', at: NOW, seen: 1,
    }));
    await recordLearnPrune('notes', items, NOW);
    const read = await readLearnPruned();
    const row = read.rows[0]!;
    expect(row.dropped).toBe(40);
    expect(row.pending).toBe(40);
    expect(row.items.length).toBeLessThanOrEqual(25);
    expect(row.items.length).toBe(25);
  });

  it('counts notes items outside pending|rejected out of the tallies entirely', async () => {
    // A caller passing an approved-status item gets no row at all: notes
    // drops are only ever pending|rejected, so the tally would be empty.
    await recordLearnPrune('notes', [{ id: 'kn_aaaaaaaaaaaaaaaa', kind: 'approved', at: NOW }], NOW);
    const read = await readLearnPruned();
    expect(read.state).toBe('missing');
  });

  it('skips malformed journal lines as invalid rows, never fatal', async () => {
    const file = learnPrunedPath();
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(homedir(), '.ashlr', 'learn'), { recursive: true });
    writeFileSync(file, [
      JSON.stringify({ v: 1, at: NOW, kind: 'notes', dropped: 2, pending: 2, rejected: 0, items: [] }),
      'not json',
      JSON.stringify({ v: 1, at: NOW, kind: 'notes', dropped: 5, pending: 2, rejected: 0, items: [] }), // tallies don't sum
      JSON.stringify({ v: 1, at: NOW, kind: 'bogus', dropped: 1, items: [] }),
      JSON.stringify({ v: 1, at: 'garbage', kind: 'retros', dropped: 1, items: [] }),
      JSON.stringify({ v: 1, at: NOW, kind: 'retros', dropped: 3, pending: 1, items: [] }), // retros carry no tallies
      '',
    ].join('\n'), { mode: 0o600 });
    const read = await readLearnPruned();
    expect(read.state).toBe('read');
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({ kind: 'notes', dropped: 2, pending: 2 });
    expect(read.invalidRows).toBe(5);
  });
});

describe('updateKnowledge prune journaling', () => {
  it('journals pending drops when the queue passes MAX_NOTES', async () => {
    // Seed 401 pending notes directly — over the 400 cap by one.
    const seeded = Array.from({ length: 401 }, (_, i) => note(`kn_${String(i).padStart(16, '0')}`, {
      createdAt: new Date(Date.parse(NOW) - i * 1000).toISOString(),
    }));
    const { writeFileSync: wf, mkdirSync: mk } = await import('node:fs');
    mk(join(homedir(), '.ashlr', 'learn'), { recursive: true });
    wf(join(learnHome(), 'knowledge.json'), JSON.stringify({ v: 1, notes: seeded }), { mode: 0o600 });
    // One more write pushes to 402 → the two oldest pending drop (larger i
    // seeded an older createdAt, and pruneNotes drops oldest-first).
    await updateKnowledge((notes) => ({ notes: [...notes, note('kn_ffffffffffffffff', { createdAt: NOW })], result: null }));
    const kept = await readKnowledge();
    expect(kept).toHaveLength(400);
    expect(kept.some((n) => n.id === 'kn_0000000000000400')).toBe(false);
    expect(kept.some((n) => n.id === 'kn_0000000000000399')).toBe(false);
    expect(kept.some((n) => n.id === 'kn_0000000000000000')).toBe(true);
    expect(kept.some((n) => n.id === 'kn_ffffffffffffffff')).toBe(true);
    const read = await readLearnPruned();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({ kind: 'notes', dropped: 2, pending: 2, rejected: 0 });
    expect(read.rows[0]!.items.map((i) => i.id)).toEqual(['kn_0000000000000399', 'kn_0000000000000400']);
  });

  it('drops rejected before pending and tallies each status', async () => {
    // 399 pending + 2 rejected = 401; adding one pending drops the 2 rejected.
    const seeded = [
      ...Array.from({ length: 399 }, (_, i) => note(`kn_${String(i).padStart(16, '0')}`, { createdAt: NOW })),
      note('kn_aaaaaaaaaaaaaaa1', { status: 'rejected', createdAt: '2020-01-01T00:00:00.000Z' }),
      note('kn_aaaaaaaaaaaaaaa2', { status: 'rejected', createdAt: '2020-01-02T00:00:00.000Z' }),
    ];
    const { writeFileSync: wf, mkdirSync: mk } = await import('node:fs');
    mk(join(homedir(), '.ashlr', 'learn'), { recursive: true });
    wf(join(learnHome(), 'knowledge.json'), JSON.stringify({ v: 1, notes: seeded }), { mode: 0o600 });
    await updateKnowledge((notes) => ({ notes: [...notes, note('kn_bbbbbbbbbbbbbbbb', { createdAt: NOW })], result: null }));
    const kept = await readKnowledge();
    expect(kept).toHaveLength(400);
    expect(kept.filter((n) => n.status === 'rejected')).toHaveLength(0);
    expect(kept.filter((n) => n.status === 'pending')).toHaveLength(400);
    const read = await readLearnPruned();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({ kind: 'notes', dropped: 2, pending: 0, rejected: 2 });
    expect(read.rows[0]!.items.every((i) => i.kind === 'rejected')).toBe(true);
  });

  it('writes no journal row when nothing prunes', async () => {
    await updateKnowledge((notes) => ({ notes: [...notes, note('kn_aaaaaaaaaaaaaaaa')], result: null }));
    const read = await readLearnPruned();
    expect(read.state).toBe('missing');
  });
});

describe('pruneRetros journaling', () => {
  it('journals dropped retros past MAX_RETROS', async () => {
    const dir = join(learnHome(), 'retros');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir, { recursive: true });
    // 501 retros, one per file; the oldest (index 500 by endedAt desc) drops.
    for (let i = 0; i < 501; i++) {
      const r = retro(`rt_${String(i).padStart(20, '0').replace(/[^0-9a-f]/g, 'a')}`, new Date(Date.parse(NOW) - i * 60_000).toISOString(), i % 3 === 0 ? 'gate-refused' : 'failed');
      writeFileSync(join(dir, `${r.id}.json`), JSON.stringify(r), { mode: 0o600 });
    }
    const removed = await pruneRetros();
    expect(removed).toBe(1);
    const read = await readLearnPruned();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]).toMatchObject({ kind: 'retros', dropped: 1 });
    expect(read.rows[0]!.items[0]).toMatchObject({ kind: 'failed', repo: 'ashlrai/phantom', source: 'fleet' });
    expect(read.rows[0]!.pending).toBeUndefined();
  });

  it('writes no journal row when nothing prunes', async () => {
    const dir = join(learnHome(), 'retros');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `rt_${'a'.repeat(20)}.json`), JSON.stringify(retro(`rt_${'a'.repeat(20)}`, NOW)), { mode: 0o600 });
    expect(await pruneRetros()).toBe(0);
    const read = await readLearnPruned();
    expect(read.state).toBe('missing');
  });
});
