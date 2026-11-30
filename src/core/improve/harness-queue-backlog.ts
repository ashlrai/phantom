/**
 * Harness experiment-queue state → self-improvement backlog items.
 *
 * The self-modification track (learn/harness-registry.ts + learn/experiments.ts)
 * keeps its live queue in ~/.ashlr/learn/harness/state.json: hypotheses[]
 * holding open HarnessHypothesis records awaiting an experiment.start,
 * experiments[] holding ExperimentResultV1 rows (newest last) still 'queued'
 * or 'running', and experimentMeta[id] carrying queuedAt plus
 * runner{pid,host,startedAt,heartbeatAt}. None of that non-terminal state ever
 * reaches the authority ledger — appendHarnessLedger fires only for terminal
 * rows (done/failed/cancelled), adopted and rolled-back transitions — so
 * harness-backlog.ts, the only improve feed on this track, sees verdicts but
 * never the queue itself.
 *
 * The queue drains lazily: runNextExperiment runs only inside idle or
 * overnight daemon windows (fleet/tick-hooks-live.ts — the fleet task queue,
 * scanned backlog and waiting verifies must all be empty, or an overnight
 * window must be active), asks at most every EXPERIMENT_POLL_INTERVAL_MS, and
 * returns early without a trace when the executor's preflight refuses or no
 * slot is free. Its stale-lease sweep — the only code that fails a 'running'
 * experiment whose runner died — lives inside that same gated call. On a
 * fleet that always has backlog the only drain is the nightly overnight
 * window; a busy spell, a refused preflight or a skipped window leaves
 * experiments 'queued' for days and dead runner leases sitting 'running'
 * indefinitely, while open hypotheses accumulate from Leader memos, the
 * daemon tuning pass, insight sweeps and manual entries faster than
 * experiment.start consumes them. The learning API and Growth surface read
 * the same file for current status, but a point-in-time view is not a
 * backlog: a queue that stopped draining never became work.
 *
 * harnessQueueBacklogItems carries the state file's non-terminal cells into
 * discoverBacklog, so `phm improve discover` and the scheduler's autoDiscover
 * queue them exactly like the harness lifecycle, fleet outcome-learning and
 * sibling journal sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The state file is read once through readPrivateFileCapped at
 *    the registry's own 2 MiB cap; nothing is written, no process is
 *    inspected or signalled, and no experiment is started, cancelled or
 *    swept — the recorded rows are the only evidence.
 *  - Missing evidence is a clean registry. An absent state.json reads as the
 *    empty harness (the registry's own reading) — no queue, no hypotheses,
 *    no items. A file that exists but cannot be inspected, read, is not
 *    JSON, or is not a v:1 state IS evidence: the registry treats it as
 *    unreadable — readSharedState falls back to the empty baseline, so an
 *    adopted harness silently leaves force and every mutation fails closed —
 *    and one item says so rather than letting the track go blind quietly.
 *  - Repo matching is the fleet's own repository only. The state file
 *    describes this install's harness, never another target's, so items emit
 *    only when the backlog target's repository name is 'phantom' — the same
 *    last-segment rule the controller, steward and friction sources apply.
 *  - Staleness is measured against the system's own bounds, restated: a
 *    'running' experiment is stale when its recorded heartbeat is older than
 *    EXPERIMENT_RUNNING_STALE_MS — the registry presumes a runner dead after
 *    RUNNER_STALE_MS = 30 min (learn/experiments.ts), and a whole drain cycle
 *    has passed without the sweep reaching it; a 'queued' experiment is stale
 *    when its recorded queuedAt is older than EXPERIMENT_QUEUED_STALE_MS — at
 *    least one overnight window and one idle-fleet day have come and gone; an
 *    open hypothesis is stale when its recorded createdAt is older than
 *    HYPOTHESIS_STALE_MS, and the cell fires at two aged hypotheses or one
 *    older than HYPOTHESIS_FOSSIL_MS — a single held hypothesis is a choice,
 *    a pile-up is a pattern.
 *  - Unknown stays unknown. Experiments whose meta row is missing or whose
 *    timestamps do not parse cannot be aged and never count toward a bar;
 *    rows that are not the recorded shape are skipped entirely. A 'running'
 *    experiment with no usable heartbeat counts as stale because that is
 *    exactly what the registry's own sweep concludes (an unparseable
 *    heartbeat is presumed dead) — the prompt still tells the fixer to check
 *    pid liveness, which the file alone cannot prove.
 *  - Dedup is downstream. Item ids are stable per cell (fixed identities —
 *    the fold emits at most one item per condition), so a refresh re-derives
 *    the same ids and appendUserBacklogItems adds only what is new; a queue
 *    that drains simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts and ages are
 *    quoted only as recorded, experiment and hypothesis identifiers are
 *    scrubbed, flattened to one line and capped, and each brief names the
 *    state file, its writers (harness-registry.ts, experiments.ts,
 *    tick-hooks-live.ts, leader.ts/leader-apply.ts) and its readers, with the
 *    usual no-change escape when the window no longer reproduces or the cause
 *    is owner-only.
 */
