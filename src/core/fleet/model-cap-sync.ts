/**
 * model-cap-sync.ts — the daemon-side recorder for per-model usage caps.
 *
 * `metrics/model-caps.json` (`model-caps.v1`) is the fleet's mark for "this
 * model hit its own usage limit": `phm pools` and `GET /api/app/pools` list
 * live marks as `cappedModels`, and `pickModel` falls a capped model to the
 * next one in its lane chain. The file had readers but no writer — the
 * documented producer was the dispatcher calling `recordCapFromLog` and
 * `recordModelSuccess` at finish, which lives in pinned ops code outside
 * this repo's reach. This module folds the same evidence after the fact,
 * on the self-improvement cadence beside empty-tag-sync:
 *
 *   - CANDIDATES are the jobs ledger's current-attempt finishes inside the
 *     window — `currentAttemptFinishes`, the same fold `phm jobs empty` and
 *     empty-tag-sync run, so a finish superseded by a newer launch,
 *     batch claim or launch reservation is never read. Precheck skips carry
 *     no worker log and stay out.
 *   - CAP EVIDENCE is the job's `<runs>/<id>.log` tail through
 *     `capFromLog` — the same bounded read and detector the finish-time
 *     call would use. Only model-specific limit wording marks a model;
 *     plan-wide limits and rate limits name no model and record nothing.
 *     `capped_at` is the finish row's own timestamp, never the sync clock.
 *   - SUCCESS EVIDENCE is a finish whose raw row says `empty === false`
 *     outright — a finish row without the field is unknown, not a success,
 *     and an EMPTY_DONE marker vetoes it. The model that ran comes from
 *     the job's `.base.meta` `SUBLANE`/`MODEL` lines — the dispatcher's own
 *     record of the actual launch, immune to jobs-ledger tail truncation —
 *     falling back to the launch row's `sublane`/`model` fields when the
 *     meta file is gone. A sublane marker wins over the configured model
 *     because launch.sh's Fable override is the one documented case where
 *     they diverge; every emitted name is one the meta or ledger actually
 *     recorded, never a guess.
 *   - ORDER IS THE LEDGER'S. Cap marks and success clears fold in finish
 *     time order over the pruned ledger, so a success ends only marks
 *     recorded before it and a later cap survives an earlier success.
 *
 * Honesty rules, same as every sibling sync:
 *  - Read-only over evidence, one bounded write. Only date-windowed ledger
 *    rows and 64 KiB log / 8 KiB meta tails are read; nothing is locked,
 *    spawned or fetched. An unreadable or non-file caps ledger skips the
 *    whole pass — read-modify-write over unknown state could drop marks.
 *  - Bounded and best-effort. Log reads per pass are capped; the remainder
 *    drains on later syncs. Ledger problems come back as `state`, write
 *    problems as `state: 'error'` — the job never throws.
 *  - Idempotent. `capped_at` is the finish timestamp and clears only remove
 *    strictly older marks, so a repeated pass over the same window writes
 *    the same file — or nothing when nothing changed.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  activeCaps, addCap, capFromLog, modelCapsPath, readModelCaps, writeModelCaps,
  type ModelCap,
} from './model-caps.js';
import { currentAttemptFinishes } from './empty-finishes.js';
import { ledgerEventName, ledgerRows, ledgerStateTokens, type LedgerRow } from './empty-cause.js';
import { readSource } from './runs-parked-queue.js';
import {
  readLedgerTail, ROUTER_OUTCOME_LEDGER_RELATIVE,
  type LedgerReadState, type LedgerTailRead,
} from '../router/outcomes.js';

/** Finish window for candidates — the fleet's usual 72 h evidence horizon. */
export const MODEL_CAP_SYNC_HOURS = 72;
/** Same per-job log tail `readEmptyJobs`/`jobs-empty-why` read for worker evidence. */
export const MODEL_CAP_LOG_TAIL_BYTES = 65_536;
/** `.base.meta` accumulates one MODEL/SUBLANE pair per attempt; the tail keeps the latest. */
export const MODEL_CAP_META_TAIL_BYTES = 8_192;
/** Worker-log reads per pass; the rest drain on later syncs. */
export const MODEL_CAP_SYNC_MAX_READS = 128;

export interface ModelCapSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as empty-tag-sync). */
  runsDir?: string;
  /** Injected jobs-ledger tail text; skips the jobs.jsonl read when set. */
  jobsText?: string;
  now?: () => Date;
  signal?: AbortSignal;
  /** Per-pass log-read cap; defaults to MODEL_CAP_SYNC_MAX_READS. */
  maxReads?: number;
}

