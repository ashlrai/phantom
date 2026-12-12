/**
 * jobs.jsonl node-runner finish rows → self-improvement backlog items.
 *
 * `phm node run-once`/the node worker's reference runner
 * (src/core/drive/nodes/runner.ts, protocol phm-node-worker/v1)
 * executes one claimed queue job's pack — today the closed
 * NODE_RUNNER_PACKS set `shell-check` and `omlx-chat` — under a fenced
 * claim lease it renews every 3 seconds against a 60-second deadline,
 * then appends exactly one `phm-node-runner.v1` finish row to
 * metrics/jobs.jsonl under the fleet runs directory: the logical
 * `jobId` (`ready:<job>:<attempt>`), the attempt-scoped `job`
 * (`<jobId>:<token>`), the `node` that ran it, the `pack`, the claim
 * fencing tokens and the recorded `outcome` — 'succeeded' (the pack
 * completed and staged its immutable per-job result artifact),
 * 'fenced' (the claim's lease was lost mid-run — renewal failed,
 * expiry passed, the node was demoted or the runner was stopped) or
 * 'failed' (the pack errored or its result could not be staged).
 *
 * The router outcome fold joins the newest recognized row onto each
 * job's router.outcome.v1 record as `node_outcome`/`node_id`/
 * `node_pack` (src/core/router/outcomes.ts), `phm router outcomes`
 * prints the per-node tallies, and tune.ts/weight-proposals.ts carry
 * per-cohort `node_verdicts` as advisory context — but every
 * dispatchd-dialect jobs.jsonl feed skips node-pool rows
 * (isNodePoolLedgerRow), and no fold turned recurring adverse runner
 * verdicts into work. A node that keeps losing its lease mid-pack, a
 * pack whose provider keeps erroring, or one logical job whose every
 * attempt ends fenced or failed looked like ordinary telemetry in a
 * file nobody opened: requeue churn, duplicated pack work and stalled
 * queue jobs with no backlog item behind them. The sibling
 * session-pool machinery got session-lease-backlog.ts for exactly
 * this class of signal; the node runner is the uncovered sibling.
 *
 * nodeRunnerBacklogItems carries the same bounded read into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the session-lease feed beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read once through readLedgerTail's
 *    bounded no-follow tail at ROUTER_OUTCOME_LEDGER_LIMIT; nothing is
 *    written and no network is touched. A missing ledger is the
 *    writer's normal first-run/unused state and yields no items; an
 *    unreadable or non-file read emits nothing here because the
 *    sibling jobs-ledger feeds already emit the journal-health item.
 *  - Adverse means recorded, never inferred. Only finish rows inside
 *    the writer's contract count — the phm-node-runner.v1 schema, a
 *    `finish` event, an `outcome` inside the producer's closed
 *    succeeded/fenced/failed vocabulary and a parseable ts — and only
 *    'fenced'/'failed' are adverse. 'succeeded' is the recorded
 *    healthy verdict; a word outside the vocabulary skips the row
 *    entirely, never guessed. The fold counts what the rows recorded:
 *    finishes of every outcome (the share denominator), the fenced
 *    and failed split (different causes — lease loss versus pack or
 *    staging error), and the entity attribution the row carries.
 *  - Recurring means recorded across days. The fleet cell emits only
 *    at NODE_RUNNER_MIN_ADVERSE adverse finishes spanning
 *    NODE_RUNNER_MIN_DAYS distinct UTC days AND a material share of
 *    recorded finishes (NODE_RUNNER_MIN_ADVERSE_SHARE) — enough
 *    events that the churn is a pattern, not one node reboot, and
 *    enough share that high-volume pools do not emit on background
 *    noise. A node or pack cell emits when one recorded `node`/`pack`
 *    id carries NODE_RUNNER_ENTITY_MIN_ADVERSE adverse finishes
 *    across NODE_RUNNER_MIN_DAYS distinct days at
 *    NODE_RUNNER_ENTITY_MIN_SHARE of that entity's own finishes —
 *    one machine or one pack failing a material fifth of the time is
 *    degraded infrastructure, while rare fences on a busy node stay
 *    noise. A job cell emits when one logical job
 *    (`ready:<job>:<attempt>` normalized to `<job>`) went adverse at
 *    NODE_RUNNER_JOB_MIN_ADVERSE across distinct days — a poison pill
 *    judged on its own recurrence, no share bar because the job's
 *    attempts are the unit of work.
 *  - Fleet machinery only. The runner rows describe this install's
 *    node-pool execution machinery and carry no repository column, so
 *    items emit only when the backlog target's repository name is
 *    'phantom' — the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Dedup is downstream. The item id hashes the cell identity —
 *    never the counts, nodes, packs or timestamps — so a refresh
 *    re-derives the same ids and appendUserBacklogItems adds only
 *    what is new; a pool whose adverse finishes stop simply stops
 *    re-adding.
 *  - Every emitted prompt keeps the evidence framing and the
 *    no-change escape: counts are quoted only as recorded, the
 *    bounded window and lower-bound flag are named, and the brief
 *    names the reproduction pointers plus the honest alternatives.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { NODE_RUNNER_SCHEMA } from '../fleet/jobs-ledger-dialect.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_LIMIT, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit: one fleet cell plus the entity cells below. */
