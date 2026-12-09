/**
 * pulse-sync-pass-journal.ts — adverse-only journal of the resident
 * daemon's pulse-sync pass results.
 *
 * runOwnedPulseSync (src/core/daemon/loop.ts) calls runPulseSync once per
 * owned tick while Pulse is configured, and the pass NEVER throws: every
 * failure mode — a dead endpoint, a refused outward-mutation fence, an
 * exception inside the round-trip, per-command apply failures — returns a
 * typed PulseSyncResult whose `detail` one-liner and `commands[]` outcomes
 * the caller then discarded. An enabled install whose Pulse channel is
 * broken every tick looked identical to a healthy one: no journal, no
 * status file, no backlog feed, no tick phase (the pass is post-tick, not
 * an off-tick job). `phm pulse-test` probes connectivity on demand, but
 * nothing folded recurring pass failures into work — the same
 * computed-and-dropped class discovery-pass-journal.ts closed for
 * autoDiscover.
 *
 * appendPulseSyncPass closes it the same way: when an enabled pass carries
 * an adverse signal it appends one bounded {v:1, at, signals[], detail}
 * row to <runsDir>/metrics/pulse-sync.jsonl — the runs-dir journal layout
 * every sibling feed reads (default $ASHLR_RUNS_DIR else ~/.ashlr-runs,
 * the discoveryRunsDir resolution). Healthy and deliberately-held passes
 * write NOTHING: a disabled install, a global-KILL hold and an aborted
 * pass are designed absences, not evidence — their pass-level outcome is
 * never journaled (a command apply that genuinely failed before the hold
 * still is: per-command outcomes are facts the pass reported, not the
 * hold's own verdict). pulseSyncPassSignals is the pure classifier the
 * feed's row contract mirrors.
 *
 * Signal vocabulary (classified here, once, against pulse-sync.ts's own
 * detail strings — the only place that parses them):
 *  - 'sync-error'      — the pass's catch-all fired ('unexpected error').
 *  - 'authority-block' — the outward-mutation fence refused the pass
 *                        ('blocked: outward mutation authority ...').
 *  - 'tick-export'     — the tick span did not land on an otherwise
 *                        unheld pass (tickEmitted false; 'tick skipped'
 *                        on the success path means the OTLP export
 *                        failed or was refused).
 *  - 'command:<kind>'  — one per distinct command kind whose apply
 *                        outcome was 'failed' (assign_goal,
 *                        approve_proposal, reject_proposal, enroll_repo).
 * A pass can carry several signals (a skipped tick export plus failed
 * commands); precedence only separates the three pass-level causes.
 * 'skipped' command outcomes (claimed elsewhere, invalid) and 'done'
 * ones are context, never signals. Poll-level failures never reach the
 * result — pollAndApplyCommands returns [] for a failed poll exactly like
 * an empty queue — so a dead command endpoint is only visible through the
 * tick-export signal it shares the exporter with.
 *
 * Honesty rules: the row records only what the pass reported — signals
 * are derived from the result's own fields, detail is scrubbed and
 * capped, and nothing is inferred. The append is synchronous, bounded and
 * throws on fs failure; the daemon caller treats it as best-effort so a
 * journal problem never stalls the sync.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { PulseSyncResult } from './pulse-sync.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/pulse-sync.jsonl. */
export const PULSE_SYNC_PASS_JOURNAL_RELATIVE = join('metrics', 'pulse-sync.jsonl');
/** Pass-level signal kinds; 'command:<kind>' rows key per command kind. */
export const PULSE_SYNC_PASS_MAX_SIGNALS = 16;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 80;
/** Detail bound after scrubbing — the writer's own one-liner, never a payload. */
export const PULSE_SYNC_PASS_MAX_DETAIL_CHARS = 300;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function pulseSyncRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: pulseSyncRunsDir()). */
export function pulseSyncPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? pulseSyncRunsDir(), PULSE_SYNC_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one pass result into its adverse signal keys. Pure: the same
 * result always yields the same signals, and a pass with no adverse
 * signal yields []. Deliberate holds — disabled, aborted, global-KILL —
 * suppress the pass-level signal (a hold is a designed absence the pass
 * contract already names, never evidence of breakage) but not per-command
 * failures the pass genuinely recorded before the hold landed.
 */
export function pulseSyncPassSignals(result: PulseSyncResult): string[] {
  if (!result.enabled) return [];
  const signals: string[] = [];
  const detail = typeof result.detail === 'string' ? result.detail : '';
  const held = /blocked by global KILL|aborted/i.test(detail);
  if (/unexpected error/.test(detail)) {
    signals.push('sync-error');
  } else if (/blocked: outward mutation authority/.test(detail)) {
    signals.push('authority-block');
  } else if (result.tickEmitted === false && !held) {
    signals.push('tick-export');
  }
  const failedKinds = [...new Set(
    (Array.isArray(result.commands) ? result.commands : [])
      .filter((c) => c !== null && typeof c === 'object' && c.outcome === 'failed')
      .map((c) => (typeof c.kind === 'string' ? c.kind : 'unknown')),
  )].sort();
  for (const kind of failedKinds) {
    signals.push(`command:${kind}`.slice(0, MAX_SIGNAL_CHARS));
  }
  return signals.slice(0, PULSE_SYNC_PASS_MAX_SIGNALS);
}

/**
 * Append one adverse pass row when the result carries signals; a clean or
 * held pass writes nothing. `now`/`runsDir`/`journalPath` are test seams.
 * Throws on fs failure — callers wrap best-effort.
 */
export function appendPulseSyncPass(
  result: PulseSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = pulseSyncPassSignals(result);
  if (signals.length === 0) return;
  const path = opts.journalPath ?? pulseSyncPassJournalPath(opts.runsDir);
  const row = {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    signals,
    detail: scrubSecrets(typeof result.detail === 'string' ? result.detail : '')
      .slice(0, PULSE_SYNC_PASS_MAX_DETAIL_CHARS),
  };
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}