export interface ModelCapSyncResult {
  /** Health of the jobs-ledger tail; only 'read' can fold finishes. */
  state: LedgerReadState | 'error';
  jobsPath: string;
  /** True when the jobs tail dropped older bytes — some finishes may be out of window. */
  truncated: boolean;
  /** Health of the model-caps ledger; 'not-read' when the pass never reached it. */
  capsState: LedgerReadState | 'not-read';
  /** Current-attempt finishes inside the window (precheck skips excluded). */
  candidates: number;
  /** Candidates whose worker log tail was read this pass. */
  processed: number;
  /** Candidates deferred past the per-pass read cap to a later sync. */
  deferred: number;
  /** Model-limit detections folded into marks this pass. */
  capsFound: number;
  /** Marks the folded file gained or refreshed. */
  marksWritten: number;
  /** Success clears that removed at least one strictly older mark. */
  clearsApplied: number;
  /** Whether model-caps.json was (re)written this pass. */
  wrote: boolean;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

function emptyResult(state: ModelCapSyncResult['state'], jobsPath: string): ModelCapSyncResult {
  return {
    state, jobsPath, truncated: false, capsState: 'not-read',
    candidates: 0, processed: 0, deferred: 0, capsFound: 0,
    marksWritten: 0, clearsApplied: 0, wrote: false,
  };
}

async function tailOrInjected(injected: string | undefined, path: string): Promise<LedgerTailRead> {
  if (injected !== undefined) return { state: 'read', text: injected, truncated: false };
  return readLedgerTail(path);
}

/** Launch-row fields worth attributing a finish to: the fleet-stamped sublane beats configured intent. */
interface LaunchAttribution { model: string | null; sublane: string | null }

/**
 * Pure: per-job launch attribution and explicit non-empty evidence from the
 * same ledger rows `currentAttemptFinishes` folded. Rows arrive in ledger
 * (append) order; the LAST matching row per job wins, which is the newest
 * attempt's evidence — the same row the attempt filter kept.
 */
function scanAttemptEvidence(rows: readonly LedgerRow[]): {
  launches: Map<string, LaunchAttribution>;
  explicitEmpty: Map<string, boolean>;
} {
  const launches = new Map<string, LaunchAttribution>();
  const explicitEmpty = new Map<string, boolean>();
  for (const { row, id } of rows) {
    const event = ledgerEventName(row);
    if (event === 'launch' || event === 'launched' || event === 'batch_claim') {
      const model = typeof row['model'] === 'string' && row['model'].trim() !== '' ? row['model'].trim() : null;
      const sublane = typeof row['sublane'] === 'string' && row['sublane'].trim() !== '' ? row['sublane'].trim() : null;
      launches.set(id, { model, sublane });
      continue;
    }
    // Only real end rows carry success evidence: finish events, and outcome
    // rows that recorded an explicit empty flag. The newest end row decides:
    // `empty === false` must be literal — a missing field is unknown, never
    // a success — and it retracts any earlier explicit verdict.
    const ended = event === 'finish' || (event === 'outcome' && typeof row['empty'] === 'boolean');
    if (!ended) continue;
    const marked = ledgerStateTokens(row).includes('EMPTY_DONE');
    if (row['empty'] === false && !marked) explicitEmpty.set(id, true);
    else if (row['empty'] === true || marked) explicitEmpty.set(id, false);
    else explicitEmpty.delete(id);
  }
  return { launches, explicitEmpty };
}

/**
 * Pure: model names `.base.meta` proves ran — the last SUBLANE marker and
 * MODEL record, which launch.sh appends per attempt after its overrides.
 * Returns [] when the file carried neither line.
 */
export function metaModelNames(text: string): string[] {
  let sublane: string | null = null;
  let model: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === 'SUBLANE' && typeof fields[1] === 'string') {
      const tag = fields[1]!.includes(':') ? fields[1]!.split(':').pop()! : fields[1]!;
      if (/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(tag)) sublane = tag.toLowerCase();
    } else if (fields[0] === 'MODEL' && typeof fields[3] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(fields[3]!)) {
      model = fields[3]!;
    }
  }
  return [...new Set([sublane, model].filter((name): name is string => name !== null))];
}

type CapEvent =
  | { at: number; seq: number; kind: 'cap'; cap: ModelCap }
  | { at: number; seq: number; kind: 'clear'; lane: string; model: string };

/**
 * Refresh `<runs>/metrics/model-caps.json` from the fleet jobs ledger and
 * worker evidence. Runs inside the daemon's model-cap-sync off-tick job on
 * the self-improvement cadence; safe to call any time. Never throws: ledger
 * problems come back as `state`, write problems as `state: 'error'`.
 */