import { lstatSync } from 'node:fs';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { harnessStatePath } from '../learn/harness-registry.js';
import { readPrivateFileCapped } from '../verse/preferences.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the fold yields at most one item per starvation cell. */
export const HARNESS_QUEUE_MAX_ITEMS = 6;
const HARNESS_QUEUE_ITEM_HARD_MAX = 12;
/**
 * A 'queued' experiment older than this has missed at least one overnight
 * window and one fully-idle fleet day — the two drain paths runNextExperiment
 * has — so the queue is not merely busy, it is stalled.
 */
export const EXPERIMENT_QUEUED_STALE_MS = 48 * 3_600_000;
/**
 * A 'running' experiment whose heartbeat is older than this has been dead (or
 * unable to persist liveness) for a full drain cycle: RUNNER_STALE_MS = 30 min
 * is the registry's own presumed-dead bound, and a day means the lazy sweep
 * inside runNextExperiment has had every idle/overnight tick and still not
 * reached it.
 */
export const EXPERIMENT_RUNNING_STALE_MS = 24 * 3_600_000;
/** An open hypothesis older than this has waited a week for an experiment.start. */
export const HYPOTHESIS_STALE_MS = 7 * 86_400_000;
/** A single open hypothesis older than this is a fossil, not a held choice. */
export const HYPOTHESIS_FOSSIL_MS = 21 * 86_400_000;
/** The registry's own state-file cap (MAX_STATE_BYTES in harness-registry.ts), restated. */
const HARNESS_STATE_MAX_BYTES = 2 * 1024 * 1024;
/** Experiment/hypothesis identifiers named inside one prompt before the remainder is counted. */
const MAX_LISTED_IDS = 5;
/** Identifier-shaped row ids join only bounded identifier values; anything else is skipped. */
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** The fleet's own repository label: harness evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface HarnessQueueItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** State file override (default: harnessStatePath() — ~/.ashlr/learn/harness/state.json). */
  statePath?: string;
  /** Most items one call emits (default HARNESS_QUEUE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the staleness bounds (default: now). */
  now?: Date;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Recorded timestamps are ISO strings; anything else is "not recorded". */
const parseMs = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** Experiment statuses the registry writes (ExperimentStatus in harness-types.ts). */
const EXPERIMENT_STATUSES = new Set(['queued', 'running', 'done', 'cancelled', 'failed']);

interface QueueHypothesis {
  id: string;
  createdAtMs: number | null;
  target: string | null;
}

interface QueueExperiment {
  id: string;
  status: string;
  /** experimentMeta[id].queuedAt — the queue-entry time; null when unrecorded or unparseable. */
  queuedAtMs: number | null;
  /** experimentMeta[id].runner.heartbeatAt — the runner liveness stamp; null when absent or unparseable. */
  heartbeatAtMs: number | null;
}

