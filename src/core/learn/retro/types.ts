/**
 * Retrospectives + suggested knowledge — the vocabulary (3.15).
 *
 * Every task the fleet, the cloud lane, the Leader or an outside
 * contributor's agent finishes (merged, reverted, closed with a reason,
 * refused by a gate, failed verification, sent to the owner lane, vetoed)
 * becomes a compact RETRO: what was asked,
 * what happened, the root cause when it went wrong, what to do differently,
 * a better prompt, and CANDIDATE knowledge notes scoped to where they apply.
 *
 * Candidates are never used until Mason approves them in Verse (Growth ⌘3 ›
 * Lessons). Approved notes are injected — trigger-scoped, 16 KiB cap — into
 * future fleet briefs, cloud briefs and the Leader's evidence. A note reaches
 * a repo's AGENTS.md only through an ordinary fleet task (a proposal that
 * passes every gate), never by a direct write.
 *
 * Honesty rule: `null` = unknown, never "none".
 *
 * BROWSER-SAFE: the Lessons view imports this — type-only imports, plain consts.
 */

import type { LessonEffect } from '../../improve/lesson-trial.js';
import type { PlaybookRef } from '../../playbooks/types.js';
import type { TrajectoryRealizedOutcome, TrajectoryTerminalOutcome } from '../../autonomy/trajectory-records.js';

export const VERSE_LESSONS_PATH = '/api/verse/learning/lessons';
export const VERSE_LESSONS_KNOWLEDGE_PATH = `${VERSE_LESSONS_PATH}/knowledge`;
export const VERSE_LESSONS_AGENTS_MD_PATH = `${VERSE_LESSONS_PATH}/agents-md`;
export const VERSE_LESSONS_SWEEP_PATH = `${VERSE_LESSONS_PATH}/sweep`;

/** Injected knowledge never exceeds this many UTF-8 bytes per prompt (Devin's AGENTS.md cap). */
export const KNOWLEDGE_INJECT_CAP_BYTES = 16 * 1024;

/** One note's text, after scrubbing. */
export const KNOWLEDGE_NOTE_MAX_CHARS = 600;

// ---------------------------------------------------------------------------
// Task ends
// ---------------------------------------------------------------------------

/**
 * Where the finished task ran. 'outside-pr' is a merged or unmerged-closed
 * pull request an outside contributor's agent opened on a fleet repo —
 * recorded by the fleet's own outside-PR outcome sync, never a fleet task.
 */
export type RetroSource = 'fleet' | 'cloud' | 'leader' | 'outside-pr';

/**
 * How it ended.
 *  - merged         landed on the default branch (fleet merge / cloud land).
 *  - reverted       landed, went red after merge, and was reverted.
 *  - revert-failed  landed, went red after merge, and the revert failed or was
 *                   refused — the red change stays on the default branch under
 *                   owner hold (authority ledger `revert:failed`).
 *  - closed         PR closed without landing (with the recorded reason).
 *  - gate-refused   a merge gate (G0–G7) refused it.
 *  - owner-laned    a gate sent it to Mason's owner lane (never auto-merged).
 *  - verify-failed  the verification run failed.
 *  - failed         could not run at all (launch failure, apply failure).
 *  - expired        produced nothing in its window.
 *  - vetoed         Mason vetoed a Leader action.
 */
export type RetroEndKind =
  | 'merged'
  | 'reverted'
  | 'revert-failed'
  | 'closed'
  | 'gate-refused'
  | 'owner-laned'
  | 'verify-failed'
  | 'failed'
  | 'expired'
  | 'vetoed';

export const RETRO_END_KINDS: readonly RetroEndKind[] = [
  'merged', 'reverted', 'revert-failed', 'closed', 'gate-refused', 'owner-laned', 'verify-failed', 'failed', 'expired', 'vetoed',
];

/** End kinds that are a failure worth a lesson (merged is a success). */
export const RETRO_FAILURE_KINDS: ReadonlySet<RetroEndKind> = new Set<RetroEndKind>([
  'reverted', 'revert-failed', 'closed', 'gate-refused', 'owner-laned', 'verify-failed', 'failed', 'expired', 'vetoed',
]);

/**
 * Task kinds a note can be scoped to. Coarse on purpose: a note scoped to
 * "tests" should reach every test-writing task, whoever produced it.
 */
export type TaskKind = 'fix' | 'feature' | 'refactor' | 'tests' | 'docs' | 'deps' | 'ci' | 'revert' | 'leader' | 'other';