export const NODE_RUNNER_BACKLOG_MAX_ITEMS = 8;
const NODE_RUNNER_ITEM_HARD_MAX = 25;
/** Adverse finishes the fleet cell needs before the churn counts as recurring evidence. */
export const NODE_RUNNER_MIN_ADVERSE = 3;
/** Distinct UTC days the evidence must span — recurring means recorded across days. */
export const NODE_RUNNER_MIN_DAYS = 2;
/**
 * The adverse finishes must be at least this share of all recorded runner
 * finishes in the window — a material churn rate, so a high-volume pool's
 * rare fenced claims stay noise instead of work.
 */
export const NODE_RUNNER_MIN_ADVERSE_SHARE = 0.1;
/** Adverse finishes one node or pack needs before it reads as degraded infrastructure. */
export const NODE_RUNNER_ENTITY_MIN_ADVERSE = 2;
/**
 * The entity's adverse finishes must be at least this share of that
 * entity's own recorded finishes — one machine or one pack failing a
 * material fifth of the time, stricter than the fleet bar because the
 * cell names a single suspect.
 */
export const NODE_RUNNER_ENTITY_MIN_SHARE = 0.2;
/** Adverse finishes one logical job needs before it reads as a poison pill. */
export const NODE_RUNNER_JOB_MIN_ADVERSE = 2;
/** Entity cells one call may emit, highest adverse counts first. */
export const NODE_RUNNER_ENTITY_MAX_ITEMS = 6;
/** The fleet's own repository label: node-runner evidence is this install's machinery, never another target's. */
const FLEET_REPO = 'ashlrai/phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded ids are unbounded text; flatten, scrub and cap before prompt use. */
const FIELD_MAX = 120;
/** `ready:<job>:<attempt>` — the node-pool logical queue id shape ready-bridge assigns. */
const READY_JOB_ID = /^ready:(.+):(\d+)$/;
/**
 * The producer's closed finish-outcome vocabulary
 * (src/core/drive/nodes/runner.ts): `succeeded` — the pack completed
 * and staged its result artifact — `fenced` — the claim's lease was
 * lost mid-run — and `failed` — the pack errored or its result could
 * not be staged. A word outside it skips the row entirely.
 */
const NODE_RUNNER_OUTCOMES: ReadonlySet<string> = new Set(['succeeded', 'fenced', 'failed']);
const NODE_RUNNER_ADVERSE: ReadonlySet<string> = new Set(['fenced', 'failed']);
/**
 * Bounded identifier shape for the runner's `node` and `pack` fields —
 * the same alphabet and 63-character bound the router outcome fold
 * applies (NODE_RUNNER_ID in src/core/router/outcomes.ts). A malformed
 * value joins no entity cell without discarding the recorded verdict.
 */
const NODE_RUNNER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;

