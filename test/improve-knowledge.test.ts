/**
 * `phm improve knowledge` — the learned-knowledge report. Covers the pure
 * lessonsStateLines renderer (absent evidence stays absent, never zero-filled)
 * and the buildLessonsState → lines wiring over the isolated HOME stores.
 * HOME is isolated by test/setup/home.ts.
 */
import { describe, expect, it } from 'vitest';

import { buildLessonsState, lessonsStateLines, LESSONS_STATE_LINES_DEFAULT_LIMIT } from '../src/core/learn/retro/knowledge.js';
import { enqueueCandidates } from '../src/core/learn/retro/knowledge.js';
import { retroFromFleet } from '../src/core/learn/retro/extract.js';
import { saveRetro, updateKnowledge } from '../src/core/learn/retro/store.js';
import type { KnowledgeNoteV1, LessonsStateV1 } from '../src/core/learn/retro/types.js';

function note(id: string, over: Partial<KnowledgeNoteV1> = {}): KnowledgeNoteV1 {
  return {
    v: 1,
    id,
    text: 'Run the affected checks before requesting review.',
    scope: { repo: 'ashlrai/phantom', pathGlobs: ['src/core/**'], taskKinds: ['fix'] },
    status: 'approved',
    retroId: 'rt_x',
    source: 'fleet',
    createdAt: '2026-11-01T00:00:00.000Z',
    decidedAt: '2026-11-01T01:00:00.000Z',
    edited: false,
    hits: 0,
    lastHitAt: null,
    seen: 1,
    agentsMdTaskId: null,
    ...over,
  };
}

function state(over: Partial<LessonsStateV1> = {}): LessonsStateV1 {
  return {
    v: 1,
    retros: [],
    endKinds: {},
    causes: [],
    windowDays: 30,
    knowledge: { pending: [], approved: [], rejected: 0, approvedBytes: 0, capBytes: 4096 },
    playbook: [],
    sweptAt: null,
    ...over,
  };
}