export const TASK_KINDS: readonly TaskKind[] = ['fix', 'feature', 'refactor', 'tests', 'docs', 'deps', 'ci', 'revert', 'leader', 'other'];

/** Where a knowledge note applies. Empty lists mean "any". A null repo means every repo. */
export interface KnowledgeScope {
  /** GitHub `owner/name`, case-insensitive; null = any repo. */
  repo: string | null;
  /** Repo-relative globs (`src/core/**`, `*.md`); [] = any path. */
  pathGlobs: string[];
  /** [] = any task kind. */
  taskKinds: TaskKind[];
}

/** Why a task failed, as a stable code the Lessons chart groups on plus one sentence. */
export interface RetroRootCause {
  /** Stable machine code, e.g. `gate:protected-path`, `verify:tests-failed`, `revert:ci-red`. */
  code: string;
  /** Short label for the chart legend ("Protected path touched"). */
  label: string;
  /** One specific sentence (scrubbed). */
  detail: string;
  /** Where the cause was read from (a gate memo, verify output, a close reason…). */
  evidence: string;
  /**
   * Cross-source root-cause CATEGORY (one vocabulary: decide/registry.ts
   * RETRO_ROOT_CAUSES). Absent on retros written before it existed.
   */
  category?: string;
  /** 'jev' = Jev named it from the detail above its gate; 'rule' = the fixed code table. */
  categorySource?: 'jev' | 'rule';
}

/** A note the retro suggests; becomes a KnowledgeNoteV1 in the review queue. */
/**
 * A fact a lesson rests on: the PR, a failed check on its head, or a review
 * verdict. `repository` is owner/name; `sha` is the full 40-hex commit.
 */
export interface KnowledgeEvidenceRef {
  kind: 'pr' | 'ci' | 'review';
  repository: string;
  number: number | null;
  sha: string | null;
  /** Check name or review state, at most 120 chars. */
  detail: string | null;
}

/** Most evidence refs a candidate or note carries. */
export const KNOWLEDGE_EVIDENCE_MAX = 8;

export interface KnowledgeCandidate {
  text: string;
  scope: KnowledgeScope;
  /** What the lesson was learned from; absent for rule-only candidates. */
  evidence?: KnowledgeEvidenceRef[];
}

export interface RetroV1 {
  v: 1;
  /** Deterministic from `sourceKey`, so one task end produces one retro. */
  id: string;
  /** Idempotency key, e.g. `fleet:gate:<proposalId>`, `cloud:<taskId>:closed`. */
  sourceKey: string;
  source: RetroSource;
  /** The task / proposal / action id in its own store. */
  taskId: string;
  repo: string | null;
  endKind: RetroEndKind;
  endedAt: string;
  taskKind: TaskKind;
  /** What was asked (title + first lines of the brief, scrubbed). */
  asked: string;
  /** What happened, one or two sentences. */
  happened: string;
  /** null for a success, or when nothing recorded why. */
  rootCause: RetroRootCause | null;
  doDifferently: string[];
  /** A sharper version of the original request; null when there is nothing to improve on. */
  betterPrompt: string | null;
  candidates: KnowledgeCandidate[];
  /** Paths the task touched, when known (repo-relative, ≤ 20). */
  paths: string[];
  /** The optional cheap model pass: null = deterministic only. */
  model: { engine: string; model: string | null; at: string } | null;
  createdAt: string;
  /**
   * The playbook version the task ran under (playbooks/). Absent = none /
   * not recorded. Named `playbookRef` so it is never confused with the
   * Lessons view's `playbook` (the Leader's veto deltas).
   */
  playbookRef?: PlaybookRef;
}

// ---------------------------------------------------------------------------
// Knowledge notes
// ---------------------------------------------------------------------------

export type KnowledgeStatus = 'pending' | 'approved' | 'rejected';

/**
 * Descriptive outcome tallies for one note's served fleet trajectories.
 * `runs` counts distinct trajectories the note was injected into (the
 * retained knowledge-runs window); `joined` counts how many of those
 * resolved to a trajectory record inside the read window. `outcomes` and
 * `realized` are sparse exact counts over joined runs — present only once a
 * note reaches the outcome sample floor, absent otherwise (unknown, never 0).
 */
export interface KnowledgeNoteOutcomes {
  runs: number;
  joined: number;
  outcomes?: Partial<Record<TrajectoryTerminalOutcome, number>>;
  realized?: Partial<Record<TrajectoryRealizedOutcome, number>>;
}

