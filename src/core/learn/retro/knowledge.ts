/**
 * Suggested knowledge — the review queue (3.15).
 *
 * Retros suggest candidate notes; they land here as `pending` and do nothing
 * until Mason decides in Verse (Growth › Lessons):
 *
 *   approve          the note becomes injectable (inject.ts), as written
 *   approve + edit   Mason's text / scope replace the suggestion (`edited`)
 *   reject           kept (so the same suggestion is not re-queued), never used
 *
 * The same lesson suggested again (same normalized text + scope ⇒ same id)
 * bumps `seen` instead of queuing a duplicate; a rejected one stays rejected.
 *
 * AGENTS.md: an approved note with a repo can be proposed for that repo's
 * AGENTS.md. That files an ordinary fleet task (task-source enqueueTask,
 * requestedBy mason, deduped per note): the change arrives as a proposal and
 * passes every merge gate like any other. Nothing here writes a repo.
 */
import { getEntries } from '../../vision/playbook.js';
import { listCloudTasks } from '../../cloud/store.js';
import { lessonTrial, type LessonEffect } from '../../improve/lesson-trial.js';
import { revertedPrKeys } from '../../improve/reverted.js';
import { vetoLessons } from './inject.js';
import {
  cleanText,
  listRetros,
  noteIdFor,
  normalizeScope,
  readKnowledge,
  normalizeEvidence,
  readKnowledgeHits,
  readSweepState,
  updateKnowledge,
} from './store.js';
import {
  KNOWLEDGE_INJECT_CAP_BYTES,
  KNOWLEDGE_NOTE_MAX_CHARS,
  RETRO_FAILURE_KINDS,
  type KnowledgeDecisionRequest,
  type KnowledgeNoteV1,
  type KnowledgeScope,
  type KnowledgeTrialSummary,
  type LessonsCauseRow,
  type LessonsStateV1,
  type RetroSource,
  type RetroSummary,
  type RetroV1,
} from './types.js';
import { readKnowledgeNoteOutcomes } from './knowledge-outcomes.js';

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

/** Queue a retro's candidates. Returns how many NEW pending notes were added. */
export async function enqueueCandidates(retro: RetroV1, nowIso: string): Promise<number> {
  if (retro.candidates.length === 0) return 0;
  return updateKnowledge((notes) => {
    let added = 0;
    const byId = new Map(notes.map((n) => [n.id, n]));
    for (const c of retro.candidates) {
      const text = cleanText(c.text, KNOWLEDGE_NOTE_MAX_CHARS);
      const scope = normalizeScope(c.scope);
      if (!text || !scope) continue;
      const id = noteIdFor(text, scope);
      const existing = byId.get(id);
      if (existing) {
        existing.seen += 1;
        // The same lesson learned again: keep its new citations too.
        const evidence = normalizeEvidence([...(existing.evidence ?? []), ...(c.evidence ?? [])]);
        if (evidence) existing.evidence = evidence;
        continue;
      }
      const note: KnowledgeNoteV1 = {
        v: 1,
        id,
        text,
        scope,
        status: 'pending',
        retroId: retro.id,
        source: retro.source,
        createdAt: nowIso,
        decidedAt: null,
        edited: false,
        hits: 0,
        lastHitAt: null,
        seen: 1,
        agentsMdTaskId: null,
      };
      const evidence = normalizeEvidence(c.evidence);
      if (evidence) note.evidence = evidence;
      notes.push(note);
      byId.set(id, note);
      added += 1;
    }
    return { notes, result: added };
  });
}

export type KnowledgeDecisionResult =
  | { ok: true; note: KnowledgeNoteV1 }
  | { ok: false; status: 400 | 404 | 409; reason: string };

