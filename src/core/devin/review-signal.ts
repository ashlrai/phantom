/**
 * review-signals.jsonl — the merge autopilot's advisory Devin review
 * observations, journaled once per `fleetDevinReview` call.
 *
 * fleetDevinReview (src/core/devin/pr-review.ts) answers one question per
 * actable fleet PR: did a Devin PR review land on this exact head, and what
 * did the devin-ai-integration[bot] leave there? Its findings — the count
 * of bot comments/reviews pinned to headSha plus a bounded sample — were
 * previously consumed once, inlined into a FIXUP task's detail text, and
 * then discarded: no journal, no per-producer outcome evidence, nothing
 * for the self-improvement loop to fold. This module appends one bounded
 * row per observation so the recurring review load — by repository AND by
 * the merge-state record's producer (engine/model/family/seatId), the
 * agent attribution the community-scale loop needs — accumulates as real
 * data instead of evaporating after each sweep.
 *
 * Row contract (v:1):
 *
 *   {v:1, at, repo, number, headSha, key, state, reason?,
 *    findingsCount, findingsSampled, engine, model, family, seatId}
 *
 *   - state is the DevinReviewSignal vocabulary minus 'planned': only a
 *     real gate call is an observation, so 'triggered' and 'refused' are
 *     journaled and 'planned' (the dry-run prediction) never is.
 *   - findingsCount is the recorded devin-bot item count on headSha, or
 *     null when the fetch failed — unknown stays null, never 0.
 *     findingsSampled is how many item bodies the bounded sample carried
 *     (≤20 by readDevinReviewFindings). Item bodies and paths are NEVER
 *     journaled: they are untrusted PR text and the count is the evidence.
 *   - reason is the DevinPrReviewReason on 'refused' rows only.
 *   - engine/model/family/seatId are the FleetMergeStateV1 producer
 *     attribution, each null when the record carried none — an absent
 *     producer is 'unknown', never guessed.
 *
 * Honesty rules:
 *  - Append-only evidence capture. The writer never throws into the
 *    sweep: every failure path returns false and the autopilot continues.
 *  - Soft bound: past REVIEW_SIGNAL_JOURNAL_MAX_BYTES appends are skipped
 *    rather than growing an unbound file, so the retained tail always
 *    fits any bounded read a future fold performs.
 *  - No lock: rows are small single appendFileSync writes and the writer
 *    never reads-then-writes, so no read-modify-write race exists.
 */
import { appendFileSync, closeSync, constants, fchmodSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { LandingProducer } from '../fleet/fleet-types.js';
import { devinPrReviewKey, type DevinReviewSignal } from './pr-review.js';
import { devinHome, REVIEW_SIGNAL_JOURNAL_MAX_BYTES } from './store.js';

/** The journal's on-disk name under devinHome(), beside pr-reviews.jsonl. */
export function reviewSignalJournalPath(): string {
  return join(devinHome(), 'review-signals.jsonl');
}

const REPO_LABEL = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEAD_SHA = /^[a-fA-F0-9]{40,64}$/;
/** The journaled subset of DevinReviewSignal.state — 'planned' is a dry-run prediction, not an observation. */
const JOURNALED_STATES = new Set(['triggered', 'refused']);
/** Producer/journal strings are bounded identifiers; anything longer or control-bearing is dropped to null. */
const FIELD_MAX = 120;

/** One journaled observation — the wire shape the fold validates against. */
export interface DevinReviewSignalRecord {
  v: 1;
  at: string;
  repo: string;
  number: number;
  headSha: string;
  key: string;
  state: 'triggered' | 'refused';
  reason?: string;
  findingsCount: number | null;
  findingsSampled: number;
  engine: string | null;
  model: string | null;
  family: string | null;
  seatId: string | null;
}

export interface DevinReviewSignalInput {
  repo: string;
  number: number;
  headSha: string;
  /** The fleetDevinReview result the autopilot just received. */
  signal: DevinReviewSignal;
  /** The merge-state record's producer attribution; null when the record carries none. */
  producer: LandingProducer | null;
}

export interface DevinReviewSignalOptions {
  /** Journal override (default: reviewSignalJournalPath()). */
  journalPath?: string;
  /** Timestamp source (default: now). */
  now?: Date;
}

/** Bounded clean text or null — journal fields never carry control characters. */
function bounded(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > max) return null;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return null;
  }
  return trimmed;
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Append one review-signal row. Returns true when a row landed; false on
 * any skip (unjournaled state, off-contract identity, oversize bound) or
 * failure — evidence capture must never break the merge sweep.
 */
export function recordDevinReviewSignal(
  input: DevinReviewSignalInput,
  opts: DevinReviewSignalOptions = {},
): boolean {
  try {
    const state = input.signal.state;
    if (!JOURNALED_STATES.has(state)) return false;
    const { repo, number, headSha } = input;
    if (typeof repo !== 'string' || !REPO_LABEL.test(repo)) return false;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return false;
    if (typeof headSha !== 'string' || !HEAD_SHA.test(headSha)) return false;

    const findings = input.signal.state === 'triggered' ? input.signal.findings : undefined;
    const findingsCount = findings != null && Number.isSafeInteger(findings.count) && findings.count >= 0
      ? findings.count
      : null;
    const findingsSampled = findings != null && Array.isArray(findings.items) ? findings.items.length : 0;
    const reason = input.signal.state === 'refused' ? bounded(input.signal.reason, FIELD_MAX) : null;
    const producer = input.producer;

    const row: DevinReviewSignalRecord = {
      v: 1,
      at: (opts.now ?? new Date()).toISOString(),
      repo,
      number,
      headSha,
      key: devinPrReviewKey(repo, number, headSha),
      state: state as DevinReviewSignalRecord['state'],
      ...(reason !== null ? { reason } : {}),
      findingsCount,
      findingsSampled,
      engine: bounded(producer?.engine, FIELD_MAX),
      model: bounded(producer?.model, FIELD_MAX),
      family: bounded(producer?.family, FIELD_MAX),
      seatId: bounded(producer?.seatId, FIELD_MAX),
    };

    const path = opts.journalPath ?? reviewSignalJournalPath();
    if (fileSize(path) > REVIEW_SIGNAL_JOURNAL_MAX_BYTES) return false;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600);
      appendFileSync(fd, JSON.stringify(row) + '\n');
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