export interface NodeRunnerItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Ledger override (default: <runsDir>/metrics/jobs.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default NODE_RUNNER_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** One recorded entity's adverse finish evidence inside the window. */
export interface NodeRunnerEntityCell {
  /** The recorded `node` id, `pack` name or normalized logical job id the cell keys on. */
  key: string;
  /** finish rows of any outcome on this entity — the share denominator. */
  finishes: number;
  /** 'fenced' finishes — the claim's lease was lost mid-run. */
  fenced: number;
  /** 'failed' finishes — the pack errored or its result could not be staged. */
  failed: number;
  /** Sorted distinct UTC days carrying an adverse finish on this entity. */
  days: string[];
}

/** What the bounded tail's node-runner rows recorded. */
export interface NodeRunnerFold {
  /** Recognized finish rows of any outcome — the share denominator. */
  finishes: number;
  /** finish rows with outcome 'succeeded' — the recorded healthy verdict. */
  succeeded: number;
  /** finish rows with outcome 'fenced' or 'failed' — the adverse verdicts. */
  adverse: number;
  /** adverse finishes whose outcome was 'fenced'. */
  fenced: number;
  /** adverse finishes whose outcome was 'failed'. */
  failed: number;
  /** Sorted distinct UTC days carrying an adverse finish. */
  adverseDays: string[];
  /** Per recorded `node` id, finishes and adverse evidence. */
  nodes: NodeRunnerEntityCell[];
  /** Per recorded `pack` name, finishes and adverse evidence. */
  packs: NodeRunnerEntityCell[];
  /** Per normalized logical job id (`ready:<job>:<attempt>` folds to `<job>`), finishes and adverse evidence. */
  jobs: NodeRunnerEntityCell[];
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

function isoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Journal-recorded ids are unbounded text; flatten, scrub and cap before prompt use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/**
 * The logical job an adverse finish belongs to: `ready:<job>:<attempt>`
 * normalizes to `<job>` so repeated attempts of the same work pool into
 * one cell; any other recorded id stands as itself.
 */
export function nodeRunnerJobKey(jobId: string): string {
  const match = READY_JOB_ID.exec(jobId);
  return match ? match[1]! : jobId;
}

interface EntityTally {
  finishes: number;
  fenced: number;
  failed: number;
  adverseDays: Set<string>;
}

function tallyEntity(map: Map<string, EntityTally>, key: string, outcome: string, day: string): void {
  const cell = map.get(key) ?? { finishes: 0, fenced: 0, failed: 0, adverseDays: new Set<string>() };
  cell.finishes += 1;
  if (outcome === 'fenced') cell.fenced += 1;
  else if (outcome === 'failed') cell.failed += 1;
  if (NODE_RUNNER_ADVERSE.has(outcome)) cell.adverseDays.add(day);
  map.set(key, cell);
}

function entityCells(map: Map<string, EntityTally>): NodeRunnerEntityCell[] {
  return [...map.entries()]
    .map(([key, cell]) => ({
      key,
      finishes: cell.finishes,
      fenced: cell.fenced,
      failed: cell.failed,
      days: [...cell.adverseDays].sort(),
    }))
    .sort((a, b) => (b.fenced + b.failed) - (a.fenced + a.failed) || a.key.localeCompare(b.key));
}

/**
 * Pure: fold jobs.jsonl text into the node-runner finish evidence.
 * Only `phm-node-runner.v1` rows inside the writer's contract count —
 * a `finish` event, an `outcome` inside the closed
 * succeeded/fenced/failed vocabulary and a parseable ts; a row without
 * a placeable stamp is skipped — evidence must sit inside the window,
 * never guessed — and a finish's day comes from its own ts. A finish
 * without a usable `jobId`/`node`/`pack` still counts toward the fleet
 * totals but joins no entity cell; a `node`/`pack` outside the
 * bounded id shape joins no cell of its kind without discarding the
 * recorded verdict.
 */
export function foldNodeRunnerEvents(text: string): NodeRunnerFold {
  let finishes = 0, succeeded = 0, adverse = 0, fenced = 0, failed = 0;
  const adverseDaySet = new Set<string>();
  const nodes = new Map<string, EntityTally>();
  const packs = new Map<string, EntityTally>();
  const jobs = new Map<string, EntityTally>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (row['schema'] !== NODE_RUNNER_SCHEMA) continue;
    if (row['event'] !== 'finish') continue;
    const outcome = row['outcome'];
    if (typeof outcome !== 'string' || !NODE_RUNNER_OUTCOMES.has(outcome)) continue;
    const atMs = isoMs(row['ts']);
    if (atMs === null) continue;
    const day = utcDayOf(atMs);
    finishes += 1;
    if (outcome === 'succeeded') {
      succeeded += 1;
    } else {
      adverse += 1;
      if (outcome === 'fenced') fenced += 1;
      else failed += 1;
      adverseDaySet.add(day);
    }
    const node = row['node'];
    if (typeof node === 'string' && NODE_RUNNER_ID.test(node)) tallyEntity(nodes, node, outcome, day);
    const pack = row['pack'];
    if (typeof pack === 'string' && NODE_RUNNER_ID.test(pack)) tallyEntity(packs, pack, outcome, day);
    const jobId = row['jobId'];
    if (typeof jobId === 'string' && jobId.trim() !== '') {
      const key = nodeRunnerJobKey(jobId.trim());
      if (key !== '') tallyEntity(jobs, key, outcome, day);
    }
  }
  return {
    finishes, succeeded, adverse, fenced, failed,
    adverseDays: [...adverseDaySet].sort(),
    nodes: entityCells(nodes),
    packs: entityCells(packs),
    jobs: entityCells(jobs),
  };
}

/** One cell that cleared its bars: the fleet pool, one node, one pack or one logical job. */
export interface NodeRunnerCell {
  kind: 'fleet' | 'node' | 'pack' | 'job';
  /** The recorded node id, pack name or normalized job id; null for the fleet cell. */
  key: string | null;
  /** finish rows of any outcome on the cell's scope — the share denominator. */
  finishes: number;
  /** Adverse ('fenced' + 'failed') finishes on the cell's scope. */
  adverse: number;
  /** 'fenced' finishes on the cell's scope. */
  fenced: number;
  /** 'failed' finishes on the cell's scope. */
  failed: number;
  /** Sorted distinct UTC days carrying an adverse finish on the cell's scope. */
  days: string[];
  /** The fold's window totals, for prompt denominators. */
  fleetFinishes: number;
  fleetSucceeded: number;
  lowerBound: boolean;
}

/**
 * Pure: the cells of a fold that cleared the bars. The fleet cell needs
 * the fleet bars plus the material share of recorded finishes; a node
 * or pack cell needs its own recurrence and share bars; a job cell
 * needs its own recurrence bars. Sorted fleet-first, then entities by
 * adverse count.
 */
export function selectNodeRunnerCells(fold: NodeRunnerFold, lowerBound = false): NodeRunnerCell[] {
  const cells: NodeRunnerCell[] = [];
  const shareOk = fold.finishes > 0 && fold.adverse / fold.finishes >= NODE_RUNNER_MIN_ADVERSE_SHARE;
  if (fold.adverse >= NODE_RUNNER_MIN_ADVERSE
    && fold.adverseDays.length >= NODE_RUNNER_MIN_DAYS
    && shareOk) {
    cells.push({
      kind: 'fleet', key: null,
      finishes: fold.finishes, adverse: fold.adverse, fenced: fold.fenced, failed: fold.failed,
      days: fold.adverseDays, fleetFinishes: fold.finishes, fleetSucceeded: fold.succeeded, lowerBound,
    });
  }
  const entityCell = (kind: 'node' | 'pack' | 'job', entity: NodeRunnerEntityCell): NodeRunnerCell | null => {
    const adverse = entity.fenced + entity.failed;
    const shareOkEntity = entity.finishes > 0 && adverse / entity.finishes >= NODE_RUNNER_ENTITY_MIN_SHARE;
    if (kind === 'job') {
      if (adverse < NODE_RUNNER_JOB_MIN_ADVERSE || entity.days.length < NODE_RUNNER_MIN_DAYS) return null;
    } else if (adverse < NODE_RUNNER_ENTITY_MIN_ADVERSE || entity.days.length < NODE_RUNNER_MIN_DAYS || !shareOkEntity) {
      return null;
    }
    return {
      kind, key: entity.key,
      finishes: entity.finishes, adverse, fenced: entity.fenced, failed: entity.failed,
      days: entity.days, fleetFinishes: fold.finishes, fleetSucceeded: fold.succeeded, lowerBound,
    };
  };
  const entities = [
    ...fold.nodes.map((e) => entityCell('node', e)),
    ...fold.packs.map((e) => entityCell('pack', e)),
    ...fold.jobs.map((e) => entityCell('job', e)),
  ].filter((c): c is NodeRunnerCell => c !== null)
    .sort((a, b) => b.adverse - a.adverse || b.days.length - a.days.length || a.kind.localeCompare(b.kind) || (a.key ?? '').localeCompare(b.key ?? ''));
  cells.push(...entities.slice(0, NODE_RUNNER_ENTITY_MAX_ITEMS));
  return cells;
}

const NO_CHANGE = 'If the window has rolled forward, adverse finishes stopped recurring (nodes stabilized or were withdrawn, packs were fixed or retired, claim TTLs and lease renewal were retuned, the offending job completed or was withdrawn), the bounded tail lost the evidence, or the cause is owner-side or pinned ops machinery — host power state, node hardware or provider quota, the Security-reviewed dispatcher/launcher files under contrib/mac and ~/.ashlr-runs/bin — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the write-only-verdict gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the phm-node-runner.v1 finish rows of metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — one row per claimed pack execution src/core/drive/nodes/runner.ts appends when runNodeRunner returns or throws: the logical jobId (`ready:<job>:<attempt>`), the attempt-scoped job (`<jobId>:<token>`), the node that ran it, the pack, and the recorded outcome — \'succeeded\' (the pack completed and staged its immutable per-job result artifact), \'fenced\' (the claim\'s lease was lost mid-run — renewal failed, expiry passed, the node was demoted or the runner was stopped) or \'failed\' (the pack errored or its result could not be staged). `phm router outcomes --json` prints the per-node verdict tallies the router outcome fold joins as node_outcome/node_id/node_pack; until this feed the rows fed only those report tallies — no fold turned recurring fenced or failed executions into work.';

/** What this repository owns for the fleet cell: where the runner, lease and pack paths live. */
const FLEET_OWNS = 'the node-runner machinery this repository owns: runNodeRunner\'s pack execution, result staging and lease fencing in src/core/drive/nodes/runner.ts (the renew cadence, the 60-second deadline, the fenced-versus-failed split), the claim lease, expiry and completion fencing in src/core/drive/nodes/ (state.ts, index.ts), the pack implementations shellCheck and omlxChat and their provider-binary resolution in runner.ts/provider-binary.ts, and the worker/bridge wiring that hands jobs to runners (worker.ts, ready-bridge.ts). A recurring adverse finish means one of those paths is degrading — find which: leases lost on renew across nodes (a claim TTL or heartbeat problem), packs erroring on their provider or sandbox (omlx-chat\'s local model endpoint or caps, shell-check\'s permission sandbox), results failing to stage, or runners being stopped mid-pack. Check whether the recorded pattern concentrates on particular nodes, packs or times of day before changing policy — and if the cause is node hardware, provider quota or pinned ops machinery only the owner can fix, report no-change and name the evidence.';

/** What this repository owns for a node cell: the per-machine investigation. */
const NODE_OWNS = 'one recorded node whose pack executions keep ending fenced or failed — that machine is the suspect. Find whether its runner keeps losing the claim lease (a stalled renew, an expired claim TTL, repeated demotion or SIGTERM stops), whether its packs keep erroring (the omlx-chat local model down or refusing, the shell-check sandbox broken, provider binaries missing), or whether the node should be withdrawn from the pool until the cause is fixed. The node registry, claim fencing and runner code are this repository\'s; if the cause is that machine\'s hardware, power state or provider quota only the owner can fix, report no-change and name the evidence.';

/** What this repository owns for a pack cell: the per-pack investigation. */
const PACK_OWNS = 'one recorded pack whose executions keep ending fenced or failed across nodes — the pack itself is the suspect. Find whether its implementation in src/core/drive/nodes/runner.ts is failing on its provider or sandbox (omlx-chat\'s local lane plan, endpoint or model caps; shell-check\'s permission-sandbox exec), whether its provider binary resolution in provider-binary.ts picks a missing or stale binary, or whether the pack outgrew the runner\'s 60-second deadline and needs a bounded-time redesign or retirement. The pack code and provider resolution are this repository\'s; if the cause is the local model host\'s health only the owner can fix, report no-change and name the evidence.';

/** What this repository owns for a job cell: the poison-pill investigation. */
const JOB_OWNS = 'one logical queue job whose attempts keep ending fenced or failed on node runners — a poison pill whose every attempt dies the same way, the task itself is the suspect. Find whether the job\'s spec outruns what a pack can do inside the runner\'s bounds (a pack that cannot express the work, a result the staging path refuses, requirements no NODE_RUNNER_PACKS member satisfies), whether its shape reliably loses the claim lease (work that outlives renewals or the 60-second deadline), or whether the job should route away from the node pool or be withdrawn. The queue spec and runner policy are this repository\'s; if the job is pinned ops work, owner-side, or was already withdrawn, report no-change and name the evidence.';

const daysText = (days: readonly string[]): string => days.slice().sort().join(', ');
const adverseText = (cell: NodeRunnerCell): string =>
  `${cell.adverse} adverse finish(es) (${cell.fenced} fenced, ${cell.failed} failed)`;

function cellTitle(cell: NodeRunnerCell): string {
  switch (cell.kind) {
    case 'fleet': return 'Node-runner pack executions keep fencing or failing';
    case 'node': return `Node '${fieldText(cell.key ?? '')}' keeps fencing or failing pack runs`;
    case 'pack': return `Node-runner pack '${fieldText(cell.key ?? '')}' keeps fencing or failing`;
    case 'job': return `Node-pool job '${fieldText(cell.key ?? '')}' keeps fencing or failing on runners`;
  }
}

function fleetPrompt(cell: NodeRunnerCell): string {
  const share = cell.finishes > 0 ? `${Math.round((cell.adverse / cell.finishes) * 100)}%` : 'unknown';
  const bound = cell.lowerBound ? ' The jobs.jsonl tail was truncated, so every count here is a lower bound.' : '';
  return [
    `Phantom's node runners keep ending pack executions without a recorded success — ${adverseText(cell)} across ${cell.days.length} distinct UTC day(s) (${daysText(cell.days)}) out of ${cell.finishes} recorded runner finish(es) (${share} of finishes; ${cell.fleetSucceeded} succeeded in the window). Each adverse finish is the runner's own verdict: 'fenced' means the claim's lease was lost mid-run and 'failed' means the pack errored or its result could not be staged — the work requeues and can run again.`,
    '',
    EVIDENCE,
    '',
    `What this repository owns: ${FLEET_OWNS}${bound} If the window no longer reproduces the churn — ${NO_CHANGE}`,
  ].join('\n');
}

function entityPrompt(cell: NodeRunnerCell): string {
  const name = fieldText(cell.key ?? '');
  const share = cell.finishes > 0 ? `${Math.round((cell.adverse / cell.finishes) * 100)}%` : 'unknown';
  const bound = cell.lowerBound ? ' The jobs.jsonl tail was truncated, so every count here is a lower bound.' : '';
  const fleetContext = cell.kind === 'job'
    ? ''
    : `, inside a fleet window of ${cell.fleetFinishes} recorded runner finish(es) (${cell.fleetSucceeded} succeeded)`;
  const escape = cell.kind === 'job'
    ? 'the job has since completed, been withdrawn or rerouted'
    : cell.kind === 'node'
      ? 'the node stabilized, was withdrawn from the pool or its packs were fixed'
      : 'the pack was fixed or retired';
  return [
    `Phantom's node runners recorded ${adverseText(cell)} for the same ${cell.kind} '${name}' across ${cell.days.length} distinct UTC day(s) (${daysText(cell.days)}), out of ${cell.finishes} recorded finish(es) on that ${cell.kind}${fleetContext} (${share} adverse). Each adverse finish is the runner's own verdict — 'fenced' lease loss or 'failed' pack/staging error — and the same ${cell.kind} failing this way repeatedly is a pattern, not noise.`,
    '',
    EVIDENCE,
    '',
    `What this repository owns: ${cell.kind === 'node' ? NODE_OWNS : cell.kind === 'pack' ? PACK_OWNS : JOB_OWNS}${bound} If ${escape}, or the window no longer reproduces the adverse finishes — ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: NodeRunnerCell, repo: string): CloudBacklogItem {
  const key = cell.kind === 'fleet' ? 'fleet' : `${cell.kind}:${cell.key}`;
  const id = `fleet-noderunner-${createHash('sha256').update(`node-runner:${key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cell.kind === 'fleet' ? fleetPrompt(cell) : entityPrompt(cell),
    area: 'node-runner',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** Backlog items for the jobs ledger's recurring node-runner adverse finishes. Total: any read or fold failure yields no items. */
export async function nodeRunnerBacklogItems(opts: NodeRunnerItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const path = opts.journalPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, ROUTER_OUTCOME_LEDGER_LIMIT);
    // A missing ledger is a clean empty source; an unreadable or non-file
    // read means evidence exists that cannot be trusted — fail closed. A
    // truncated tail still folds, lower-bound flagged.
    if (tail.state !== 'read') return [];
    const fold = foldNodeRunnerEvents(tail.text);
    const cells = selectNodeRunnerCells(fold, tail.truncated === true);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? NODE_RUNNER_BACKLOG_MAX_ITEMS, NODE_RUNNER_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo));
  } catch {
    return [];
  }
}
