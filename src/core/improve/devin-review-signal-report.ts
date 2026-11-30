/**
 * devin-review-signal-report.ts — the aggregate view over
 * <devin home>/review-signals.jsonl.
 *
 * recordDevinReviewSignal (src/core/devin/review-signal.ts) appends one
 * {v:1, at, repo, number, headSha, key, state, reason?, findingsCount,
 * findingsSampled, engine, model, family, seatId} row per applied
 * merge-autopilot review observation — the devin-ai-integration[bot]
 * findings count pinned to the verified head plus the merge-state
 * record's producer attribution. Until now the journal's only reader
 * was devinReviewSignalBacklogItems
 * (src/core/improve/devin-review-signal-backlog.ts), which folds
 * recurring ADVERSE cells into `phm improve discover` work items. The
 * accumulated positive evidence — how much review load each producer
 * actually draws, which repositories the gate covers, how often the
 * findings fetch fails — had no inspectable surface: the data an
 * operator or agent needs before tuning review gates, prompts or
 * routing was captured but invisible.
 *
 * readDevinReviewSignalReport is that surface: one bounded, read-only
 * aggregation of the retained journal tail into a
 * devin.review-signal-report.v1 document `phm devin signals --json`
 * prints and other tooling can fold. It reuses the backlog feed's own
 * contract parser (parseDevinReviewSignalJournal), so a row counts
 * here under exactly the rules the anomaly fold applies.
 *
 * Honesty rules, same as every other evidence consumer:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail at the writer's own soft append bound
 *    (REVIEW_SIGNAL_JOURNAL_MAX_BYTES); nothing is written and no
 *    network is touched. `state` reports the raw read state — a
 *    missing, unreadable or non-regular file is 'missing',
 *    'unreadable' or 'not-file', never an empty report.
 *  - Unknown stays unknown. findingsCount null means the findings
 *    fetch failed — those rows count under findingsUnknown, never as
 *    zero findings. A null producer field renders null (the CLI shows
 *    'unknown'), never guessed.
 *  - Truncation is stated, never hidden: the tail bound IS the
 *    writer's bound, so `truncated: true` means the file passed
 *    REVIEW_SIGNAL_JOURNAL_MAX_BYTES and recordDevinReviewSignal now
 *    skips every append — every count below is a lower bound over the
 *    retained tail, and the report says so.
 *  - Malformed lines and off-contract rows are counted in
 *    invalidRows, never guessed into the aggregates.
 *  - 'disabled' refusals are a designed hold — they aggregate under
 *    refusals like every other reason (the vocabulary is data, not a
 *    verdict) but no cell logic runs here; this report describes, the
 *    backlog feed decides.
 *  - Bounded output: producers and repositories are capped at
 *    DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS entries each, sorted by
 *    recorded evidence; producerTotal/repoTotal keep the true
 *    distinct counts so a capped list never reads as complete.
 */
import { join } from 'node:path';

import { devinHome, REVIEW_SIGNAL_JOURNAL_MAX_BYTES } from '../devin/store.js';
import { readLedgerTail } from '../router/outcomes.js';
import {
  parseDevinReviewSignalJournal,
  type DevinReviewSignalRow,
} from './devin-review-signal-backlog.js';

export const DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA = 'devin.review-signal-report.v1' as const;

/** Entries kept per breakdown list; totals still report the true distinct counts. */
export const DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS = 50;
/** Refusal-reason tallies kept; the reason vocabulary is closed and small. */
export const DEVIN_REVIEW_SIGNAL_REPORT_MAX_REASONS = 16;

/** The journal read state, mirroring readLedgerTail's own vocabulary. */
export type DevinReviewSignalReportState = 'read' | 'missing' | 'unreadable' | 'not-file';

export interface DevinReviewSignalReportJournal {
  /** 'read' when the bounded tail parsed; otherwise the readLedgerTail failure state. */
  state: DevinReviewSignalReportState;
  /** True when the file exceeded the tail bound — counts cover only the retained window. */
  truncated: boolean;
  /** Non-blank lines that were not on-contract records. */
  invalidRows: number;
}

