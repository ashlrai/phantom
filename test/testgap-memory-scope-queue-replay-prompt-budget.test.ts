import { describe, expect, it } from 'vitest';
import { memoryScopeVisible, sameMemoryScope, sameMemorySlot } from '../src/core/memory/scope.js';
import type { MemoryFactEvent, MemoryPackQuery } from '../src/core/memory/types.js';
import { isFailedJob, planReplay } from '../src/core/queue/replay.js';
import type { QueueDocument, QueueJob } from '../src/core/queue/schema.js';
import { composeWithinBudget, type BudgetPart } from '../src/core/run/prompts/budget.js';

const fact = (over: Partial<MemoryFactEvent> = {}): MemoryFactEvent => ({
  schemaVersion: 1, eventId: 'e1', factId: 'f1', revision: 1, kind: 'fact',
  projectId: 'p1', ownerId: 'o1', audienceIds: ['a1', 'a2'], subjectKey: 's', slotKey: 'k', text: 't',
  sourceRefs: [], observedAt: null, validFrom: null, validUntil: null, recordedAt: '2026-01-01T00:00:00Z',
  reviewState: 'approved', reviewedAt: null, reviewerDecisionId: null, supersedes: [], derivedFrom: [], tombstones: [],
  authority: false, ...over,
});
const query = (over: Partial<MemoryPackQuery> = {}): MemoryPackQuery => ({
  schemaVersion: 1, projectId: 'p1', ownerId: 'o1', audienceId: 'a1',
  time: { mode: 'current', at: '2026-01-02T00:00:00Z' }, knownAt: null, query: '', maxBytes: 1000, maxFacts: 5, authority: false, ...over,
});

describe('memory scope visibility', () => {
  it('shows a fact only to the same project, owner and an admitted audience', () => {
    expect(memoryScopeVisible(fact(), query())).toBe(true);
    expect(memoryScopeVisible(fact(), query({ audienceId: 'a2' }))).toBe(true);
    expect(memoryScopeVisible(fact(), query({ audienceId: 'a3' }))).toBe(false);
    expect(memoryScopeVisible(fact(), query({ projectId: 'p2' }))).toBe(false);
    expect(memoryScopeVisible(fact(), query({ ownerId: 'o2' }))).toBe(false);
  });
  it('never falls back to a global or empty audience', () => {
    expect(memoryScopeVisible(fact({ audienceIds: [] }), query())).toBe(false);
    expect(memoryScopeVisible(fact({ audienceIds: ['*'] }), query())).toBe(false);
  });
  it('treats audience order as irrelevant when comparing scopes', () => {
    expect(sameMemoryScope(fact({ audienceIds: ['a2', 'a1'] }), fact())).toBe(true);
    expect(sameMemoryScope(fact({ audienceIds: ['a1'] }), fact())).toBe(false);
    expect(sameMemoryScope(fact({ projectId: 'p2' }), fact())).toBe(false);
    expect(sameMemoryScope(fact({ ownerId: 'o2' }), fact())).toBe(false);
  });
  it('keeps a slot to one scope, subject and slot key', () => {
    expect(sameMemorySlot(fact({ eventId: 'e2', revision: 2 }), fact())).toBe(true);
    expect(sameMemorySlot(fact({ subjectKey: 'other' }), fact())).toBe(false);
    expect(sameMemorySlot(fact({ slotKey: 'other' }), fact())).toBe(false);
    expect(sameMemorySlot(fact({ projectId: 'p2' }), fact())).toBe(false);
  });
});

const job = (id: string, over: Partial<QueueJob> = {}): QueueJob => ({
  id, status: 'READY', priority: 'P2', tier: 'mid', repo: 'phantom', deps: [], scope: `scope ${id}`,
  acceptance: `accept ${id}`, claims: [], ...over,
});
const failed = (id: string, over: Partial<QueueJob> = {}): QueueJob => job(id, {
  status: 'BLOCKED', blockedReason: 'tests red', prUrl: 'https://example.invalid/pr/1',
  claims: [{ owner: 'w', claimedAt: '2026-02-01T00:00:00Z', finishedAt: '2026-02-01T01:00:00Z' }], ...over,
});
const doc = (...jobs: QueueJob[]): QueueDocument => ({ schema: 'queue.v1', jobs });

