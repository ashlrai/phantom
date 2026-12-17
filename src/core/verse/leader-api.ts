/**
 * Leader API — V3.10 Track B (unit U8). Mounted by C0 at VERSE_LEADER_PATH.
 *
 *   GET  /api/verse/leader              → LeaderStateV1 (memo card, Mind timeline
 *                                          with 7-day outcomes and hit-rate,
 *                                          action log, standards, directives)
 *   GET  /api/verse/leader/memos/<id>   → one full LeaderMemo
 *   POST /api/verse/leader              → exactly one of:
 *        {action:'run'}                         start a manual run (202; runs in
 *                                               the background — a memo takes minutes)
 *        {action:'veto', actionId, note?}       undo one action (or cancel it
 *                                               inside its veto window)
 *        {action:'veto-memo', memoId, note?}    undo every live action of a memo
 *        {action:'dismiss', itemId}             clear a Leader ask / question from
 *                                               Needs-you (additive to the frozen
 *                                               LeaderActionRequest; UI-only state)
 *
 * 3.14 — the Leader thread (vision/leader-thread.ts), one conversation across
 * Verse, Telegram and the CLI. GET needs the read session (the server's
 * default-deny boundary); POST / DELETE the mutation token (re-checked here):
 *   GET    /api/verse/leader/thread?limit=&before=      → {messages} oldest first
 *                                                        (limit 1–200, default 50;
 *                                                        before = message id or ISO)
 *   GET    /api/verse/leader/thread/merged[?since=<hours>&before=<hours>] → inbox + outbox + plan-log replies as one thread
 *                                                        (leader-thread-merged-api.ts; read-only)
 *   GET    /api/verse/leader/health                     → fleet.leader-health.v1: passes failed in a row,
 *                                                        hours since a good one, the cause (leader-health-api.ts)
 *   POST   /api/verse/leader/thread {text, replyTo?}   → {message, reply, directive?}
 *   GET    /api/verse/leader/questions/<questionId> → exact saved question + capability
 *   POST   /api/verse/leader/questions/<questionId>/answer {text} → {message, reply}
 *          or {submission} → recorded/already-answered/stale/held + saved question
 *   POST   /api/verse/leader/actions/<actionId>/approve {}        → approval result
 *   GET    /api/verse/leader/directives                → {directives, retired}
 *   POST   /api/verse/leader/directives {text, kind?}  → {directive, duplicate}
 *   DELETE /api/verse/leader/directives/<id>           → {directive} (retired)
 * An approval applies only through leader-apply's own authority checks
 * (class B inside its window, today's grant, the ledger's record); dry run and
 * class C are recorded, never applied. A reply spends at most one routed,
 * no-tools Leader call (plus one extraction call for directive-like text).
 *
 * SECURITY. Every POST sits behind the dispatch + mutation-token gate (the C0
 * mount runs it first; this module re-checks, like every Verse module). A veto
 * only LOWERS what autonomy is doing, so it needs nothing more (I1) — and it
 * can never raise anything the ledger cannot vouch for (leader-apply.ts).
 * `run` spends at most one Leader call on a seat the router allows; with no
 * standing grant that is a free local model or nothing. Unknown keys are 400s;
 * every response goes through sendJson → sanitizePublicJson.
 *
 * NEEDS-YOU (cross-track R1). `needsYouItems()` is PURE and answers from an
 * in-memory cache, because activity calls it on every poll: it never does I/O
 * on the caller's stack. The cache is refreshed asynchronously (at most every
 * 10 s, triggered by a poll that finds it stale, and immediately after any
 * change this process makes).
 *
 * First poll. Activity lazy-imports this module on its first poll and reads
 * the producer right after the import resolves, so the module's evaluation
 * AWAITS the first cache load (bounded — see LEADER_WARM_WAIT_MS): the first
 * answer is then real, not a guess. Should the load still be running (a very
 * slow disk), `needsYouItems()` returns [] rather than throwing — a throw made
 * every cold start show the Leader source as errored in the drawer — and
 * `needsYouSourceState()` says 'warming' so a caller that can show it does.
 * A load that FAILED (not merely "no files yet") still throws: activity then
 * reports `sources.leader: 'error'`, never a false all-clear on broken state.
 */