type QueueRead =
  | { kind: 'missing' }
  | { kind: 'degraded'; detail: string }
  | { kind: 'ok'; hypotheses: QueueHypothesis[]; experiments: QueueExperiment[] };

/**
 * One bounded read of the harness state file → the queue rows this feed
 * folds, or the verdict that the file cannot serve them. Total: never
 * throws. Per-row validation is deliberately narrower than the registry's
 * coerceState — the feed reads only the queue fields it reports and skips
 * rows it cannot validate, while container-level corruption (not JSON, not
 * v:1, wrong container types) degrades the whole read exactly as the
 * registry's own reader would refuse it.
 */
function readQueueState(statePath: string): QueueRead {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(statePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'degraded', detail: `the harness state path could not be inspected (${(err as NodeJS.ErrnoException)?.code ?? 'error'})` };
  }
  if (!stat.isFile()) return { kind: 'degraded', detail: 'the harness state path is not a regular file' };
  const read = readPrivateFileCapped(statePath, HARNESS_STATE_MAX_BYTES);
  if (!read) return { kind: 'degraded', detail: 'the harness state file exists but could not be read' };
  if (read.truncated) {
    return { kind: 'degraded', detail: `the harness state file is ${read.bytes} bytes, over its ${HARNESS_STATE_MAX_BYTES}-byte cap` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return { kind: 'degraded', detail: 'the harness state file is not JSON' };
  }
  if (!isRecord(parsed) || parsed['v'] !== 1) {
    return { kind: 'degraded', detail: 'the harness state file is not a v1 harness state' };
  }
  const rawExperiments = parsed['experiments'];
  const rawMeta = parsed['experimentMeta'];
  const rawHypotheses = parsed['hypotheses'];
  if (rawExperiments !== undefined && !Array.isArray(rawExperiments)) {
    return { kind: 'degraded', detail: 'the harness state file has a non-array experiments field' };
  }
  if (rawMeta !== undefined && !isRecord(rawMeta)) {
    return { kind: 'degraded', detail: 'the harness state file has a non-object experimentMeta field' };
  }
  if (rawHypotheses !== undefined && !Array.isArray(rawHypotheses)) {
    return { kind: 'degraded', detail: 'the harness state file has a non-array hypotheses field' };
  }
  const meta = isRecord(rawMeta) ? rawMeta : {};
  const experiments: QueueExperiment[] = [];
  for (const raw of Array.isArray(rawExperiments) ? rawExperiments : []) {
    if (!isRecord(raw)) continue;
    const id = raw['id'];
    const status = raw['status'];
    if (typeof id !== 'string' || id === '' || typeof status !== 'string' || !EXPERIMENT_STATUSES.has(status)) continue;
    const rowMeta = meta[id];
    const runner = isRecord(rowMeta) && isRecord(rowMeta['runner']) ? rowMeta['runner'] : null;
    experiments.push({
      id,
      status,
      queuedAtMs: isRecord(rowMeta) ? parseMs(rowMeta['queuedAt']) : null,
      heartbeatAtMs: runner === null ? null : parseMs(runner['heartbeatAt']),
    });
  }
  const hypotheses: QueueHypothesis[] = [];
  for (const raw of Array.isArray(rawHypotheses) ? rawHypotheses : []) {
    if (!isRecord(raw)) continue;
    const id = raw['id'];
    if (typeof id !== 'string' || id === '') continue;
    const target = raw['target'];
    hypotheses.push({
      id,
      createdAtMs: parseMs(raw['createdAt']),
      target: typeof target === 'string' && target !== '' ? fieldText(target, 32) : null,
    });
  }
  return { kind: 'ok', hypotheses, experiments };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Recorded identifiers are unbounded text; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/** Identifier-shaped ids are safe to name; anything else is counted, never printed. */
const listedIds = (ids: readonly string[]): string => {
  const clean = ids.filter((id) => ROW_ID.test(id)).map((id) => fieldText(id, 64));
  const shown = clean.slice(0, MAX_LISTED_IDS);
  const rest = ids.length - shown.length;
  return shown.join(', ') + (rest > 0 ? `, and ${rest} more` : '');
};

const ageText = (ms: number): string => {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

const NO_CHANGE = 'If the window has rolled forward, the queue has drained, the file has been repaired, or the cause is owner-only (a deliberate pause, credentials, billing) — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the harness state file at ~/.ashlr/learn/harness/state.json — the self-modification track\'s live registry, written atomically by mutateHarnessState (src/core/learn/harness-registry.ts) and read by buildLearningState for the learning API (GET /api/verse/learning) and the Growth surface. Queue rows are appended by startExperiment and runNextExperiment/cancelExperiment (src/core/learn/experiments.ts): hypotheses[] holds open HarnessHypothesis records (Leader memos via src/core/vision/leader.ts and leader-apply.ts experiment.start, the daemon tuning pass\'s harnessHypothesesFromTuning, insight sweeps and manual entries), experiments[] holds ExperimentResultV1 rows newest-last, and experimentMeta[id] carries queuedAt plus runner{pid,host,startedAt,heartbeatAt}. runNextExperiment drains the queue only inside idle or overnight daemon windows (src/core/fleet/tick-hooks-live.ts) and its stale-lease sweep is the only code that fails a dead runner. harness-backlog.ts folds only the authority ledger\'s terminal harness:* rows — until now no reader carried the non-terminal queue into the backlog, so a starving experiment track never became work.';

function storePrompt(detail: string): string {
  return [
    `Phantom's harness state file — the self-modification track's live registry of versions, open hypotheses, queued and running experiments — exists but cannot be read as a v1 state: ${detail}.`,
    '',
    `The registry's own reader treats an unreadable store as the empty baseline: any adopted harness version silently leaves force, the experiment queue and open hypotheses become invisible to every surface, and every mutation fails closed until the file is repaired or removed. This item exists because no other reader reports the store's own readability — the learning API and Growth surface would show a healthy-looking empty registry.`,
    '',
    EVIDENCE,
    '',
    `Find out why the file cannot be read: permissions on ~/.ashlr/learn/harness/ (the directory is 0700 and the file 0600), a truncated or hand-edited JSON document, a state written by a newer schema version (v !== 1), or a file over the 2 MiB cap that compaction failed to shrink. If the file is corrupt, the safest repair is to move it aside and let the registry rebuild an empty state — queued and running experiments are lost either way, but the track resumes. Run the affected suite. ${NO_CHANGE}`,
  ].join('\n');
}

function runningPrompt(stale: readonly QueueExperiment[], nowMs: number): string {
  const ids = listedIds(stale.map((e) => e.id));
  const oldest = stale.reduce((a, b) => {
    const aMs = a.heartbeatAtMs ?? 0;
    const bMs = b.heartbeatAtMs ?? 0;
    return bMs < aMs ? b : a;
  });
  const unrecorded = stale.filter((e) => e.heartbeatAtMs === null).length;
  const heartbeatNote = unrecorded > 0
    ? ` ${unrecorded} of them have no usable heartbeat recorded at all — the registry's sweep presumes those dead the same way.`
    : '';
  return [
    `Phantom's harness experiment track has ${stale.length} experiment(s) recorded 'running' whose heartbeat evidence is older than ${Math.round(EXPERIMENT_RUNNING_STALE_MS / 3_600_000)}h or absent — dead runner leases the lazy sweep has not reached.`,
    '',
    `The registry presumes a runner dead after 30 minutes without a heartbeat (RUNNER_STALE_MS), and the only code that fails a stale 'running' experiment is the sweep inside runNextExperiment — which runs only on idle or overnight daemon ticks. Experiments recorded stuck: ${ids}. The oldest recorded heartbeat was ${oldest.heartbeatAtMs === null ? 'never written' : `${ageText(nowMs - oldest.heartbeatAtMs)} ago`}.${heartbeatNote} While they sit 'running' they misreport the track's state, pin their candidate versions against pruning, and hold experiment slots the queue behind them could use.`,
    '',
    EVIDENCE,
    '',
    `Check whether the runner processes are actually alive — the file records pid and host per runner, and a same-host pid that still lives means the heartbeat writer is what failed, not the experiment. Then find out why no experiment pass has run: the idle/overnight gate in tick-hooks-live.ts (fleet queue, scanned backlog and waiting verifies must all be empty, or an overnight window active), EXPERIMENT_POLL_INTERVAL_MS, or a fleet that simply never idles and has no overnight window configured. If the stuck experiments are already swept or finished — the file moved on — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function queuedPrompt(stale: readonly QueueExperiment[], queuedTotal: number, nowMs: number): string {
  const oldest = stale.reduce((a, b) => (a.queuedAtMs ?? Infinity) <= (b.queuedAtMs ?? Infinity) ? a : b);
  const unaged = queuedTotal - stale.length;
  const ids = listedIds(stale.map((e) => e.id));
  return [
    `Phantom's harness experiment queue is not draining: ${queuedTotal} experiment(s) sit 'queued' and ${stale.length} of them have waited longer than ${Math.round(EXPERIMENT_QUEUED_STALE_MS / 3_600_000)}h since queueing.`,
    '',
    `The oldest waited ${oldest.queuedAtMs === null ? 'an unrecorded time' : `since ${new Date(oldest.queuedAtMs).toISOString()} (${ageText(nowMs - oldest.queuedAtMs)} ago)`}. Stuck experiments: ${ids}.${unaged > 0 ? ` ${unaged} further queued experiment(s) are younger than the bar or carry no parseable queuedAt.` : ''} runNextExperiment is the only drainer and it runs only inside idle or overnight daemon windows — a queue this old means every window since then either never came, refused the executor's preflight silently, found no free slot, or never reached the experiment pass at all.`,
    '',
    EVIDENCE,
    '',
    `Find out which drain path is missing: check whether overnight windows are configured and firing (daemon/overnight-status.ts), whether the fleet ever reaches the all-empty idle condition the tick gate requires, whether the local-eval executor's preflight keeps refusing (it returns early and leaves experiments queued without a trace), and whether EXPERIMENT_SLOTS leaves room. A manual drain exists — src/core/local-eval/main.ts --experiments — but the fix belongs in whatever keeps the automatic path from running. If the queue has since drained — the file moved on — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function hypothesesPrompt(aged: readonly QueueHypothesis[], openTotal: number, oldestAgeMs: number | null, nowMs: number): string {
  const targets = [...new Set(aged.map((h) => h.target).filter((t): t is string => t !== null))];
  const targetNote = targets.length > 0 ? ` Recorded targets: ${targets.slice(0, 4).join(', ')}${targets.length > 4 ? ', …' : ''}.` : '';
  const ids = listedIds(aged.map((h) => h.id));
  return [
    `Phantom's harness track is recording hypotheses faster than it tests them: ${openTotal} hypothesis(es) sit open and ${aged.length} have waited longer than ${Math.round(HYPOTHESIS_STALE_MS / 86_400_000)} days for an experiment.start.${oldestAgeMs !== null ? ` The oldest has been open ${ageText(nowMs - oldestAgeMs)}.` : ''}`,
    '',
    `Open hypotheses come from Leader memos (auto-converted to experiment.start actions), the daemon tuning pass's harnessHypothesesFromTuning, insight sweeps and manual entries, and leave only when startExperiment accepts one — which refuses unexercisable patches and duplicate pending candidates. Aged hypotheses: ${ids}.${targetNote} ${openTotal - aged.length} further open hypothesis(es) are younger than the bar or carry no parseable createdAt.`,
    '',
    EVIDENCE,
    '',
    `Find out which side is stuck: whether the Leader's memo→experiment.start conversion stopped running or keeps refusing these hypotheses (check leader.ts/leader-apply.ts and the recorded requestedBy on any queued experiments), whether startExperiment's exercisability check rejects the recorded patches, or whether non-memo sources (tuning pass, insights) are accumulating hypotheses nothing promotes. If the hypotheses have since been started or pruned — the file moved on — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

/**
 * Backlog items for the harness state file's non-terminal starvation cells on
 * `repo`. Total: any read or fold failure yields no items rather than throwing
 * into discovery.
 */
export async function harnessQueueBacklogItems(opts: HarnessQueueItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (!CLOUD_REPO_PATTERN.test(repo) || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const statePath = opts.statePath ?? harnessStatePath();
    const read = readQueueState(statePath);
    if (read.kind === 'missing') return [];

    if (read.kind === 'degraded') {
      return [{
        id: 'harness-queue-store',
        title: 'Harness state store is unreadable — the self-improvement track is blind',
        prompt: storePrompt(read.detail),
        area: 'harness',
        priority: 2,
        repo,
      }];
    }

    const candidates: CloudBacklogItem[] = [];
    const withRepo = (item: CloudBacklogItem): CloudBacklogItem => ({ ...item, repo });
    const { hypotheses, experiments } = read;

    const staleRunning = experiments.filter((e) =>
      e.status === 'running' && (e.heartbeatAtMs === null || nowMs - e.heartbeatAtMs > EXPERIMENT_RUNNING_STALE_MS));
    if (staleRunning.length > 0) {
      candidates.push(withRepo({
        id: 'harness-queue-running',
        title: `Harness experiment(s) stuck 'running' past the dead-runner bound (${staleRunning.length})`,
        prompt: runningPrompt(staleRunning, nowMs),
        area: 'harness',
        priority: 3,
      }));
    }

    const queued = experiments.filter((e) => e.status === 'queued');
    const staleQueued = queued.filter((e) => e.queuedAtMs !== null && nowMs - e.queuedAtMs > EXPERIMENT_QUEUED_STALE_MS);
    if (staleQueued.length > 0) {
      candidates.push(withRepo({
        id: 'harness-queue-queued',
        title: `Harness experiment queue not draining — ${staleQueued.length} queued past ${Math.round(EXPERIMENT_QUEUED_STALE_MS / 3_600_000)}h`,
        prompt: queuedPrompt(staleQueued, queued.length, nowMs),
        area: 'harness',
        priority: 3,
      }));
    }

    let oldestHypothesisMs: number | null = null;
    for (const h of hypotheses) {
      if (h.createdAtMs !== null && (oldestHypothesisMs === null || h.createdAtMs < oldestHypothesisMs)) oldestHypothesisMs = h.createdAtMs;
    }
    const agedHypotheses = hypotheses.filter((h) => h.createdAtMs !== null && nowMs - h.createdAtMs > HYPOTHESIS_STALE_MS);
    const oldestAgeMs = oldestHypothesisMs === null ? null : nowMs - oldestHypothesisMs;
    if (agedHypotheses.length >= 2 || (agedHypotheses.length >= 1 && oldestAgeMs !== null && oldestAgeMs > HYPOTHESIS_FOSSIL_MS)) {
      candidates.push(withRepo({
        id: 'harness-queue-hypotheses',
        title: `Open harness hypotheses are aging untested (${agedHypotheses.length} past ${Math.round(HYPOTHESIS_STALE_MS / 86_400_000)}d)`,
        prompt: hypothesesPrompt(agedHypotheses, hypotheses.length, oldestAgeMs, nowMs),
        area: 'harness',
        priority: 3,
      }));
    }

    const limit = Math.max(1, Math.min(opts.limit ?? HARNESS_QUEUE_MAX_ITEMS, HARNESS_QUEUE_ITEM_HARD_MAX));
    return candidates.slice(0, limit);
  } catch {
    return [];
  }
}