export async function syncModelCapsFromJobsLedger(
  opts: ModelCapSyncOptions = {},
): Promise<ModelCapSyncResult> {
  const nowMs = (opts.now ?? (() => new Date()))().getTime();
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  try {
    const jobs = await tailOrInjected(opts.jobsText, jobsPath);
    if (jobs.state !== 'read') return emptyResult(jobs.state, jobsPath);
    if (opts.signal?.aborted) {
      return { ...emptyResult('read', jobsPath), truncated: jobs.truncated };
    }

    // The caps ledger gates the whole pass: an unreadable or non-file ledger
    // means read-modify-write could drop marks, so nothing is read or written.
    const current = await readModelCaps(runsDir);
    const capsState: ModelCapSyncResult['capsState'] = current === null
      ? 'unreadable'
      : existsSync(modelCapsPath(runsDir)) ? 'read' : 'missing';
    const base: ModelCapSyncResult = {
      ...emptyResult('read', jobsPath), truncated: jobs.truncated, capsState,
    };
    if (current === null) return base;

    const finishes = currentAttemptFinishes(jobs.text, nowMs, MODEL_CAP_SYNC_HOURS)
      .filter(finish => !finish.skipped)
      .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    if (finishes.length === 0) return base;

    const { rows } = ledgerRows(jobs.text, nowMs, MODEL_CAP_SYNC_HOURS);
    // Oldest→newest like currentAttemptFinishes, so "last row wins" names the
    // current attempt's evidence even when a late receipt lands out of order.
    const { launches, explicitEmpty } = scanAttemptEvidence(
      [...rows].sort((a, b) => a.at - b.at),
    );

    const events: CapEvent[] = [];
    const toProcess = finishes.slice(0, Math.max(0, opts.maxReads ?? MODEL_CAP_SYNC_MAX_READS));
    let capsFound = 0;
    let processed = 0;
    let skippedLane = 0;
    for (const [seq, finish] of toProcess.entries()) {
      if (opts.signal?.aborted) break;
      if (finish.lane === 'unknown') { skippedLane++; continue; } // a cap mark needs its lane; unattributed evidence stays unwritten
      processed++;
      const source = await readSource(join(runsDir, `${finish.id}.log`), MODEL_CAP_LOG_TAIL_BYTES, true);
      const cap = capFromLog(source.state === 'healthy' ? source.text : null, finish.lane, finish.at);
      if (cap) {
        capsFound++;
        events.push({ at: finish.at, seq, kind: 'cap', cap });
        continue;
      }
      // Success evidence: explicit non-empty finish plus a recorded model name.
      if (explicitEmpty.get(finish.id) !== true) continue;
      const meta = await readSource(join(runsDir, `${finish.id}.base.meta`), MODEL_CAP_META_TAIL_BYTES, true);
      const launch = launches.get(finish.id);
      const metaNames = meta.state === 'healthy' ? metaModelNames(meta.text) : [];
      // Meta names are all dispatcher-recorded actuals, so each may clear its
      // own mark. Without meta the ledger carries intent: the stamped sublane
      // (the one documented override) beats the configured model.
      const names = metaNames.length > 0
        ? metaNames
        : [launch?.sublane ?? launch?.model ?? null].filter((name): name is string => name !== null);
      for (const name of new Set(names)) {
        events.push({ at: finish.at, seq, kind: 'clear', lane: finish.lane, model: name.toLowerCase() });
      }
    }

    // Fold in finish order over the pruned ledger: a success ends only marks
    // strictly older than it; a later cap is never cleared by an earlier success.
    let caps = activeCaps(current, nowMs);
    let clearsApplied = 0;
    for (const event of events.sort((a, b) => a.at - b.at || a.seq - b.seq)) {
      if (event.kind === 'cap') {
        caps = addCap(caps, event.cap);
      } else {
        const next = caps.filter(cap =>
          !(cap.lane === event.lane && cap.model === event.model && Date.parse(cap.capped_at) < event.at));
        if (next.length !== caps.length) clearsApplied++;
        caps = next;
      }
    }
    caps = activeCaps(caps, nowMs);

    const result: ModelCapSyncResult = {
      ...base,
      candidates: finishes.length,
      processed,
      deferred: Math.max(0, finishes.length - processed - skippedLane),
      capsFound,
      marksWritten: 0,
      clearsApplied,
      wrote: false,
    };
    if (JSON.stringify(caps) !== JSON.stringify(current)) {
      await writeModelCaps(runsDir, caps);
      result.wrote = true;
      result.marksWritten = caps.filter(cap =>
        !current.some(old => old.lane === cap.lane && old.model === cap.model && old.capped_at === cap.capped_at
          && old.reset_at === cap.reset_at)).length;
    }
    return result;
  } catch (err) {
    return { ...emptyResult('error', jobsPath), error: err instanceof Error ? err.message : String(err) };
  }
}