/** Approve (optionally edited) or reject one note. */
export async function decideKnowledge(req: KnowledgeDecisionRequest, nowIso: string): Promise<KnowledgeDecisionResult> {
  if (req.decision !== 'approve' && req.decision !== 'reject') return { ok: false, status: 400, reason: 'decision must be approve or reject.' };
  let text: string | null = null;
  if (req.text !== undefined) {
    text = cleanText(req.text, KNOWLEDGE_NOTE_MAX_CHARS);
    if (text.length < 8) return { ok: false, status: 400, reason: 'The note needs at least a short sentence.' };
  }
  const scope = req.scope === undefined ? null : normalizeScope(req.scope);
  if (req.scope !== undefined && scope === null) return { ok: false, status: 400, reason: 'scope must be {repo: owner/name | null, pathGlobs: string[], taskKinds: TaskKind[]}.' };
  if (req.decision === 'reject' && (text !== null || scope !== null)) return { ok: false, status: 400, reason: 'A rejection takes no text or scope.' };
  return updateKnowledge<KnowledgeDecisionResult>((notes) => {
    const note = notes.find((n) => n.id === req.id);
    if (!note) return { notes, result: { ok: false, status: 404, reason: 'No knowledge note with that id.' } };
    if (req.decision === 'reject') {
      note.status = 'rejected';
      note.decidedAt = nowIso;
      return { notes, result: { ok: true, note: { ...note } } };
    }
    const edited = (text !== null && text !== note.text) || (scope !== null && JSON.stringify(scope) !== JSON.stringify(note.scope));
    if (text !== null) note.text = text;
    if (scope !== null) note.scope = scope;
    note.edited = note.edited || edited;
    note.status = 'approved';
    note.decidedAt = nowIso;
    return { notes, result: { ok: true, note: { ...note } } };
  });
}

// ---------------------------------------------------------------------------
// AGENTS.md via a proposal (never a direct write)
// ---------------------------------------------------------------------------

export interface AgentsMdTaskInput {
  repo: string;
  source: 'manual';
  title: string;
  detail: string;
  difficulty: 'low';
  value: number;
  requestedBy: 'mason';
  dedupeKey: string;
}

export type AgentsMdEnqueue = (input: AgentsMdTaskInput) => Promise<{ ok: true; taskId: string } | { ok: false; reason: string }>;

/** The fleet task text for one note. Pure. */
export function agentsMdTask(note: KnowledgeNoteV1): AgentsMdTaskInput | null {
  if (!note.scope.repo) return null;
  const where = [note.scope.pathGlobs.length ? `paths ${note.scope.pathGlobs.join(', ')}` : null, note.scope.taskKinds.length ? `${note.scope.taskKinds.join('/')} tasks` : null]
    .filter(Boolean).join('; ');
  return {
    repo: note.scope.repo,
    source: 'manual',
    title: 'Add an approved lesson to AGENTS.md',
    detail: [
      'Add this lesson to the repository’s AGENTS.md (create the file at the repo root if it does not exist).',
      'Put it under a "Lessons" heading, as one bullet, in plain words; do not change anything else.',
      where ? `It applies to ${where}.` : 'It applies to the whole repository.',
      '',
      `Lesson: ${note.text}`,
    ].join('\n'),
    difficulty: 'low',
    value: 2,
    requestedBy: 'mason',
    dedupeKey: `knowledge-agents-md:${note.id}`,
  };
}

export async function proposeAgentsMd(id: string, enqueue: AgentsMdEnqueue): Promise<KnowledgeDecisionResult & { taskId?: string }> {
  const note = (await readKnowledge()).find((n) => n.id === id);
  if (!note) return { ok: false, status: 404, reason: 'No knowledge note with that id.' };
  if (note.status !== 'approved') return { ok: false, status: 409, reason: 'Approve the note before proposing it for AGENTS.md.' };
  const task = agentsMdTask(note);
  if (!task) return { ok: false, status: 409, reason: 'The note is not scoped to one repo, so there is no AGENTS.md to propose it to. Edit its scope first.' };
  const queued = await enqueue(task);
  if (!queued.ok) return { ok: false, status: 409, reason: queued.reason };
  return updateKnowledge((notes) => {
    const n = notes.find((x) => x.id === id);
    if (n) n.agentsMdTaskId = queued.taskId;
    return { notes, result: { ok: true as const, note: { ...(n ?? note), agentsMdTaskId: queued.taskId }, taskId: queued.taskId } };
  });
}

// ---------------------------------------------------------------------------
// Lessons view state
// ---------------------------------------------------------------------------