describe('lessonsStateLines', () => {
  it('renders the header, counts and an honest not-measured trial on an empty store', () => {
    const lines = lessonsStateLines(state());
    const text = lines.join('\n');
    expect(text).toContain('learned knowledge — window 30d');
    expect(text).toContain('swept never');
    expect(text).toContain('0 retros retained');
    expect(text).toContain('knowledge: pending=0 approved=0 rejected=0');
    expect(text).toContain('trial: not measured');
    expect(text).toContain('approved notes (0):');
    expect(text).toContain('pending notes (0):');
  });

  it('renders per-note hits, trajectory outcomes and trial verdict; absent tallies stay absent', () => {
    const withEvidence = note('kn_aaa', {
      hits: 14,
      lastHitAt: '2026-11-20T00:00:00.000Z',
      outcomes: {
        runs: 9,
        joined: 7,
        outcomes: { merged: 5, rejected: 2 },
        realized: { reverted: 1, regressed: 1 },
      },
      trial: {
        served: { tasks: 8, landed: 6, rate: 0.75 },
        holdout: { tasks: 8, landed: 4, rate: 0.5 },
        delta: 0.25,
        ci95: [0.01, 0.49],
        verdict: 'helps',
      },
    });
    const bare = note('kn_bbb', { status: 'pending', hits: 0, seen: 3 });
    const s = state({
      knowledge: {
        pending: [bare],
        approved: [withEvidence],
        rejected: 2,
        approvedBytes: 120,
        capBytes: 4096,
      },
      endKinds: { merged: 12, reverted: 4 },
      causes: [{ code: 'gate:protected-path', label: 'Protected path touched', count: 5, bySource: { fleet: 5, cloud: 0, leader: 0 } }],
      sweptAt: '2026-11-24T02:00:00.000Z',
    });
    const text = lessonsStateLines(s).join('\n');
    expect(text).toContain('end kinds: merged=12 reverted=4');
    expect(text).toContain('gate:protected-path ×5 — Protected path touched');
    expect(text).toContain('swept 2026-11-24T02:00:00.000Z');
    expect(text).toContain('knowledge: pending=1 approved=1 rejected=2 · approvedBytes=120 / capBytes=4096');
    expect(text).toContain('kn_aaa  hits=14 last=2026-11-20T00:00:00.000Z  seen=1  ashlrai/phantom src/core/** fix');
    expect(text).toContain('outcomes: runs=9 joined=7 terminal[merged=5 rejected=2] realized[reverted=1 regressed=1]');
    expect(text).toContain('trial helps delta=+0.25');
    // The pending note carries no outcomes/trial — the lines omit them entirely.
    const pendingSection = text.slice(text.indexOf('pending notes'));
    expect(pendingSection).toContain('kn_bbb');
    expect(pendingSection).not.toContain('outcomes:');
    expect(pendingSection).not.toContain('trial ');
  });

  it('caps note rows at the limit and reports the remainder', () => {
    const approved = Array.from({ length: 25 }, (_, i) => note(`kn_a${String(i).padStart(2, '0')}`));
    const s = state({
      knowledge: { pending: [], approved, rejected: 0, approvedBytes: 0, capBytes: 4096 },
    });
    const text = lessonsStateLines(s, { limit: 5 }).join('\n');
    expect(text).toContain('approved notes (25, showing 5):');
    expect(text).toContain('kn_a00');
    expect(text).toContain('kn_a04');
    expect(text).not.toContain('kn_a05');
    // Default limit shows up to LESSONS_STATE_LINES_DEFAULT_LIMIT.
    const full = lessonsStateLines(s).join('\n');
    expect(full).toContain(`approved notes (25, showing ${LESSONS_STATE_LINES_DEFAULT_LIMIT}):`);
    expect(full).toContain('kn_a19');
    expect(full).not.toContain('kn_a20');
  });

  it('summarizes causes and playbook veto lessons past their shown caps', () => {
    const causes = Array.from({ length: 9 }, (_, i) => ({
      code: `cause:${i}`, label: `Cause ${i}`, count: 9 - i,
      bySource: { fleet: 1, cloud: 0, leader: 0 },
    }));
    const playbook = Array.from({ length: 12 }, (_, i) => ({ text: `veto lesson ${i}`, hits: i, addedAt: '2026-11-01T00:00:00.000Z' }));
    const text = lessonsStateLines(state({ causes, playbook })).join('\n');
    expect(text).toContain('  … 3 more');
    expect(text).toContain('playbook veto lessons (12):');
    expect(text).toContain('  … 2 more');
  });
});

describe('buildLessonsState → lessonsStateLines', () => {
  it('surfaces a queued knowledge note in the report over the isolated store', async () => {
    const retro = retroFromFleet({
      proposalId: 'p-1', repo: 'ashlrai/widget', endKind: 'gate-refused',
      endedAt: '2026-11-20T10:00:00.000Z', title: 'Fix flaky parser test', summary: null,
      paths: ['src/parser/lex.ts'],
      gate: { gate: 'G2', code: 'lines-over-cap', reason: 'the diff changes 900 lines (cap 400)' },
    }, '2026-11-20T10:00:00.000Z');
    await saveRetro(retro);
    await enqueueCandidates(retro, '2026-11-20T10:00:00.000Z');
    // Approve the note so it lands in the approved section.
    await updateKnowledge((notes) => ({
      notes: notes.map((n) => ({ ...n, status: 'approved' as const, decidedAt: '2026-11-20T11:00:00.000Z' })),
      result: null,
    }));
    const s = await buildLessonsState(Date.parse('2026-11-24T00:00:00.000Z'));
    expect(s.knowledge.approved.length).toBeGreaterThan(0);
    const text = lessonsStateLines(s).join('\n');
    expect(text).toContain('approved notes (');
    expect(text).toContain('kn_');
  });
});