describe('queue replay', () => {
  it('counts only blocked jobs whose last claim finished as failed', () => {
    expect(isFailedJob(failed('a'))).toBe(true);
    expect(isFailedJob(job('b', { status: 'BLOCKED' }))).toBe(false);
    expect(isFailedJob(failed('c', { status: 'READY' }))).toBe(false);
    expect(isFailedJob(failed('d', { claims: [{ owner: 'w', claimedAt: '2026-02-01T00:00:00Z' }] }))).toBe(false);
  });

  it('plans a fresh READY copy and leaves the original attempt untouched', () => {
    const original = failed('a');
    const input = doc(original);
    const [replay, ...rest] = planReplay(input, {});
    expect(rest).toEqual([]);
    expect(replay.id).toMatch(/^a\.replay\./);
    expect(replay).toMatchObject({ status: 'READY', claims: [], replayOf: 'a', repo: 'phantom', scope: 'scope a' });
    expect(replay).not.toHaveProperty('prUrl');
    expect(replay).not.toHaveProperty('blockedReason');
    expect(input.jobs).toEqual([failed('a')]);
    expect(input.jobs[0]).toBe(original);
  });

  it('filters by id, query and --since', () => {
    const d = doc(
      failed('old', { claims: [{ owner: 'w', claimedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T01:00:00Z' }] }),
      failed('new', { blockedReason: 'Flaky network' }),
      job('ready'),
    );
    expect(planReplay(d, {}).map(j => j.replayOf).sort()).toEqual(['new', 'old']);
    expect(planReplay(d, { ids: ['old'] }).map(j => j.replayOf)).toEqual(['old']);
    expect(planReplay(d, { query: 'FLAKY' }).map(j => j.replayOf)).toEqual(['new']);
    expect(planReplay(d, { since: '2026-01-15T00:00:00Z' }).map(j => j.replayOf)).toEqual(['new']);
    expect(planReplay(d, { query: 'no-such-text' })).toEqual([]);
  });

  it('rejects malformed --since and unknown modes', () => {
    const d = doc(failed('a'));
    expect(() => planReplay(d, { since: 'yesterday' })).toThrow(/Invalid --since/);
    expect(() => planReplay(d, { since: '2026-02-01T00:00:00' })).toThrow(/Invalid --since/);
    expect(() => planReplay(d, { mode: 'nope' as never })).toThrow(/Invalid replay mode/);
  });

  it('does not replay a job that already has an active replay', () => {
    const d = doc(failed('a'), job('a.replay.x', { replayOf: 'a' }));
    expect(planReplay(d, {})).toEqual([]);
  });

  it('replays dependents after their dependency and rewires deps to the new ids', () => {
    const d = doc(
      failed('base'),
      failed('mid', { deps: ['base'] }),
      failed('leaf', { deps: ['mid', 'external'] }),
    );
    const planned = planReplay(d, { mode: 'replay_failed_and_dependents', ids: ['base'] });
    expect(planned.map(j => j.replayOf)).toEqual(['base', 'mid', 'leaf']);
    const [base, mid, leaf] = planned;
    expect(mid.deps).toEqual([base.id]);
    expect(leaf.deps).toEqual([mid.id, 'external']);
  });

  it('refuses to replay a dependent that is still active', () => {
    const d = doc(failed('base'), job('child', { deps: ['base'], status: 'CLAIMED' }));
    expect(() => planReplay(d, { mode: 'replay_failed_and_dependents' })).toThrow(/Active dependent must finish before replay: child/);
  });

  it('rejects a dependency cycle among failed jobs', () => {
    const d = doc(failed('a', { deps: ['b'] }), failed('b', { deps: ['a'] }));
    expect(() => planReplay(d, {})).toThrow(/Replay dependency cycle/);
  });
});

const part = (key: BudgetPart['key'], text: string, essential: boolean): BudgetPart => ({ key, text, essential });

describe('prompt budget composition', () => {
  const base = part('base', 'B'.repeat(50), true);
  const role = part('role', 'R'.repeat(50), true);

  it('keeps every layer, in order, when everything fits', () => {
    const memory = part('memory', 'M'.repeat(100), false);
    const out = composeWithinBudget([base, memory, role], 10_000);
    expect(out.included).toEqual(['base', 'memory', 'role']);
    expect(out.system).toBe([base.text, memory.text, role.text].join('\n\n'));
    expect(out.chars).toBe(out.system.length);
  });

  it('truncates only the memory layer to the remaining budget', () => {
    const memory = part('memory', 'M'.repeat(1000), false);
    const cap = 400;
    const out = composeWithinBudget([base, memory, role], cap);
    expect(out.included).toEqual(['base', 'memory', 'role']);
    expect(out.chars).toBe(cap);
    expect(out.system).toContain(base.text);
    expect(out.system).toContain(role.text);
    expect(out.system).toContain('M…');
  });

  it('drops memory entirely when too little room remains', () => {
    const memory = part('memory', 'M'.repeat(1000), false);
    const out = composeWithinBudget([base, memory, role], 50 + 50 + 4 + 10);
    expect(out.included).toEqual(['base', 'role']);
    expect(out.system).toBe(`${base.text}\n\n${role.text}`);
  });

  it('ignores blank layers and hard-truncates when essentials alone exceed the cap', () => {
    const out = composeWithinBudget([base, part('memory', '   ', false), role], 60);
    expect(out.included).toEqual(['base', 'role']);
    expect(out.chars).toBe(60);
    expect(out.system.endsWith('…')).toBe(true);
    expect(composeWithinBudget([base], 0).system).toBe('');
  });
});