/** The holdout trial's read, minus the per-row `scope` (the map key / parent note is the scope). */
type TrialEffect = Omit<LessonEffect, 'scope'>;

interface LessonTrialState {
  byNote: Map<string, TrialEffect>;
  overall: LessonEffect;
  holdout: number;
  excluded: KnowledgeTrialSummary['excluded'];
}

/**
 * The cloud lesson holdout's verdicts (improve/lesson-trial.ts), computed
 * from the same cloud task files `phm improve lessons` prints. One task scan
 * feeds both the trial and the revert set, so a merged-then-reverted PR never
 * counts as landed. null = the task store or either ledger could not be read
 * — every `trial` field stays absent (unknown, never a verdict).
 */
function lessonTrialState(): LessonTrialState | null {
  try {
    const tasks = listCloudTasks(Number.MAX_SAFE_INTEGER);
    const report = lessonTrial(tasks, revertedPrKeys(tasks));
    const byNote = new Map<string, TrialEffect>();
    for (const e of report.byNote) {
      byNote.set(e.scope, { served: e.served, holdout: e.holdout, delta: e.delta, ci95: e.ci95, verdict: e.verdict });
    }
    return { byNote, overall: report.overall, holdout: report.holdout, excluded: report.excluded };
  } catch {
    return null;
  }
}

function summarize(r: RetroV1): RetroSummary {
  return {
    id: r.id,
    source: r.source,
    taskId: r.taskId,
    repo: r.repo,
    endKind: r.endKind,
    endedAt: r.endedAt,
    taskKind: r.taskKind,
    asked: r.asked,
    happened: r.happened,
    rootCause: r.rootCause,
    doDifferently: r.doDifferently,
    betterPrompt: r.betterPrompt,
    candidates: r.candidates.length,
    modelAssisted: r.model !== null,
  };
}