import type { Stats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';

import type { ApiModule } from './api-modules.js';
import type { VerseApiContext } from './verse-api.js';
import type { NeedsYouItem } from './workbench-types.js';
import { passesMutationGate, readBody, sendJson } from '../web/api-http-helpers.js';
import { handleLeaderAttachment, VERSE_LEADER_ATTACHMENT_PATH } from './leader-attachment-api.js';
import { handleLeaderAttachmentList } from './leader-attachment-list-api.js';
import { handleLeaderAttachmentRead } from './leader-attachment-read-api.js';
import { handleLeaderHealth, VERSE_LEADER_HEALTH_PATH } from './leader-health-api.js';
import { handleLeaderThreadMerged, VERSE_LEADER_THREAD_MERGED_PATH } from './leader-thread-merged-api.js';
import { VERSE_LEADER_PATH, type LeaderAction, type LeaderMemo, type LeaderStateV1 } from '../vision/leader-types.js';
import { leaderRoot, listMemoIds, readLeaderMemo } from '../vision/leader-memo.js';
import {
  OPERATOR_DIRECTIVE_KINDS,
  addOperatorDirective,
  isOperatorDirectiveKind,
  listOperatorDirectives,
  questionIdFor,
  retireOperatorDirective,
} from '../vision/leader-operator.js';
import {
  LeaderThreadError,
  THREAD_LIMITS,
  answerLeaderQuestion,
  appendMasonMessage,
  approveLeaderAction,
  listLeaderThread,
  postLeaderMessage,
  readLeaderQuestion,
  submitLeaderQuestion,
  syncLeaderMemosToThread,
} from '../vision/leader-thread.js';
import { LEADER_THREAD_CHANNELS, parseLeaderQuestionSubmission, type LeaderThreadChannel } from '../vision/leader-thread-types.js';
import { runPlannerPass, type RunPlannerPassOpts, type PlannerRunResult } from '../fleet/planner-run.js';
import { readPlannerCandidates } from '../fleet/planner-candidates.js';
import { readPlannerPromptPath } from '../fleet/planner-prompt.js';
import { composePlannerSlate, resolvePlannerPreset, PLANNER_SLATE_PRESETS, type PlannerPresetId, plannerBriefPaths, briefCandidates, defaultPlannerBriefPath } from '../fleet/planner-slate-presets.js';
import { parsePlannerSlate, writePlannerSlate } from '../fleet/planner-slate-write.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { CHANNEL_REQUEST_ID_PATTERN } from '../fleet/channel-envelope.js';
import type { PlannerHealth } from '../fleet/planner-failover.js';

// ---------------------------------------------------------------------------
// Needs-you (pure builder + cache)
// ---------------------------------------------------------------------------

const TITLE_MAX = 120;
const DETAIL_MAX = 400;
const ITEM_WINDOW_MS = 7 * 86_400_000;
const SPEND_RAISING = new Set(['budget.mode', 'lanes.grok', 'lanes.codex']);

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function localClock(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function subjectFor(action: LeaderAction): NeedsYouItem['subject'] {
  const p = action.params as unknown as Record<string, unknown>;
  const task = p['task'] as { repo?: unknown } | undefined;
  const repo = typeof p['repo'] === 'string' ? p['repo'] : task && typeof task.repo === 'string' ? task.repo : null;
  const pr = action.kind === 'pr.close' && Number.isInteger(p['number']) ? (p['number'] as number) : null;
  return { repo, pr, seatId: null, sessionId: null, engine: null };
}

const LEADER_TARGET: NeedsYouItem['target'] = { kind: 'section', section: 'command', anchor: 'leader' };

/**
 * 3.14: approve a pending action (class B: applies now through leader-apply's
 * authority checks; class C: records Mason's approval, applies nothing).
 */
function approveAction(action: LeaderAction): NeedsYouItem['actions'][number] {
  const early = action.class === 'B';
  return {
    kind: 'approve',
    label: early ? 'Approve now' : 'Approve',
    request: { method: 'POST', path: `${VERSE_LEADER_PATH}/actions/${action.id}/approve`, body: {} },
    confirm: early
      ? { title: 'Apply this Leader action now?', body: clip(`${action.summary} — applies now instead of at the end of its veto window, if the grant still allows it. You can still veto it afterwards.`, DETAIL_MAX), confirmLabel: 'Approve now' }
      : { title: 'Record your approval?', body: clip(`${action.summary} — this is outside the standing grant, so nothing is applied; the Leader sees your approval in its next memo.`, DETAIL_MAX), confirmLabel: 'Approve' },
    destructive: false,
  };
}

/**
 * 3.14: answer a Leader question. It needs free text, which the drawer cannot
 * collect, so it maps onto the contract's button-only `fix` kind with a null
 * request: the drawer opens the item's target, where the thread takes the
 * answer (POST /api/verse/leader/questions/<questionId>/answer). The
 * questionId is the item id minus its `leader:leader-question:` prefix —
 * `<memoId>:<i>` (leader-operator.ts questionIdFor, LEADER_QUESTION_ITEM_PREFIX).
 */
function answerAction(): NeedsYouItem['actions'][number] {
  return { kind: 'fix', label: 'Answer', request: null, confirm: null, destructive: false };
}

function dismissAction(itemId: string): NeedsYouItem['actions'][number] {
  return {
    kind: 'done',
    label: 'Dismiss',
    request: { method: 'POST', path: VERSE_LEADER_PATH, body: { action: 'dismiss', itemId } },
    confirm: null,
    destructive: false,
  };
}

/**
 * The Leader's Needs-you items. PURE over its inputs:
 *   - `veto-window`   — each class-B action still inside its window (Veto, Approve now);
 *   - `class-c`       — each ask outside the grant from the last 7 days (Approve, Dismiss),
 *                       until Mason approves it or a newer memo supersedes it;
 *   - `leader-question` — the newest memo's questionsForMason, for 7 days,
 *                       until answered (Answer, Dismiss).
 *
 * 3.15 supersede rule: every memo re-reads the whole state and re-asks what
 * still matters, so a class-C ask carried by an OLDER memo (one written
 * before the newest ok memo) is stale — it was answered by events or asked
 * again. Live, 2026-09-27: the 09-24 memo's "designate a target repository
 * for the fleet's first goal" sat in Needs-you for 3 days after two newer
 * memos had moved on. Asks not carried by a memo (Leader-drive picks) keep
 * the plain 7-day window. An approved ask is done: approving records the
 * decision for the Leader (leader-operator.ts), so it leaves the drawer.
 */
export function buildLeaderNeedsYou(
  actions: readonly LeaderAction[],
  latestMemo: Pick<LeaderMemo, 'id' | 'at' | 'status' | 'questionsForMason'> | null,
  dismissed: ReadonlySet<string>,
  nowMs: number,
  answeredQuestionIds: ReadonlySet<string> = new Set(),
  resolved: {
    /** Action ids Mason approved (operator-approvals.json). */
    approvedActionIds?: ReadonlySet<string>;
    /** Ids of memos on disk: an ask is superseded only when a memo carried it. */
    memoIds?: ReadonlySet<string>;
  } = {},
): NeedsYouItem[] {
  const approved = resolved.approvedActionIds ?? new Set<string>();
  const memoIds = resolved.memoIds ?? new Set<string>();
  const latestOkAtMs = latestMemo && latestMemo.status === 'ok' ? Date.parse(latestMemo.at) : Number.NaN;
  const superseded = (action: LeaderAction): boolean =>
    latestMemo !== null
    && Number.isFinite(latestOkAtMs)
    && action.memoId !== latestMemo.id
    && memoIds.has(action.memoId)
    && Date.parse(action.createdAt) < latestOkAtMs;
  // Order: veto windows by how soon they apply (the most urgent first), then
  // asks newest first, then the memo's questions in the memo's order.
  const windows: NeedsYouItem[] = [];
  const asks: NeedsYouItem[] = [];
  for (const action of actions) {
    if (action.status === 'scheduled' && action.class === 'B' && action.applyAfter && Date.parse(action.applyAfter) > nowMs) {
      windows.push({
        id: `leader:veto-window:${action.id}`,
        source: 'leader',
        kind: 'veto-window',
        severity: SPEND_RAISING.has(action.kind) ? 'high' : 'warn',
        title: clip(`Leader: ${action.summary} — applies at ${localClock(action.applyAfter)}`, TITLE_MAX),
        detail: action.why ? clip(action.why, DETAIL_MAX) : null,
        since: action.createdAt,
        expiresAt: action.applyAfter,
        subject: subjectFor(action),
        target: LEADER_TARGET,
        actions: [{
          kind: 'veto',
          label: 'Veto',
          request: { method: 'POST', path: VERSE_LEADER_PATH, body: { action: 'veto', actionId: action.id } },
          confirm: { title: 'Veto this Leader action?', body: clip(action.summary, DETAIL_MAX), confirmLabel: 'Veto' },
          destructive: true,
        }, approveAction(action)],
      });
      continue;
    }
    if (action.status === 'escalated' && nowMs - Date.parse(action.createdAt) <= ITEM_WINDOW_MS) {
      const id = `leader:class-c:${action.id}`;
      if (dismissed.has(id) || approved.has(action.id) || superseded(action)) continue;
      const p = action.params as unknown as Record<string, unknown>;
      const argument = typeof p['argument'] === 'string' ? p['argument'] : action.why;
      const why = [argument, action.statusReason].filter((s): s is string => typeof s === 'string' && s.length > 0).join(' — ');
      asks.push({
        id,
        source: 'leader',
        kind: 'class-c',
        severity: 'warn',
        title: clip(`Leader asks: ${typeof p['request'] === 'string' ? p['request'] : action.summary}`, TITLE_MAX),
        detail: why ? clip(why, DETAIL_MAX) : null,
        since: action.createdAt,
        expiresAt: null,
        subject: subjectFor(action),
        target: LEADER_TARGET,
        actions: [dismissAction(id), approveAction(action)],
      });
    }
  }
  const questions: NeedsYouItem[] = [];
  if (latestMemo && latestMemo.status === 'ok' && nowMs - Date.parse(latestMemo.at) <= ITEM_WINDOW_MS) {
    latestMemo.questionsForMason.forEach((question, index) => {
      const id = `leader:leader-question:${latestMemo.id}:${index}`;
      if (dismissed.has(id)) return;
      const questionId = questionIdFor(latestMemo.id, index);
      if (questionId && answeredQuestionIds.has(questionId)) return;
      questions.push({
        id,
        source: 'leader',
        kind: 'leader-question',
        severity: 'info',
        title: clip(`Leader question: ${question}`, TITLE_MAX),
        detail: question.length > TITLE_MAX - 17 ? clip(question, DETAIL_MAX) : null,
        since: latestMemo.at,
        expiresAt: null,
        subject: { repo: null, pr: null, seatId: null, sessionId: null, engine: null },
        target: { kind: 'section', section: 'mind', anchor: latestMemo.id },
        actions: [dismissAction(id), answerAction()],
      });
    });
  }
  windows.sort((a, b) => Date.parse(a.expiresAt!) - Date.parse(b.expiresAt!) || a.id.localeCompare(b.id));
  asks.sort((a, b) => Date.parse(b.since) - Date.parse(a.since) || a.id.localeCompare(b.id));
  return [...windows, ...asks, ...questions];
}

interface LeaderCache {
  loadedAt: number;
  /** leaderRoot() at load time: a cache from another HOME is never served. */
  root: string;
  actions: LeaderAction[];
  latestMemo: LeaderMemo | null;
  latestMemoAt: string | null;
  dismissed: Set<string>;
  /** 3.14: question ids Mason answered (their Needs-you items are done). */
  answered: Set<string>;
  /** 3.15: action ids Mason approved (operator-approvals.json). */
  approved: Set<string>;
  /** 3.15: memo ids on disk (the supersede rule, buildLeaderNeedsYou). */
  memoIds: Set<string>;
}

let cache: LeaderCache | null = null;
let refreshing: Promise<void> | null = null;
/** The last refresh threw (unreadable memo dir, …); cleared by the next good load. */
let refreshFailed = false;
const CACHE_TTL_MS = 10_000;

/** Refresh the needs-you cache from disk, off the caller's stack (async fs). */
export function refreshLeaderCache(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const root = leaderRoot();
      let actions: LeaderAction[] = [];
      let dismissed = new Set<string>();
      try {
        const text = await readFile(`${leaderRoot()}/actions.json`, 'utf8');
        const parsed = JSON.parse(text) as { actions?: { action?: LeaderAction }[]; dismissed?: { id?: string }[] };
        actions = (parsed.actions ?? []).flatMap((s) => (s.action && typeof s.action.id === 'string' ? [s.action] : [])).reverse();
        dismissed = new Set((parsed.dismissed ?? []).flatMap((d) => (typeof d.id === 'string' ? [d.id] : [])));
      } catch { /* no store yet = no actions */ }
      // Newest memo: ids sort by timestamp, so only the first readable one is opened.
      let latestMemo: LeaderMemo | null = null;
      let latestMemoAt: string | null = null;
      const allMemoIds = listMemoIds();
      for (const id of allMemoIds.slice(0, 5)) {
        try {
          const memo = JSON.parse(await readFile(`${leaderRoot()}/memos/${id}.json`, 'utf8')) as LeaderMemo;
          if (latestMemoAt === null) latestMemoAt = memo.at;
          if (memo.status === 'ok') {
            latestMemo = memo;
            break;
          }
        } catch { /* skip unreadable */ }
      }
      let answered = new Set<string>();
      try {
        const parsed = JSON.parse(await readFile(`${leaderRoot()}/operator-questions.json`, 'utf8')) as { questions?: { questionId?: unknown; answer?: unknown }[] };
        answered = new Set((parsed.questions ?? []).flatMap((q) => (typeof q.questionId === 'string' && q.answer ? [q.questionId] : [])));
      } catch { /* no answers yet */ }
      let approved = new Set<string>();
      try {
        // A `refused` approval changed nothing, so the ask stays open.
        const parsed = JSON.parse(await readFile(`${leaderRoot()}/operator-approvals.json`, 'utf8')) as { approvals?: { actionId?: unknown; outcome?: unknown }[] };
        approved = new Set((parsed.approvals ?? []).flatMap((a) => (typeof a.actionId === 'string' && a.outcome !== 'refused' ? [a.actionId] : [])));
      } catch { /* no approvals yet */ }
      cache = { loadedAt: Date.now(), root, actions, latestMemo, latestMemoAt, dismissed, answered, approved, memoIds: new Set(allMemoIds) };
      refreshFailed = false;
    } catch (err) {
      refreshFailed = true;
      throw err;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** The cache for the CURRENT HOME, or null (never loaded, or loaded for another HOME). */
function currentCache(): LeaderCache | null {
  return cache && cache.root === leaderRoot() ? cache : null;
}

function ensureFresh(): void {
  const current = currentCache();
  if (!current || Date.now() - current.loadedAt > CACHE_TTL_MS) void refreshLeaderCache().catch(() => undefined);
}

/**
 * How long module evaluation waits for the first cache load. The load is one
 * small JSON file plus at most five memo files; this bound only matters on a
 * pathological disk, where a late import is worse than one warming poll.
 */
const LEADER_WARM_WAIT_MS = 750;

async function warmOnLoad(): Promise<void> {
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      refreshLeaderCache().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LEADER_WARM_WAIT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Top-level await: activity's lazy import resolves only once the cache is
// warm (or the bound passes), so its first poll serves real items.
await warmOnLoad();

/** Producer state for the drawer: 'warming' until the first load for this HOME finishes. */
export type LeaderNeedsYouSourceState = 'warming' | 'ok' | 'error';

export function needsYouSourceState(): LeaderNeedsYouSourceState {
  if (currentCache()) return 'ok';
  return refreshFailed ? 'error' : 'warming';
}

/**
 * R1: the Leader's items for the Needs-you drawer. Pure and cached (see the
 * file header): [] while the first load is still running, and a throw only
 * when loading actually failed.
 */
export function needsYouItems(): NeedsYouItem[] {
  ensureFresh();
  const current = currentCache();
  if (!current) {
    if (refreshFailed) throw new Error('leader state could not be read');
    return [];
  }
  return buildLeaderNeedsYou(current.actions, current.latestMemo, current.dismissed, Date.now(), current.answered, {
    approvedActionIds: current.approved,
    memoIds: current.memoIds,
  });
}

/**
 * ISO time of the newest memo, for the rail's Mind dot (C1's activity route).
 * Pure, served from the same cache. null = none / not loaded yet.
 */
export function latestMemoAt(): string | null {
  ensureFresh();
  return currentCache()?.latestMemoAt ?? null;
}

/** Test hook: drop the cache (the next call reloads). */
export function resetLeaderApiCacheForTest(): void {
  cache = null;
  refreshing = null;
  refreshFailed = false;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

type LeaderModule = typeof import('../vision/leader.js');
type ApplyModule = typeof import('../vision/leader-apply.js');

interface LeaderApiHooks {
  loadRunDeps?: (ctx: VerseApiContext) => Promise<import('../vision/leader.js').LeaderRunDeps>;
  now?: () => number;
  /** Test seam for the planner-plan route: the runs root to read. */
  plannerRunsRoot?: () => string;
  plannerRun?: (opts: RunPlannerPassOpts) => Promise<PlannerRunResult>;
  /** Test seam for the Leader card's seat line. */
  leaderSeat?: () => Promise<import('../fleet/leader-seat.js').LeaderSeatReport>;
}

let hooks: LeaderApiHooks = {};
let plannerRunStartedAt: string | null = null;

/** Test hook: inject deps (fakes for the ledger, seats, …). Pass {} to restore. */
export function setLeaderApiHooksForTest(next: LeaderApiHooks): void {
  hooks = next;
}

const MEMO_PATH_RE = /^\/api\/verse\/leader\/memos\/(lm-\d{14}-[a-f0-9]{6})$/;
const NOTE_MAX = 500;
const THREAD_PATH = `${VERSE_LEADER_PATH}/thread`;
const DIRECTIVES_PATH = `${VERSE_LEADER_PATH}/directives`;
const ANSWER_PATH_RE = /^\/api\/verse\/leader\/questions\/([^/]+)\/answer$/;
const QUESTION_PATH_RE = /^\/api\/verse\/leader\/questions\/([^/]+)$/;
const APPROVE_PATH_RE = /^\/api\/verse\/leader\/actions\/([^/]+)\/approve$/;
const DIRECTIVE_PATH_RE = /^\/api\/verse\/leader\/directives\/([^/]+)$/;

function sendInvalid(res: ServerResponse, message: string): void {
  sendJson(res, 400, { code: 'VERSE_INVALID', error: message });
}

function hasOnlyKeys(body: Record<string, unknown>, allowed: readonly string[]): string | null {
  for (const key of Object.keys(body)) if (!allowed.includes(key)) return key;
  return null;
}

async function readMutationBody(ctx: VerseApiContext, req: IncomingMessage, res: ServerResponse, allowEmpty = true): Promise<Record<string, unknown> | null> {
  if (!ctx.allowDispatch) {
    sendJson(res, 404, { error: 'not found' });
    return null;
  }
  if (!passesMutationGate(req, res, ctx.token)) return null;
  let raw: string;
  try {
    raw = await readBody(req);
  } catch {
    sendJson(res, 413, { code: 'VERSE_TOO_LARGE', error: 'request body too large' });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = raw.length === 0 && allowEmpty ? {} : (JSON.parse(raw) as unknown);
  } catch {
    sendInvalid(res, 'invalid JSON body');
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    sendInvalid(res, 'body must be a JSON object');
    return null;
  }
  return parsed as Record<string, unknown>;
}

function parseNote(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > NOTE_MAX) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

async function modules(): Promise<{ leader: LeaderModule; apply: ApplyModule }> {
  const [leader, apply] = await Promise.all([import('../vision/leader.js'), import('../vision/leader-apply.js')]);
  return { leader, apply };
}

async function runDeps(ctx: VerseApiContext, leader: LeaderModule): Promise<import('../vision/leader.js').LeaderRunDeps> {
  return hooks.loadRunDeps ? hooks.loadRunDeps(ctx) : leader.loadDefaultLeaderRunDeps(ctx.cfg);
}

/** A LeaderThreadError is the caller's mistake (400 / 404 / 409), never a 500. */
function sendThreadError(res: ServerResponse, err: unknown): boolean {
  if (!(err instanceof LeaderThreadError)) return false;
  const code = err.code === 404 ? 'VERSE_NOT_FOUND' : err.code === 409 ? 'LEADER_CONFLICT' : 'VERSE_INVALID';
  sendJson(res, err.code, { code, error: err.message });
  return true;
}

function parseThreadQuery(req: IncomingMessage): import('../vision/leader-thread.js').LeaderThreadQuery | string {
  const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const out: import('../vision/leader-thread.js').LeaderThreadQuery = {};
  for (const key of new Set(params.keys())) {
    if (!['limit', 'before', 'q', 'channel', 'from'].includes(key)) return `unknown query parameter: ${key}`;
    if (params.getAll(key).length > 1) return `${key} may appear once`;
  }
  const limit = params.get('limit');
  if (limit !== null) {
    if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > THREAD_LIMITS.listMax) return `limit must be 1-${THREAD_LIMITS.listMax}`;
    out.limit = Number(limit);
  }
  const before = params.get('before');
  if (before !== null) {
    if (before.length === 0 || before.length > 64) return 'before must be a message id or an ISO time';
    out.before = before;
  }
  const q = params.get('q');
  if (q !== null) out.q = q;
  const channel = params.get('channel');
  if (channel !== null) {
    if (!(LEADER_THREAD_CHANNELS as readonly string[]).includes(channel)) return 'invalid channel';
    out.channel = channel as LeaderThreadChannel;
  }
  const from = params.get('from');
  if (from !== null) {
    if (from !== 'mason' && from !== 'leader') return 'from must be mason or leader';
    out.from = from;
  }
  return out;
}

/** The 3.14 thread / question / approve / directive routes. False = not one of them. */
async function handleThreadRoutes(ctx: VerseApiContext, req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
  const answer = ANSWER_PATH_RE.exec(path);
  const question = QUESTION_PATH_RE.exec(path);
  const approve = APPROVE_PATH_RE.exec(path);
  const directive = DIRECTIVE_PATH_RE.exec(path);
  const known = path === THREAD_PATH || path === DIRECTIVES_PATH || answer !== null || question !== null || approve !== null || directive !== null;
  if (!known) return false;

  if (method === 'GET') {
    if (question) {
      if ([...new URL(req.url ?? '/', 'http://localhost').searchParams.keys()].length > 0) {
        sendInvalid(res, 'this route takes no query parameters');
        return true;
      }
      try {
        const snapshot = readLeaderQuestion(question[1]!);
        if (snapshot === null) sendJson(res, 404, { code: 'VERSE_NOT_FOUND', error: 'No such Leader question', typedQuestionsSupported: true });
        else sendJson(res, 200, { question: snapshot, typedQuestionsSupported: true });
      } catch (err) {
        if (!sendThreadError(res, err)) throw err;
      }
      return true;
    }
    if (path === THREAD_PATH) {
      const query = parseThreadQuery(req);
      if (typeof query === 'string') {
        sendInvalid(res, query);
        return true;
      }
      try {
        sendJson(res, 200, { messages: await listLeaderThread(query) });
      } catch (err) {
        if (!sendThreadError(res, err)) throw err;
      }
      return true;
    }
    if (path === DIRECTIVES_PATH) {
      if ([...new URL(req.url ?? '/', 'http://localhost').searchParams.keys()].length > 0) {
        sendInvalid(res, 'this route takes no query parameters');
        return true;
      }
      const all = listOperatorDirectives({ includeRetired: true });
      sendJson(res, 200, {
        directives: all.filter((d) => d.retiredAt === null),
        retired: all.filter((d) => d.retiredAt !== null).slice(0, 20),
      });
      return true;
    }
    return false;
  }

  if (method === 'DELETE' && directive) {
    const body = await readMutationBody(ctx, req, res);
    if (!body) return true;
    if (Object.keys(body).length > 0) {
      sendInvalid(res, `unknown key: ${Object.keys(body)[0]}`);
      return true;
    }
    const result = retireOperatorDirective(directive[1]!, 'verse');
    if (!result.ok) sendJson(res, result.code, { code: result.code === 404 ? 'VERSE_NOT_FOUND' : result.code === 409 ? 'LEADER_CONFLICT' : 'VERSE_INVALID', error: result.reason });
    else sendJson(res, 200, { directive: result.directive });
    return true;
  }

  if (method !== 'POST' || directive || question) return false;
  const body = await readMutationBody(ctx, req, res);
  if (!body) return true;
  try {
    if (path === THREAD_PATH) {
      const extra = hasOnlyKeys(body, ['text', 'replyTo']);
      if (extra) {
        sendInvalid(res, `unknown key: ${extra}`);
        return true;
      }
      const replyTo = body['replyTo'];
      if (replyTo !== undefined && typeof replyTo !== 'string') {
        sendInvalid(res, 'replyTo must be a message id');
        return true;
      }
      // Exact short status and recheck asks are answered in the same thread
      // with the read-only digest or fleet recheck verdict; anything else
      // stays with the Leader.
      const { ownerStatusReply } = await import('../agents/owner-status-reply.js');
      const statusReply = ownerStatusReply();
      if (statusReply.ask(body['text'] as string)) {
        const { message } = await appendMasonMessage(body['text'] as string, { channel: 'verse', cfg: ctx.cfg, recordOnly: true, ...(replyTo ? { replyTo } : {}) });
        const text = await statusReply.compose(hooks.plannerRunsRoot?.() ?? join(homedir(), '.ashlr-runs'), new Date(), body['text'] as string);
        const reply = postLeaderMessage({ channel: 'verse', kind: 'message', text, replyTo: message.id, delivery: {} });
        sendJson(res, 200, { message, reply });
        return true;
      }
      const result = await appendMasonMessage(body['text'] as string, { channel: 'verse', cfg: ctx.cfg, ...(replyTo ? { replyTo } : {}) });
      sendJson(res, 200, result);
      return true;
    }
    if (answer) {
      // A typed submission is a distinct contract: never retry an uncertain
      // submission through the intentionally refinable legacy text branch.
      if (Object.hasOwn(body, 'submission')) {
        const extra = hasOnlyKeys(body, ['submission']);
        const submission = parseLeaderQuestionSubmission(body['submission']);
        if (extra || submission === null) {
          sendInvalid(res, extra ? `unknown key: ${extra}` : 'invalid question submission');
          return true;
        }
        const result = await submitLeaderQuestion(answer[1]!, submission, { channel: 'verse', cfg: ctx.cfg });
        if (result.outcome === 'recorded' || result.question?.answered === true) {
          await refreshLeaderCache().catch(() => undefined);
        }
        sendJson(res, 200, result);
        return true;
      }
      const extra = hasOnlyKeys(body, ['text']);
      if (extra) {
        sendInvalid(res, `unknown key: ${extra}`);
        return true;
      }
      const result = await answerLeaderQuestion(answer[1]!, body['text'] as string, { channel: 'verse', cfg: ctx.cfg });
      await refreshLeaderCache().catch(() => undefined);
      sendJson(res, 200, result);
      return true;
    }
    if (approve) {
      if (Object.keys(body).length > 0) {
        sendInvalid(res, `unknown key: ${Object.keys(body)[0]}`);
        return true;
      }
      const result = await approveLeaderAction(approve[1]!, { channel: 'verse', cfg: ctx.cfg });
      await refreshLeaderCache().catch(() => undefined);
      sendJson(res, result.code, result.code === 404 ? { code: 'VERSE_NOT_FOUND', error: result.message } : result);
      return true;
    }
    if (path === DIRECTIVES_PATH) {
      const extra = hasOnlyKeys(body, ['text', 'kind']);
      if (extra) {
        sendInvalid(res, `unknown key: ${extra}`);
        return true;
      }
      const kind = body['kind'] ?? 'guidance';
      if (!isOperatorDirectiveKind(kind)) {
        sendInvalid(res, `kind must be one of: ${OPERATOR_DIRECTIVE_KINDS.join(', ')}`);
        return true;
      }
      const text = body['text'];
      if (typeof text !== 'string' || text.length > THREAD_LIMITS.masonTextMax) {
        sendInvalid(res, 'text must be a string');
        return true;
      }
      const result = addOperatorDirective({ kind, text, source: 'direct', channel: 'verse' });
      if (!result.ok) sendJson(res, result.code, { code: result.code === 409 ? 'LEADER_CONFLICT' : 'VERSE_INVALID', error: result.reason });
      else sendJson(res, result.duplicate ? 200 : 201, { directive: result.directive, duplicate: result.duplicate });
      return true;
    }
  } catch (err) {
    if (sendThreadError(res, err)) return true;
    throw err;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Planner plan preview (which login the next planner pass would run on)
// ---------------------------------------------------------------------------

export interface PlannerHealthRow extends PlannerHealth {
  /** The login this reading belongs to (the file's lastProvider); null when none is declared. */
  provider: string | null;
}
export interface PlannerLimitedRow {
  provider: string;
  /** Why the login cannot run — 'usage-limit' today; free-form for forward readers. */
  status: string;
  /** Advertised reset (local ISO), null when none was read. */
  until: string | null;
}
export interface PlannerPlanV1 {
  v: 1;
  generatedAt: string;
  /** The candidates file this plan was read from (home collapses to ~ on the wire). */
  path: string;
  /** 'ok' slate read; 'missing'/'invalid' candidates file; 'unavailable' health read. */
  source: 'ok' | 'missing' | 'invalid' | 'unavailable';
  /** The login the next pass would run on plus its health reason, or null. */
  choice: { provider: string; reason: string } | null;
  /** Earliest advertised reset among limited candidates; null when none. */
  nextResetAt: string | null;
  limited: PlannerLimitedRow[];
  health: PlannerHealthRow[];
}

export interface PlannerPlanDeps {
  runsRoot?: string;
  now?: number;
}

/**
 * The Dispatch pane's planner preview: read the declared slate
 * (planner-candidates.ts) and plan ONE pass over it (planner-run.ts
 * planPlannerPass — health read + runner choice only, never a spawn).
 * A missing or malformed slate still returns the health rows so the pane can
 * say which is wrong. Never throws: source 'unavailable' when the plan read
 * itself fails.
 */
export async function buildPlannerPlan(deps: PlannerPlanDeps = {}): Promise<PlannerPlanV1> {
  const now = deps.now ?? Date.now();
  const runsRoot = deps.runsRoot ?? join(homedir(), '.ashlr-runs');
  const { readPlannerCandidates } = await import('../fleet/planner-candidates.js');
  const { isProviderLimited } = await import('../fleet/planner-failover.js');
  const { planPlannerPass } = await import('../fleet/planner-run.js');
  const slate = await readPlannerCandidates(runsRoot);
  const home = homedir();
  const out: PlannerPlanV1 = {
    v: 1,
    generatedAt: new Date(now).toISOString(),
    // The console prints this path on the missing-file line; home collapses
    // to ~ for readability, like the shell does.
    path: slate.path.startsWith(`${home}${sep}`) ? `~${slate.path.slice(home.length)}` : slate.path,
    source: 'unavailable',
    choice: null,
    nextResetAt: null,
    limited: [],
    health: [],
  };
  try {
    // planPlannerPass files the newest health under lastProvider, so that
    // login is the only candidate a reading can prove limited — the failover
    // contract. No tasks: this preview does not answer the frontier.
    const { health, choice } = await planPlannerPass({
      runsRoot,
      candidates: slate.candidates,
      lastProvider: slate.lastProvider ?? '',
      now,
    });
    const healthByProvider: Record<string, PlannerHealth> = { [slate.lastProvider ?? '']: health };
    const limited: PlannerLimitedRow[] = [];
    const seen = new Set<string>();
    for (const c of slate.candidates) {
      if (!isProviderLimited(healthByProvider[c.provider], now) || seen.has(c.provider)) continue;
      seen.add(c.provider);
      limited.push({ provider: c.provider, status: health.reason ?? health.status, until: health.resetAt });
    }
    const chosenHealth = choice.ok ? healthByProvider[choice.provider] : undefined;
    const resets = limited
      .map((row) => Date.parse(row.until ?? ''))
      .filter((ms) => Number.isFinite(ms) && ms > now);
    out.source = slate.source;
    out.choice = choice.ok
      ? { provider: choice.provider, reason: chosenHealth?.reason ?? chosenHealth?.status ?? 'unread' }
      : null;
    out.nextResetAt = resets.length > 0 ? new Date(Math.min(...resets)).toISOString() : null;
    out.limited = limited;
    out.health = [{ provider: slate.lastProvider, ...health }];
    return out;
  } catch {
    out.source = 'unavailable';
    return out;
  }
}

export const handleLeaderApi: ApiModule = async (ctx, req, res, path, method) => {
  if (path !== VERSE_LEADER_PATH && !path.startsWith(`${VERSE_LEADER_PATH}/`)) return false;
  if (path === `${VERSE_LEADER_PATH}/office`) {
    if (method !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
    if (!ctx.readSession || !Number.isFinite(ctx.readSession.expiresAt) || ctx.readSession.expiresAt <= Date.now()) { sendJson(res, 401, { error: 'A current read session is required.' }); return true; }
    try {
      const { leaderStatus } = await import('../agents/leader-office.js');
      sendJson(res, 200, await leaderStatus());
    } catch {
      sendJson(res, 503, { error: 'leader-office-unavailable' });
    }
    return true;
  }
  if (path === VERSE_LEADER_THREAD_MERGED_PATH) return handleLeaderThreadMerged(ctx, req, res, method);
  if (path === VERSE_LEADER_HEALTH_PATH) return handleLeaderHealth(ctx, req, res, method);
  if (path === '/api/verse/leader/attachments') return handleLeaderAttachmentList(ctx, req, res, method);
  if (path === VERSE_LEADER_ATTACHMENT_PATH) return handleLeaderAttachment(ctx, req, res, method);
  if (path.startsWith(`${VERSE_LEADER_ATTACHMENT_PATH}/`)) {
    return handleLeaderAttachmentRead(ctx, req, res, method, path.slice(VERSE_LEADER_ATTACHMENT_PATH.length + 1));
  }
  if (path === `${VERSE_LEADER_PATH}/inbox`) {
    if (method === 'GET') {
      if (!ctx.readSession || !Number.isFinite(ctx.readSession.expiresAt) || ctx.readSession.expiresAt <= Date.now()) { sendJson(res, 401, { error: 'A current read session is required.' }); return true; }
      const { readLeaderInbox } = await import('../agents/leader-network-runtime.js');
      sendJson(res, 200, await readLeaderInbox()); return true;
    }
    if (method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
    const body = await readMutationBody(ctx, req, res, false);
    if (!body) return true;
    // requestId is the client-minted idempotency key one composed message
    // carries, same grammar as the fleet inbox route; the composer reuses it
    // across retries so a resent compose lands once.
    if (Object.keys(body).some(key => key !== 'text' && key !== 'source' && key !== 'requestId') || typeof body.text !== 'string' ||
        (body.source !== undefined && body.source !== 'Phantom desktop') ||
        (body.requestId !== undefined && (typeof body.requestId !== 'string' || !CHANNEL_REQUEST_ID_PATTERN.test(body.requestId)))) { sendInvalid(res, 'invalid inbox body'); return true; }
    const { composeLeaderInbox } = await import('../agents/leader-network-runtime.js');
    const result = await composeLeaderInbox(body.text, {}, typeof body.requestId === 'string' ? body.requestId : undefined);
    sendJson(res, result.ok ? 200 : 403, result); return true;
  }
  const now = hooks.now ?? Date.now;
  try {
    if (path === `${VERSE_LEADER_PATH}/orders`) {
      if (method !== 'GET') sendJson(res, 405, { error: 'method not allowed' });
      else if ((req.url ?? '').includes('?')) sendInvalid(res, 'this route takes no query parameters');
      else {
        const { readOrderTrace } = await import('../fleet/order-trace.js');
        sendJson(res, 200, await readOrderTrace({ now }));
      }
      return true;
    }
    if (path === `${VERSE_LEADER_PATH}/resources`) {
      if (method !== 'GET') sendJson(res, 405, { error: 'method not allowed' });
      else if ((req.url ?? '').includes('?')) sendInvalid(res, 'this route takes no query parameters');
      else {
        const { readFleetReplica, refreshFleetReplicaOnRead } = await import('../fleet/fleet-replica.js');
        await refreshFleetReplicaOnRead();
        const observation = readFleetReplica(now());
        if (observation) {
          const { source, replica } = observation;
          if (!replica?.usage) sendJson(res, 503, { error: source.reason ?? 'Leader resource ledger unavailable', source });
          else sendJson(res, 200, { ...replica.usage, source });
          return true;
        }
        const { readResourceLedger } = await import('../fleet/runs-resource-ledger.js');
        // Each desktop poll is a new ledger reading; keep it in the spend-down history.
        sendJson(res, 200, await readResourceLedger({ now, recordHistory: true }));
      }
      return true;
    }
    if (path === `${VERSE_LEADER_PATH}/resources/usage-history`) {
      const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
      const pool = query.get('pool') ?? undefined;
      if (method !== 'GET') sendJson(res, 405, { error: 'method not allowed' });
      else if ([...query.keys()].some(key => key !== 'pool') || query.getAll('pool').length > 1
        || (pool !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(pool))) sendInvalid(res, 'only ?pool=<name> is accepted');
      else {
        const { readUsageHistory } = await import('../fleet/usage-history.js');
        sendJson(res, 200, await readUsageHistory({ now, ...(pool === undefined ? {} : { pool }) }));
      }
      return true;
    }
    if (path === `${VERSE_LEADER_PATH}/resources/resets`) {
      if (method !== 'GET') sendJson(res, 405, { error: 'method not allowed' });
      else if ((req.url ?? '').includes('?')) sendInvalid(res, 'this route takes no query parameters');
      else {
        const { readUsageResets } = await import('../fleet/usage-reset-detect.js');
        sendJson(res, 200, await readUsageResets({ now }));
      }
      return true;
    }
    if (path === `${VERSE_LEADER_PATH}/planner/slate`) {
      if (method !== 'GET' && method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
      const body = method === 'POST' ? await readMutationBody(ctx, req, res, false) : null;
      if (method === 'POST' && !body) return true;
      if ((req.url ?? '').includes('?')) { sendInvalid(res, 'this route takes no query parameters'); return true; }
      const runsRoot = hooks.plannerRunsRoot?.() ?? join(homedir(), '.ashlr-runs');
      const context = { home: homedir(), runsRoot };
      // Gather metadata asynchronously; composition itself only sees an in-memory lookup.
      const briefs = plannerBriefPaths(runsRoot);
      const metadata = new Map<string, Stats>();
      for (const brief of briefs) {
        try { metadata.set(brief, await stat(brief)); } catch { /* absent or inaccessible */ }
      }
      const availableBriefs = briefCandidates(runsRoot, path => {
        const info = metadata.get(path);
        if (!info) throw new Error('unavailable');
        return info;
      });
      if (body) {
        const ids = body['presets'];
        if (hasOnlyKeys(body, ['presets', 'promptPath']) || !Array.isArray(ids) || ids.length < 1 || ids.length > 8 ||
            ids.some(id => typeof id !== 'string' || !PLANNER_SLATE_PRESETS.includes(id as PlannerPresetId)) || new Set(ids).size !== ids.length ||
            (Object.hasOwn(body, 'promptPath') && !parsePlannerSlate(Buffer.from(JSON.stringify({ v: 1, candidates: [{ provider: 'validation', argv: ['validation'] }], promptPath: body['promptPath'] }))))) {
          sendInvalid(res, 'invalid presets or promptPath'); return true;
        }
        const promptPath = body['promptPath'] as string | undefined ?? defaultPlannerBriefPath(runsRoot, path => metadata.get(path)?.isFile() ?? false);
        if (promptPath === null) { sendJson(res, 409, { error: 'no-brief', checked: briefs }); return true; }
        let slate;
        try { slate = composePlannerSlate(ids as string[], promptPath, context); }
        catch { sendInvalid(res, 'invalid preset paths'); return true; }
        if ('error' in slate) { sendJson(res, 409, { error: 'preset-unavailable', preset: slate.preset }); return true; }
        const status = writePlannerSlate(runsRoot, slate);
        sendJson(res, status === 'refused' ? 409 : 200, { v: 1, status, candidateCount: slate.candidates.length, promptPath });
      } else {
        const path = join(runsRoot, 'queue', 'planner-candidates.json');
        const input = await readSource(path, 64 * 1024, false);
        const slate = input.state === 'healthy' ? parsePlannerSlate(Buffer.from(input.text)) : null;
        const promptPath = slate?.promptPath ?? null;
        let promptInfo = null;
        try { if (promptPath) promptInfo = await stat(promptPath); } catch { /* missing prompt */ }
        const presets = PLANNER_SLATE_PRESETS.map(id => resolvePlannerPreset(id, context));
        sendJson(res, 200, {
          v: 1, generatedAt: new Date(now()).toISOString(), source: input.state === 'missing' ? 'missing' : slate ? 'ok' : 'invalid', path,
          candidates: (slate?.candidates ?? []).map(candidate => ({
            provider: candidate.provider,
            preset: presets.find(preset => preset.provider === candidate.provider && JSON.stringify(preset.argv) === JSON.stringify(candidate.argv))?.id ?? null,
            argvLength: candidate.argv.length,
          })), promptPath, promptExists: promptInfo?.isFile() ?? false,
          promptAgeSeconds: promptInfo?.isFile() ? Math.max(0, (now() - promptInfo.mtimeMs) / 1000) : null,
          presets: presets.map(({ id, provider, available, binary, dropDir }) => ({ id, provider, available, binary, dropDir })),
          briefCandidates: availableBriefs,
        });
      }
      return true;
    }
    if (path === `${VERSE_LEADER_PATH}/planner/run`) {
      if (method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return true; }
      const body = await readMutationBody(ctx, req, res, false);
      if (!body) return true;
      if (hasOnlyKeys(body, ['reason']) || (body['reason'] !== undefined
        && (typeof body['reason'] !== 'string' || body['reason'].length > 200))) {
        sendInvalid(res, 'body must contain only an optional reason of at most 200 characters');
        return true;
      }
      if (plannerRunStartedAt !== null) {
        sendJson(res, 409, { error: 'pass-in-flight', startedAt: plannerRunStartedAt });
        return true;
      }
      const timestamp = now();
      plannerRunStartedAt = new Date(timestamp).toISOString();
      try {
        const runsRoot = hooks.plannerRunsRoot?.() ?? join(homedir(), '.ashlr-runs');
        const slate = await readPlannerCandidates(runsRoot);
        if (slate.source !== 'ok') { sendJson(res, 409, { error: 'no-slate', path: slate.path }); return true; }
        const promptPath = await readPlannerPromptPath(runsRoot);
        if (promptPath === null) { sendJson(res, 409, { error: 'no-prompt-declared', path: slate.path }); return true; }
        const result = await (hooks.plannerRun ?? runPlannerPass)({
          runsRoot, candidates: slate.candidates, lastProvider: slate.lastProvider ?? '', promptPath, now: timestamp,
        });
        const { v, provider, outcome, exitCode, logPath, startedAt, finishedAt, nextResetAt, planError } = result;
        sendJson(res, 200, { v, provider, outcome, exitCode, logPath, startedAt, finishedAt, nextResetAt, planError });
      } finally { plannerRunStartedAt = null; }
      return true;
    }
    if (path === `${VERSE_LEADER_PATH}/planner/plan`) {
      if (method !== 'GET') sendJson(res, 405, { error: 'method not allowed' });
      else if ((req.url ?? '').includes('?')) sendInvalid(res, 'this route takes no query parameters');
      else sendJson(res, 200, await buildPlannerPlan({ runsRoot: hooks.plannerRunsRoot?.(), now: now() }));
      return true;
    }
    if (await handleThreadRoutes(ctx, req, res, path, method)) return true;
    if (method === 'GET') {
      if ([...new URL(req.url ?? '/', 'http://localhost').searchParams.keys()].length > 0) {
        sendInvalid(res, 'this route takes no query parameters');
        return true;
      }
      if (path === VERSE_LEADER_PATH) {
        const { leader } = await modules();
        const state = leader.buildLeaderState(now());
        // Additive: where the leader runs and where it moves next. A failed read leaves it out (unknown), never the card.
        let seat: LeaderStateV1['seat'];
        try {
          const { readLeaderSeat, pickSeat, leaderSeatLine, leaderChip } = await import('../fleet/leader-seat.js');
          const { buildSeatSwap, readSeatPools } = await import('../fleet/leader-seat-swap.js');
          const report = await (hooks.leaderSeat ?? readLeaderSeat)();
          const swap = report.current.lane ? buildSeatSwap(report, await readSeatPools(process.env['ASHLR_RUNS_DIR'] || join(homedir(), '.ashlr-runs'), now()), now()) : null;
          seat = { ...pickSeat(report), line: swap?.line ?? leaderSeatLine(report), chip: leaderChip(report) };
        } catch { seat = undefined; }
        sendJson(res, 200, seat ? { ...state, seat } : state);
        return true;
      }
      const m = MEMO_PATH_RE.exec(path);
      if (m) {
        const memo = readLeaderMemo(m[1]!);
        if (!memo) sendJson(res, 404, { error: 'no such memo' });
        else sendJson(res, 200, memo);
        return true;
      }
      return false;
    }

    if (method !== 'POST' || path !== VERSE_LEADER_PATH) return false;
    const body = await readMutationBody(ctx, req, res);
    if (!body) return true;
    const action = body['action'];
    const { leader, apply } = await modules();

    if (action === 'run') {
      const extra = hasOnlyKeys(body, ['action']);
      if (extra) {
        sendInvalid(res, `unknown key: ${extra}`);
        return true;
      }
      if (leader.leaderRunInFlight()) {
        sendJson(res, 409, { code: 'LEADER_BUSY', error: 'A Leader run is already in progress.' });
        return true;
      }
      const deps = await runDeps(ctx, leader);
      // Manual runs bypass the unchanged-evidence skip (Mason asked), but not
      // the 3-runs-a-day cap or the seat rules.
      void leader.runLeader(deps, 'manual', { force: true })
        .then(() => {
          // 3.14: the new memo (summary + questions) lands in the thread at once.
          try { syncLeaderMemosToThread(); } catch { /* the next thread read syncs it */ }
          return refreshLeaderCache();
        })
        .catch(() => undefined);
      sendJson(res, 202, { accepted: true, state: leader.buildLeaderState(now()) });
      return true;
    }

    if (action === 'veto' || action === 'veto-memo') {
      const idKey = action === 'veto' ? 'actionId' : 'memoId';
      const extra = hasOnlyKeys(body, ['action', idKey, 'note']);
      if (extra) {
        sendInvalid(res, `unknown key: ${extra}`);
        return true;
      }
      const id = body[idKey];
      const idRe = action === 'veto' ? /^la-\d{14}-[a-f0-9]{6}-\d{1,3}$/ : /^lm-\d{14}-[a-f0-9]{6}$/;
      if (typeof id !== 'string' || !idRe.test(id)) {
        sendInvalid(res, `${idKey} is malformed`);
        return true;
      }
      const note = parseNote(body['note']);
      if (note === undefined) {
        sendInvalid(res, `note must be a string of at most ${NOTE_MAX} characters`);
        return true;
      }
      const deps = await runDeps(ctx, leader);
      const result = action === 'veto'
        ? await apply.vetoLeaderAction(deps.apply, id, note)
        : await apply.vetoLeaderMemo(deps.apply, id, note);
      await refreshLeaderCache();
      if (!result.ok) {
        sendJson(res, result.code, { code: result.code === 404 ? 'VERSE_NOT_FOUND' : 'LEADER_NOTHING_TO_VETO', error: result.message });
        return true;
      }
      sendJson(res, 200, { result, state: leader.buildLeaderState(now()) });
      return true;
    }

    if (action === 'dismiss') {
      const extra = hasOnlyKeys(body, ['action', 'itemId']);
      if (extra) {
        sendInvalid(res, `unknown key: ${extra}`);
        return true;
      }
      const itemId = body['itemId'];
      if (typeof itemId !== 'string' || !/^leader:(?:class-c|leader-question):[A-Za-z0-9:._-]{1,160}$/.test(itemId)) {
        sendInvalid(res, 'itemId is not a dismissible Leader item');
        return true;
      }
      apply.dismissNeedsYouItem(itemId, new Date(now()).toISOString());
      await refreshLeaderCache();
      sendJson(res, 200, { dismissed: itemId });
      return true;
    }

    sendInvalid(res, 'action must be one of: run, veto, veto-memo, dismiss');
    return true;
  } catch {
    sendJson(res, 500, { error: 'leader request failed' });
    return true;
  }
};
