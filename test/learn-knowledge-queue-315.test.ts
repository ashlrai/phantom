/**
 * 3.15 suggested knowledge — the review queue: candidates in, Mason's
 * approve / edit / reject, AGENTS.md only through a fleet task, hit counts,
 * private storage. HOME is isolated by test/setup/home.ts.
 */
import { readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { writeCloudTask } from '../src/core/cloud/store.js';
import type { CloudTaskV1 } from '../src/core/cloud/types.js';
import { lessonHoldoutFraction } from '../src/core/improve/lesson-trial.js';
import { retroFromCloud, retroFromFleet } from '../src/core/learn/retro/extract.js';
import { knowledgeBlockFor } from '../src/core/learn/retro/inject.js';
import { agentsMdTask, buildLessonsState, decideKnowledge, enqueueCandidates, proposeAgentsMd, recurringCauses } from '../src/core/learn/retro/knowledge.js';
import {
  knowledgePath,
  normalizeEvidence,
  readApprovedKnowledgeSync,
  readKnowledge,
  readKnowledgeHits,
  recordKnowledgeHits,
  saveRetro,
} from '../src/core/learn/retro/store.js';
import type { KnowledgeNoteV1, RetroV1 } from '../src/core/learn/retro/types.js';

const NOW = '2026-09-27T12:00:00.000Z';

function refusedRetro(proposalId = 'p-1', reason = 'the diff touches 14 files (cap 8)'): RetroV1 {
  return retroFromFleet({
    proposalId,
    repo: 'ashlrai/widget',
    endKind: 'gate-refused',
    endedAt: '2026-09-26T10:00:00.000Z',
    title: 'Fix flaky parser test',
    summary: null,
    paths: ['src/parser/lex.ts'],
    gate: { gate: 'G2', code: 'files-over-cap', reason },
  }, NOW);
}

beforeEach(() => {
  rmSync(join(homedir(), '.ashlr'), { recursive: true, force: true });
});

describe('queue', () => {
  it('candidates land pending; the same lesson again bumps `seen`, never duplicates', async () => {
    expect(await enqueueCandidates(refusedRetro('p-1'), NOW)).toBe(1);
    expect(await enqueueCandidates(refusedRetro('p-2'), NOW)).toBe(0);
    const notes = await readKnowledge();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ status: 'pending', seen: 2, source: 'fleet', hits: 0 });
    // Pending notes are never injected.
    expect(readApprovedKnowledgeSync()).toEqual([]);
    expect(knowledgeBlockFor({ repo: 'ashlrai/widget', paths: ['src/parser/lex.ts'], kind: 'fix' }, { recordHits: false }).text).toBe('');
  });

  it('a CI-failed cloud close queues a cited note; the same lesson again adds its new citations', async () => {
    const closed = (taskId: string, pr: number, sha: string) => retroFromCloud({
      taskId, repo: 'ashlrai/widget', state: 'closed', endedAt: NOW, title: 'Fix flaky parser test', prompt: 'Fix it.',
      stateReason: `Pull request #${pr} was closed without merging.`, failure: null, report: null, origin: 'operator', pr,
      outcome: { headSha: sha, mergeSha: null, ci: 'failure', failedChecks: ['lint'], reviewDecision: null, changesRequested: 0 },
    }, NOW);
    expect(await enqueueCandidates(closed('ct_1', 4, 'a'.repeat(40)), NOW)).toBe(1);
    let [note] = await readKnowledge();
    expect(note!.evidence).toEqual([
      { kind: 'pr', repository: 'ashlrai/widget', number: 4, sha: 'a'.repeat(40), detail: 'closed without landing' },
      { kind: 'ci', repository: 'ashlrai/widget', number: 4, sha: 'a'.repeat(40), detail: 'lint' },
    ]);
    // The same close seen again (same text, same PR) bumps `seen`; its citations are not duplicated.
    expect(await enqueueCandidates(closed('ct_2', 4, 'a'.repeat(40)), NOW)).toBe(0);
    [note] = await readKnowledge();
    expect(note!.seen).toBe(2);
    expect(note!.evidence).toHaveLength(2);
  });

  it('evidence refs are validated and capped', () => {
    const ok = { kind: 'ci', repository: 'ashlrai/widget', number: 3, sha: 'b'.repeat(40), detail: 'test' };
    expect(normalizeEvidence(undefined)).toBeUndefined();
    expect(normalizeEvidence([{ ...ok, kind: 'tweet' }, { ...ok, repository: 'not a repo' }, { ...ok, number: null, sha: 'short' }])).toBeUndefined();
    expect(normalizeEvidence([ok, ok])).toEqual([ok]);
    expect(normalizeEvidence(Array.from({ length: 12 }, (_, i) => ({ ...ok, number: i + 1 })))!.map((r) => r.number)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('the knowledge file is private (0600) and the directory 0700', async () => {
    await enqueueCandidates(refusedRetro(), NOW);
    expect(statSync(knowledgePath()).mode & 0o777).toBe(0o600);
    expect(statSync(join(homedir(), '.ashlr', 'learn')).mode & 0o777).toBe(0o700);
    await saveRetro(refusedRetro());
    const retroFile = join(homedir(), '.ashlr', 'learn', 'retros', `${refusedRetro().id}.json`);
    expect(statSync(retroFile).mode & 0o777).toBe(0o600);
  });

  it('approve makes a note injectable; hits are counted', async () => {
    await enqueueCandidates(refusedRetro(), NOW);
    const [pending] = await readKnowledge();
    const decided = await decideKnowledge({ id: pending!.id, decision: 'approve' }, NOW);
    expect(decided).toMatchObject({ ok: true, note: { status: 'approved', edited: false } });

    const block = knowledgeBlockFor({ repo: 'ashlrai/widget', paths: ['src/parser/lex.ts'], kind: 'fix' });
    expect(block.noteIds).toEqual([pending!.id]);
    await vi.waitFor(async () => expect((await readKnowledgeHits()).get(pending!.id)?.hits).toBe(1));
    await recordKnowledgeHits([pending!.id, 'not-an-id']);
    expect((await readKnowledgeHits()).get(pending!.id)?.hits).toBe(2);
    expect((await buildLessonsState(Date.parse(NOW))).knowledge.approved[0]!.hits).toBe(2);
  });

  it('approve with an edit replaces text and scope (validated and scrubbed)', async () => {
    await enqueueCandidates(refusedRetro(), NOW);
    const [pending] = await readKnowledge();
    const bad = await decideKnowledge({ id: pending!.id, decision: 'approve', scope: { repo: 'not a repo', pathGlobs: [], taskKinds: [] } }, NOW);
    expect(bad).toMatchObject({ ok: false, status: 400 });
    const traversal = await decideKnowledge({ id: pending!.id, decision: 'approve', scope: { repo: null, pathGlobs: ['../x/**'], taskKinds: [] } }, NOW);
    expect(traversal).toMatchObject({ ok: false, status: 400 });
    const ok = await decideKnowledge({
      id: pending!.id,
      decision: 'approve',
      text: 'Split parser changes: one file per PR. token=ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      scope: { repo: 'ashlrai/widget', pathGlobs: ['src/parser/**'], taskKinds: [] },
    }, NOW);
    expect(ok).toMatchObject({ ok: true, note: { edited: true, status: 'approved', scope: { taskKinds: [] } } });
    expect(readFileSync(knowledgePath(), 'utf8')).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    // Kind no longer scoped: a docs task in the parser now gets it too.
    expect(knowledgeBlockFor({ repo: 'ashlrai/widget', paths: ['src/parser/a.md'], kind: 'docs' }, { recordHits: false }).noteIds).toHaveLength(1);
  });

  it('reject is final: the same suggestion is not re-queued and is never injected', async () => {
    await enqueueCandidates(refusedRetro(), NOW);
    const [pending] = await readKnowledge();
    expect(await decideKnowledge({ id: pending!.id, decision: 'reject', text: 'x'.repeat(20) }, NOW)).toMatchObject({ ok: false, status: 400 });
    expect(await decideKnowledge({ id: pending!.id, decision: 'reject' }, NOW)).toMatchObject({ ok: true, note: { status: 'rejected' } });
    expect(await enqueueCandidates(refusedRetro('p-9'), NOW)).toBe(0);
    expect((await readKnowledge())[0]!.status).toBe('rejected');
    expect(readApprovedKnowledgeSync()).toEqual([]);
    expect(await decideKnowledge({ id: 'kn_ffffffffffffffff', decision: 'approve' }, NOW)).toMatchObject({ ok: false, status: 404 });
  });

  it('two concurrent decisions on different notes both persist', async () => {
    await enqueueCandidates(refusedRetro('p-1', 'a'), NOW);
    const second = refusedRetro('p-2');
    second.candidates = [{ text: 'Another distinct lesson about the uploader.', scope: { repo: 'ashlrai/widget', pathGlobs: [], taskKinds: [] } }];
    await enqueueCandidates(second, NOW);
    const [a, b] = await readKnowledge();
    await Promise.all([
      decideKnowledge({ id: a!.id, decision: 'approve' }, NOW),
      decideKnowledge({ id: b!.id, decision: 'reject' }, NOW),
    ]);
    const after = await readKnowledge();
    expect(after.find((n) => n.id === a!.id)!.status).toBe('approved');
    expect(after.find((n) => n.id === b!.id)!.status).toBe('rejected');
  });
});

describe('AGENTS.md via a proposal', () => {
  it('files a deduped fleet task for an approved repo-scoped note — never a direct write', async () => {
    await enqueueCandidates(refusedRetro(), NOW);
    const [pending] = await readKnowledge();
    const enqueue = vi.fn(async () => ({ ok: true as const, taskId: 'task-1' }));
    expect(await proposeAgentsMd(pending!.id, enqueue)).toMatchObject({ ok: false, status: 409 });
    expect(enqueue).not.toHaveBeenCalled();
    await decideKnowledge({ id: pending!.id, decision: 'approve' }, NOW);
    expect(await proposeAgentsMd(pending!.id, enqueue)).toMatchObject({ ok: true, taskId: 'task-1' });
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      repo: 'ashlrai/widget', source: 'manual', requestedBy: 'mason', dedupeKey: `knowledge-agents-md:${pending!.id}`,
    }));
    expect((await readKnowledge())[0]!.agentsMdTaskId).toBe('task-1');
  });

  it('a note with no repo has no AGENTS.md to go to', () => {
    const r = refusedRetro();
    expect(agentsMdTask({
      v: 1, id: 'kn_0000000000000001', text: 'x', scope: { repo: null, pathGlobs: [], taskKinds: [] }, status: 'approved', retroId: r.id,
      source: 'fleet', createdAt: NOW, decidedAt: NOW, edited: false, hits: 0, lastHitAt: null, seen: 1, agentsMdTaskId: null,
    })).toBeNull();
  });
});

describe('lessons state', () => {
  it('groups failure causes by code and source; merged retros are not causes', async () => {
    const merged = retroFromFleet({ proposalId: 'p-m', repo: 'ashlrai/widget', endKind: 'merged', endedAt: '2026-09-26T00:00:00.000Z', title: 't', summary: null, paths: [] }, NOW);
    await saveRetro(refusedRetro('p-1'));
    await saveRetro(refusedRetro('p-2'));
    await saveRetro(merged);
    const state = await buildLessonsState(Date.parse(NOW));
    expect(state.retros).toHaveLength(3);
    expect(state.endKinds).toEqual({ 'gate-refused': 2, merged: 1 });
    expect(state.causes).toEqual([{ code: 'gate:files-over-cap', label: 'Diff too large', count: 2, bySource: { fleet: 2, cloud: 0, leader: 0, 'outside-pr': 0 } }]);
    expect(recurringCauses([merged])).toEqual([]);
    expect(state.knowledge.capBytes).toBe(16 * 1024);
  });
});

describe('holdout trial in lessons state', () => {
  let taskSeq = 0;
  function cloudTask(state: CloudTaskV1['state'], arm: 'served' | 'holdout', noteIds: string[]): CloudTaskV1 {
    taskSeq += 1;
    const id = `ct_20260927T1200_${String(taskSeq).padStart(6, '0')}`;
    return {
      v: 1, id, repo: 'ashlrai/widget', baseBranch: 'master', branch: `ashlr-cloud/${id}`,
      title: 't', prompt: 'p', origin: 'operator', requestedBy: 'mason', seat: 'claude-a',
      sessionId: 's', sessionUrl: null, state, stateReason: null, failure: null,
      createdAt: NOW, launchedAt: NOW, updatedAt: NOW, pr: null, report: null,
      lessons: { arm, noteIds }, estimatedCostUsd: 0, backlogItemId: null, needsYouId: null,
    };
  }

  async function approvedNote(): Promise<KnowledgeNoteV1> {
    await enqueueCandidates(refusedRetro(), NOW);
    const [pending] = await readKnowledge();
    const decided = await decideKnowledge({ id: pending!.id, decision: 'approve' }, NOW);
    expect(decided).toMatchObject({ ok: true });
    return (await readKnowledge())[0]!;
  }

  it('is absent until a finished eligible run exists, then joins per-note and overall verdicts', async () => {
    const note = await approvedNote();
    // No cloud tasks at all: the trial measured nothing — absent, not 0/0.
    let state = await buildLessonsState(Date.parse(NOW));
    expect(state.knowledge.trial).toBeUndefined();
    expect(state.knowledge.approved[0]!.trial).toBeUndefined();

    // Four served runs landed, four holdout runs did not: a clear 'helps'.
    for (let i = 0; i < 4; i += 1) writeCloudTask(cloudTask('merged', 'served', [note.id]));
    for (let i = 0; i < 4; i += 1) writeCloudTask(cloudTask('closed', 'holdout', [note.id]));
    // Launch failures and unfinished runs are excluded, never counted.
    writeCloudTask(cloudTask('failed', 'holdout', [note.id]));
    writeCloudTask(cloudTask('running', 'served', [note.id]));

    state = await buildLessonsState(Date.parse(NOW));
    const summary = state.knowledge.trial!;
    expect(summary.holdout).toBe(lessonHoldoutFraction());
    expect(summary.overall).toMatchObject({
      served: { tasks: 4, landed: 4, rate: 1 },
      holdout: { tasks: 4, landed: 0, rate: 0 },
      delta: 1,
      verdict: 'helps',
    });
    expect(summary.excluded).toEqual({ launchFailed: 1, unfinished: 1 });
    expect(state.knowledge.approved[0]!.trial).toMatchObject({
      served: { tasks: 4, landed: 4 },
      holdout: { tasks: 4, landed: 0 },
      verdict: 'helps',
    });
    expect(state.knowledge.approved[0]!.trial).not.toHaveProperty('scope');
  });

  it('a note no finished eligible run carried gets no trial field, though the summary exists', async () => {
    const note = await approvedNote();
    // Finished runs that saw a DIFFERENT note still give the queue a summary.
    writeCloudTask(cloudTask('merged', 'served', ['kn_0000000000000001']));
    writeCloudTask(cloudTask('merged', 'served', ['kn_0000000000000001']));
    writeCloudTask(cloudTask('merged', 'holdout', ['kn_0000000000000001']));
    writeCloudTask(cloudTask('closed', 'holdout', ['kn_0000000000000001']));

    const state = await buildLessonsState(Date.parse(NOW));
    expect(state.knowledge.trial).toBeDefined();
    expect(state.knowledge.approved[0]!.id).toBe(note.id);
    expect(state.knowledge.approved[0]!.trial).toBeUndefined();
  });
});