/** Group failure retros by root-cause code. Pure. */
export function recurringCauses(retros: readonly RetroV1[]): LessonsCauseRow[] {
  const rows = new Map<string, LessonsCauseRow>();
  for (const r of retros) {
    if (!r.rootCause || !RETRO_FAILURE_KINDS.has(r.endKind)) continue;
    // Leader codes carry the action kind; the chart groups on the status.
    const code = r.rootCause.code.startsWith('leader:') ? r.rootCause.code.split(':').slice(0, 2).join(':') : r.rootCause.code;
    const row = rows.get(code) ?? { code, label: r.rootCause.label, count: 0, bySource: { fleet: 0, cloud: 0, leader: 0, 'outside-pr': 0 } as Record<RetroSource, number> };
    row.count += 1;
    row.bySource[r.source] += 1;
    rows.set(code, row);
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

export async function buildLessonsState(nowMs: number, windowDays = 30): Promise<LessonsStateV1> {
  const since = new Date(nowMs - windowDays * 86_400_000).toISOString();
  const [all, notes, hits, sweep, noteOutcomes] = await Promise.all([
    listRetros(), readKnowledge(), readKnowledgeHits(), readSweepState(),
    // Trajectory outcome tallies for injected notes; null = evidence degraded,
    // in which case every note's `outcomes` stays absent (unknown, never 0).
    readKnowledgeNoteOutcomes().catch(() => null),
  ]);
  // The holdout trial is the causal half of the same question; like
  // `noteOutcomes`, a degraded read withholds every `trial` field.
  const trial = lessonTrialState();
  const inWindow = all.filter((r) => r.endedAt >= since);
  const endKinds: LessonsStateV1['endKinds'] = {};
  for (const r of inWindow) endKinds[r.endKind] = (endKinds[r.endKind] ?? 0) + 1;
  const withHits = notes.map((n) => {
    const h = hits.get(n.id);
    const o = noteOutcomes?.get(n.id);
    const t = trial?.byNote.get(n.id);
    const base = h ? { ...n, hits: n.hits + h.hits, lastHitAt: h.lastHitAt ?? n.lastHitAt } : n;
    const withOutcomes = o ? { ...base, outcomes: o } : base;
    return t ? { ...withOutcomes, trial: t } : withOutcomes;
  });
  const approved = withHits.filter((n) => n.status === 'approved')
    .sort((a, b) => b.hits - a.hits || (b.decidedAt ?? '').localeCompare(a.decidedAt ?? ''));
  const pending = withHits.filter((n) => n.status === 'pending')
    .sort((a, b) => b.seen - a.seen || b.createdAt.localeCompare(a.createdAt))
    .slice(0, 100);
  let playbook: LessonsStateV1['playbook'] = [];
  try {
    playbook = vetoLessons(getEntries(), 20).map((e) => ({ text: e.text, hits: e.hits, addedAt: e.addedAt }));
  } catch {
    playbook = [];
  }
  return {
    v: 1,
    retros: all.slice(0, 50).map(summarize),
    endKinds,
    causes: recurringCauses(inWindow).slice(0, 12),
    windowDays,
    knowledge: {
      pending,
      approved,
      rejected: withHits.filter((n) => n.status === 'rejected').length,
      approvedBytes: approved.reduce((s, n) => s + Buffer.byteLength(n.text, 'utf8'), 0),
      capBytes: KNOWLEDGE_INJECT_CAP_BYTES,
      // No finished eligible run yet means the trial has measured nothing —
      // absent reads as unknown, not as a 0/0 verdict.
      ...(trial && trial.overall.served.tasks + trial.overall.holdout.tasks > 0
        ? { trial: { holdout: trial.holdout, overall: trial.overall, excluded: trial.excluded } }
        : {}),
    },
    playbook,
    sweptAt: sweep.sweptAt,
  };
}

// ---------------------------------------------------------------------------
// CLI report (`phm improve knowledge`)
// ---------------------------------------------------------------------------

/** Note rows one report section shows before summarizing the remainder. */
export const LESSONS_STATE_LINES_DEFAULT_LIMIT = 20;
const LESSONS_STATE_LINES_HARD_MAX = 200;
/** Causes and playbook veto lessons listed before an ellipsis line. */
const LESSONS_STATE_CAUSES_SHOWN = 6;
const LESSONS_STATE_PLAYBOOK_SHOWN = 10;
/** One-line note text cap so a long lesson never floods the report. */
const LESSONS_STATE_TEXT_CHARS = 140;

export interface LessonsStateLinesOptions {
  /** Most approved and most pending note rows each (default 20, hard-capped). */
  limit?: number;
}

function lessonsScopeSummary(scope: KnowledgeScope): string {
  const repo = scope.repo ?? 'any-repo';
  const paths = scope.pathGlobs.length > 0 ? scope.pathGlobs.join(',') : 'any-path';
  const kinds = scope.taskKinds.length > 0 ? scope.taskKinds.join(',') : 'any-kind';
  return `${repo} ${paths} ${kinds}`;
}

function lessonsOneLine(text: string, max = LESSONS_STATE_TEXT_CHARS): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * Sparse exact tallies → `merged=5 rejected=2` style fragments. `runs`/`joined`
 * are always exact observations of the retained window; the terminal and
 * realized maps exist only once a note reaches the join floor, so their
 * absence is unknown — the line omits them rather than printing zeros.
 */
function lessonsTallyFragment(tally: object | undefined): string {
  return Object.entries(tally ?? {})
    .map(([k, n]) => (typeof n === 'number' && n > 0 ? `${k}=${n}` : null))
    .filter((s): s is string => s !== null)
    .join(' ');
}

function lessonsOutcomesFragment(o: KnowledgeNoteV1['outcomes']): string | null {
  if (o === undefined) return null;
  const parts = [`runs=${o.runs}`, `joined=${o.joined}`];
  const terminal = lessonsTallyFragment(o.outcomes);
  if (terminal !== '') parts.push(`terminal[${terminal}]`);
  const realized = lessonsTallyFragment(o.realized);
  if (realized !== '') parts.push(`realized[${realized}]`);
  return parts.join(' ');
}

function lessonsTrialFragment(t: KnowledgeNoteV1['trial']): string | null {
  if (t === undefined) return null;
  const delta = t.delta === null ? 'delta=?' : `delta=${t.delta >= 0 ? '+' : ''}${t.delta.toFixed(2)}`;
  return `trial ${t.verdict} ${delta}`;
}

function lessonsNoteLines(n: KnowledgeNoteV1, indent: string): string[] {
  const out = [`${indent}${n.id}  hits=${n.hits} last=${n.lastHitAt ?? 'never'}  seen=${n.seen}  ${lessonsScopeSummary(n.scope)}`];
  const outcomes = lessonsOutcomesFragment(n.outcomes);
  if (outcomes !== null) out.push(`${indent}  outcomes: ${outcomes}`);
  const trial = lessonsTrialFragment(n.trial);
  if (trial !== null) out.push(`${indent}  ${trial}`);
  out.push(`${indent}  ${lessonsOneLine(n.text)}`);
  return out;
}

/**
 * Render a LessonsStateV1 (buildLessonsState) as human-readable lines — the
 * same projection GET /api/verse/learning/lessons serves, for
 * `phm improve knowledge`. Pure: no I/O, no clock. Absent evidence stays
 * absent — an unreadable trajectory join omits the outcome tallies rather
 * than printing zeros, and an unmeasured holdout prints "not measured"
 * rather than a verdict. `retros` is reported as a retained count only;
 * `causes` already summarizes the recurring failures they carry.
 */
export function lessonsStateLines(state: LessonsStateV1, opts: LessonsStateLinesOptions = {}): string[] {
  const limit = Math.max(1, Math.min(opts.limit ?? LESSONS_STATE_LINES_DEFAULT_LIMIT, LESSONS_STATE_LINES_HARD_MAX));
  const lines: string[] = [];
  lines.push(`learned knowledge — window ${state.windowDays}d · swept ${state.sweptAt ?? 'never'} · ${state.retros.length} retros retained`);
  const kinds = lessonsTallyFragment(state.endKinds);
  if (kinds !== '') lines.push(`end kinds: ${kinds}`);
  if (state.causes.length > 0) {
    lines.push('recurring causes:');
    for (const c of state.causes.slice(0, LESSONS_STATE_CAUSES_SHOWN)) {
      lines.push(`  ${c.code} ×${c.count} — ${c.label}`);
    }
    if (state.causes.length > LESSONS_STATE_CAUSES_SHOWN) {
      lines.push(`  … ${state.causes.length - LESSONS_STATE_CAUSES_SHOWN} more`);
    }
  }
  const k = state.knowledge;
  lines.push(`knowledge: pending=${k.pending.length} approved=${k.approved.length} rejected=${k.rejected} · approvedBytes=${k.approvedBytes} / capBytes=${k.capBytes}`);
  if (k.trial !== undefined) {
    const overall = k.trial.overall;
    const delta = overall.delta === null ? 'delta=?' : `delta=${overall.delta >= 0 ? '+' : ''}${overall.delta.toFixed(2)}`;
    lines.push(`trial (cloud holdout ${Math.round(k.trial.holdout * 100)}%): ${overall.verdict} ${delta} · served=${overall.served.tasks} holdout=${overall.holdout.tasks}`);
  } else {
    lines.push('trial: not measured (the task store or revert evidence was unreadable, or no finished run has been eligible)');
  }
  const approvedShown = k.approved.slice(0, limit);
  lines.push(`approved notes (${k.approved.length}${k.approved.length > approvedShown.length ? `, showing ${approvedShown.length}` : ''}):`);
  for (const n of approvedShown) lines.push(...lessonsNoteLines(n, '  '));
  const pendingShown = k.pending.slice(0, limit);
  lines.push(`pending notes (${k.pending.length}${k.pending.length > pendingShown.length ? `, showing ${pendingShown.length}` : ''}):`);
  for (const n of pendingShown) lines.push(...lessonsNoteLines(n, '  '));
  if (state.playbook.length > 0) {
    lines.push(`playbook veto lessons (${state.playbook.length}):`);
    for (const p of state.playbook.slice(0, LESSONS_STATE_PLAYBOOK_SHOWN)) {
      lines.push(`  - ${lessonsOneLine(p.text)} (hits=${p.hits})`);
    }
    if (state.playbook.length > LESSONS_STATE_PLAYBOOK_SHOWN) {
      lines.push(`  … ${state.playbook.length - LESSONS_STATE_PLAYBOOK_SHOWN} more`);
    }
  }
  return lines;
}