export interface KnowledgeNoteV1 {
  v: 1;
  id: string;
  text: string;
  scope: KnowledgeScope;
  status: KnowledgeStatus;
  /** The retro that suggested it; null when Mason wrote it himself. */
  retroId: string | null;
  source: RetroSource | 'mason';
  createdAt: string;
  decidedAt: string | null;
  /** True when Mason changed the text or scope before approving. */
  edited: boolean;
  /** Times this note was injected into a prompt. */
  hits: number;
  lastHitAt: string | null;
  /**
   * How the fleet trajectories this note was injected into ended — computed
   * at read time from the knowledge-runs ledger joined to trajectory records,
   * never stored. Absent = not measured (no correlated injections, the
   * trajectory evidence was degraded, or the note is below the outcome
   * sample floor); never zero-filled.
   */
  outcomes?: KnowledgeNoteOutcomes;
  /**
   * The cloud lesson holdout's per-note read (improve/lesson-trial.ts
   * `byNote`, `scope` dropped — it is this note's id): landed rates with and
   * without the note's lessons, the effect and its 95% interval. Computed at
   * read time from cloud task files, never stored. Absent = the note was
   * never part of a finished eligible run, or the task store / revert
   * evidence was unreadable — unknown, never "no effect".
   */
  trial?: Omit<LessonEffect, 'scope'>;
  /** Retros that suggested the same note again while it was pending/approved. */
  seen: number;
  /** Fleet task that proposes it for AGENTS.md; null until requested. */
  agentsMdTaskId: string | null;
  /** Evidence from every retro that suggested it, newest last; absent on older notes. */
  evidence?: KnowledgeEvidenceRef[];
}

// ---------------------------------------------------------------------------
// Verse contract
// ---------------------------------------------------------------------------

/** One retro, as the Lessons list shows it. */
export type RetroSummary = Pick<
  RetroV1,
  'id' | 'source' | 'taskId' | 'repo' | 'endKind' | 'endedAt' | 'taskKind' | 'asked' | 'happened' | 'rootCause' | 'doDifferently' | 'betterPrompt'
> & { candidates: number; modelAssisted: boolean };

/** Recurring failure causes over the window, most frequent first. */
export interface LessonsCauseRow {
  code: string;
  label: string;
  count: number;
  /** Counts per source, for the stacked bar. */
  bySource: Record<RetroSource, number>;
}

/**
 * The cloud lesson holdout's all-notes read, joined into the Lessons state at
 * read time (improve/lesson-trial.ts): the share of eligible launches that
 * ran without lessons, the served-vs-holdout effect across every note, and
 * the finished runs left out of both arms. Absent = the task store or revert
 * evidence was unreadable, or no finished run has been eligible yet.
 */
export interface KnowledgeTrialSummary {
  holdout: number;
  overall: LessonEffect;
  excluded: { launchFailed: number; unfinished: number };
}

export interface LessonsStateV1 {
  v: 1;
  /** Newest first, ≤ 50. */
  retros: RetroSummary[];
  /** Retros in the window, per end kind. */
  endKinds: Partial<Record<RetroEndKind, number>>;
  causes: LessonsCauseRow[];
  windowDays: number;
  knowledge: {
    pending: KnowledgeNoteV1[];
    approved: KnowledgeNoteV1[];
    rejected: number;
    /** Bytes the approved notes would take if every one matched (the cap bounds what is injected). */
    approvedBytes: number;
    capBytes: number;
    /** The holdout trial across all notes; absent = not measured (see KnowledgeTrialSummary). */
    trial?: KnowledgeTrialSummary;
  };
  /** Veto lessons the Leader and task prompts now read back (playbook deltas). */
  playbook: { text: string; hits: number; addedAt: string }[];
  /** Last completed sweep; null = never. */
  sweptAt: string | null;
}

export type KnowledgeDecision = 'approve' | 'reject';

/** POST /api/verse/learning/lessons/knowledge */
export interface KnowledgeDecisionRequest {
  id: string;
  decision: KnowledgeDecision;
  /** Approve with an edit: replaces the text (scrubbed, ≤ KNOWLEDGE_NOTE_MAX_CHARS). */
  text?: string;
  scope?: KnowledgeScope;
}

/** What a prompt builder asks for: the task the knowledge would be injected into. */
export interface KnowledgeTarget {
  repo: string | null;
  paths: readonly string[];
  kind: TaskKind | null;
  /** Task text: infers `kind` when it is null, and past the note cap ranks notes by relevance (inject.ts selectKnowledge). */
  text?: string;
}