export interface DevinReviewSignalReportTotals {
  /** Validated on-contract rows in the retained tail. */
  observations: number;
  /** Rows whose review gate fired ('triggered'). */
  triggered: number;
  /** Rows whose review gate declined ('refused'). */
  refused: number;
  /** 'triggered' rows whose findings fetch recorded a count (zero included). */
  findingsKnown: number;
  /** 'triggered' rows whose findings fetch failed (findingsCount null). */
  findingsUnknown: number;
  /** 'triggered' rows with findingsCount 0 — clean reviews. */
  clean: number;
  /** 'triggered' rows with findingsCount >= 1 — findings-bearing observations. */
  findingsRows: number;
  /** Sum of recorded findingsCount over findings-known rows — total devin-bot items observed. */
  findingsTotal: number;
  /** Distinct repositories named by the rows. */
  repos: number;
  /** Distinct producer tuples (engine/model/family/seatId) over 'triggered' rows. */
  producers: number;
  /** Earliest and latest row `at` in the retained tail; null when no rows parsed. */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface DevinReviewSignalReportReason {
  /** The recorded DevinPrReviewReason label; null when the row carried none. */
  reason: string | null;
  rows: number;
}

export interface DevinReviewSignalReportProducer {
  engine: string | null;
  model: string | null;
  family: string | null;
  seatId: string | null;
  /** 'triggered' observations attributed to this producer. */
  observations: number;
  /** findingsCount 0 rows — clean reviews. */
  clean: number;
  /** findingsCount null rows — findings fetch failed. */
  findingsUnknown: number;
  /** findingsCount >= 1 rows. */
  findingsRows: number;
  /** Sum of recorded findingsCount over findings-known rows. */
  findingsTotal: number;
  /** Distinct pull request numbers observed. */
  prs: number;
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface DevinReviewSignalReportRepo {
  /** The reviewed pull request's repository, owner/name as recorded. */
  repo: string;
  observations: number;
  triggered: number;
  refused: number;
  /** 'triggered' rows with findingsCount >= 1. */
  findingsRows: number;
  /** Sum of recorded findingsCount over findings-known 'triggered' rows. */
  findingsTotal: number;
  /** Distinct pull request numbers observed. */
  prs: number;
}

export interface DevinReviewSignalReport {
  schema: typeof DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA;
  journal: DevinReviewSignalReportJournal;
  totals: DevinReviewSignalReportTotals | null;
  /** 'refused' rows by recorded reason, most frequent first. Empty when unreadable. */
  refusals: DevinReviewSignalReportReason[];
  /** 'triggered'-row producer breakdown, findings evidence first. Empty when unreadable. */
  producers: DevinReviewSignalReportProducer[];
  /** True distinct producer tuples — may exceed producers.length when capped. */
  producerTotal: number;
  /** Repository breakdown, most observations first. Empty when unreadable. */
  repos: DevinReviewSignalReportRepo[];
  /** True distinct repositories — may exceed repos.length when capped. */
  repoTotal: number;
}

export interface DevinReviewSignalReportOptions {
  /** Journal override (default: join(devinHome(), 'review-signals.jsonl') — the writer's own path). */
  journalPath?: string;
  /** Tail bound override (default REVIEW_SIGNAL_JOURNAL_MAX_BYTES — the writer's own append bound). */
  maxBytes?: number;
}

const isoOrNull = (ms: number): string | null => Number.isFinite(ms) ? new Date(ms).toISOString() : null;

interface ProducerAcc {
  engine: string | null;
  model: string | null;
  family: string | null;
  seatId: string | null;
  observations: number;
  clean: number;
  findingsUnknown: number;
  findingsRows: number;
  findingsTotal: number;
  prs: Set<number>;
  firstMs: number;
  lastMs: number;
}

interface RepoAcc {
  repo: string;
  observations: number;
  triggered: number;
  refused: number;
  findingsRows: number;
  findingsTotal: number;
  prs: Set<number>;
}

const newProducerAcc = (row: DevinReviewSignalRow): ProducerAcc => ({
  engine: row.engine, model: row.model, family: row.family, seatId: row.seatId,
  observations: 0, clean: 0, findingsUnknown: 0, findingsRows: 0, findingsTotal: 0,
  prs: new Set(), firstMs: row.atMs, lastMs: row.atMs,
});

const touch = (acc: { firstMs: number; lastMs: number }, atMs: number): void => {
  acc.firstMs = Math.min(acc.firstMs, atMs);
  acc.lastMs = Math.max(acc.lastMs, atMs);
};

/** Unit separator for the producer tuple key — the same unambiguous join the backlog fold uses. */
const PRODUCER_SEP = '\u001f';

const producerKeyOf = (row: DevinReviewSignalRow): string =>
  [row.engine, row.model, row.family, row.seatId].map((v) => v ?? '').join(PRODUCER_SEP);

const reasonKeyOf = (reason: string | null): string => reason ?? '\u0000';

/**
 * Read the review-signal journal's retained tail and aggregate it. Total:
 * any read or fold failure yields a report with `journal.state` set and
 * null/empty aggregates rather than throwing.
 */
export async function readDevinReviewSignalReport(
  opts: DevinReviewSignalReportOptions = {},
): Promise<DevinReviewSignalReport> {
  const journalPath = opts.journalPath ?? join(devinHome(), 'review-signals.jsonl');
  const maxBytes = opts.maxBytes ?? REVIEW_SIGNAL_JOURNAL_MAX_BYTES;
  const read = await readLedgerTail(journalPath, maxBytes);
  if (read.state !== 'read') {
    return {
      schema: DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA,
      journal: { state: read.state, truncated: false, invalidRows: 0 },
      totals: null,
      refusals: [],
      producers: [],
      producerTotal: 0,
      repos: [],
      repoTotal: 0,
    };
  }

  const parsed = parseDevinReviewSignalJournal(read.text);

  let triggered = 0;
  let refused = 0;
  let findingsKnown = 0;
  let findingsUnknown = 0;
  let clean = 0;
  let findingsRows = 0;
  let findingsTotal = 0;
  let firstMs = Number.POSITIVE_INFINITY;
  let lastMs = Number.NEGATIVE_INFINITY;

  const reasons = new Map<string, { reason: string | null; rows: number }>();
  const producers = new Map<string, ProducerAcc>();
  const repos = new Map<string, RepoAcc>();

  for (const row of parsed.rows) {
    firstMs = Math.min(firstMs, row.atMs);
    lastMs = Math.max(lastMs, row.atMs);

    let repo = repos.get(row.repo);
    if (repo === undefined) {
      repo = { repo: row.repo, observations: 0, triggered: 0, refused: 0, findingsRows: 0, findingsTotal: 0, prs: new Set() };
      repos.set(row.repo, repo);
    }
    repo.observations += 1;
    repo.prs.add(row.number);

    if (row.state === 'refused') {
      refused += 1;
      repo.refused += 1;
      const key = reasonKeyOf(row.reason);
      const found = reasons.get(key);
      if (found === undefined) reasons.set(key, { reason: row.reason, rows: 1 });
      else found.rows += 1;
      continue;
    }

    triggered += 1;
    repo.triggered += 1;

    const pKey = producerKeyOf(row);
    let producer = producers.get(pKey);
    if (producer === undefined) {
      producer = newProducerAcc(row);
      producers.set(pKey, producer);
    }
    producer.observations += 1;
    producer.prs.add(row.number);
    touch(producer, row.atMs);

    if (row.findingsCount === null) {
      findingsUnknown += 1;
      producer.findingsUnknown += 1;
      continue;
    }
    findingsKnown += 1;
    findingsTotal += row.findingsCount;
    producer.findingsTotal += row.findingsCount;
    repo.findingsTotal += row.findingsCount;
    if (row.findingsCount === 0) {
      clean += 1;
      producer.clean += 1;
      continue;
    }
    findingsRows += 1;
    producer.findingsRows += 1;
    repo.findingsRows += 1;
  }

  const observations = parsed.rows.length;
  const totals: DevinReviewSignalReportTotals = {
    observations,
    triggered,
    refused,
    findingsKnown,
    findingsUnknown,
    clean,
    findingsRows,
    findingsTotal,
    repos: repos.size,
    producers: producers.size,
    firstSeen: observations === 0 ? null : isoOrNull(firstMs),
    lastSeen: observations === 0 ? null : isoOrNull(lastMs),
  };

  const refusals = [...reasons.values()]
    .sort((a, b) => b.rows - a.rows || (a.reason ?? '').localeCompare(b.reason ?? ''))
    .slice(0, DEVIN_REVIEW_SIGNAL_REPORT_MAX_REASONS);

  const producerList = [...producers.values()]
    .sort((a, b) =>
      b.findingsRows - a.findingsRows
      || b.findingsTotal - a.findingsTotal
      || b.observations - a.observations
      || (a.engine ?? '').localeCompare(b.engine ?? '')
      || (a.model ?? '').localeCompare(b.model ?? '')
      || (a.family ?? '').localeCompare(b.family ?? '')
      || (a.seatId ?? '').localeCompare(b.seatId ?? ''))
    .slice(0, DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS)
    .map((p) => ({
      engine: p.engine,
      model: p.model,
      family: p.family,
      seatId: p.seatId,
      observations: p.observations,
      clean: p.clean,
      findingsUnknown: p.findingsUnknown,
      findingsRows: p.findingsRows,
      findingsTotal: p.findingsTotal,
      prs: p.prs.size,
      firstSeen: isoOrNull(p.firstMs),
      lastSeen: isoOrNull(p.lastMs),
    }));

  const repoList = [...repos.values()]
    .sort((a, b) => b.observations - a.observations || a.repo.localeCompare(b.repo))
    .slice(0, DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS)
    .map((r) => ({
      repo: r.repo,
      observations: r.observations,
      triggered: r.triggered,
      refused: r.refused,
      findingsRows: r.findingsRows,
      findingsTotal: r.findingsTotal,
      prs: r.prs.size,
    }));

  return {
    schema: DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA,
    journal: { state: 'read', truncated: read.truncated, invalidRows: parsed.invalidRows },
    totals,
    refusals,
    producers: producerList,
    producerTotal: producers.size,
    repos: repoList,
    repoTotal: repos.size,
  };
}
