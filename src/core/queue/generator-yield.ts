import { join } from 'node:path';
import { canonicalJson } from '../authority/canonical-json.js';
import { prKeyOf } from '../fleet/eval-report.js';
import { isNodePoolLedgerRow, ledgerEventTs, ledgerJobId } from '../fleet/jobs-ledger-dialect.js';
import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import { readLedgerTail, tailTruncated } from '../router/outcomes.js';
import {
  isNonNegativeFinite, isPlainRecord,
  LEDGER_EVENT_KEYS, LEDGER_PHASE_KEYS,
  nonEmptyString, pickTrimmedString,
} from './schema.js';

export interface GenerationDecision {
  job: string; src: string; event: 'drafted' | 'rejected';
  reason?: 'duplicate' | 'already_completed' | 'already_queued_or_completed' | 'stopped_family' | 'missing_capability' | 'hourly_cap';
}
export interface GeneratorYieldRow {
  generator: string; jobs: number; prs: number; merged: number;
  drafted: number; rejected: number; launched: number; rejections: Record<string, number>;
  emptyRate: number | null; medianDiffLines: number | null; tokensPerMergedPr: number | null;
}
/** Newest-bytes bounds for the two yield journals, read through
 * readLedgerTail like every other fleet ledger fold: jobs.jsonl gets the
 * same 32 MiB tail bound phm lanes yield/route/fit and fleet unfed apply,
 * generation.jsonl the 4 MiB bound the generator-yield backlog feed uses.
 * Older rows are not read; the report flags the cut as jobsTruncated /
 * generationTruncated instead of passing partial window counts off as the
 * whole history. */
export const GENERATOR_YIELD_JOBS_TAIL_BYTES = 32 * 1024 * 1024;
export const GENERATOR_YIELD_GENERATION_TAIL_BYTES = 4 * 1024 * 1024;

export interface GeneratorYieldReport {
  schema: 'queue.generator-yield.v1'; sinceHours: number; known: boolean; jobsKnown: boolean; generationKnown: boolean; malformedLines: number; generators: GeneratorYieldRow[];
  /** True when metrics/jobs.jsonl exceeded its tail bound and only the
   * newest bytes were folded — window counts are then a lower bound.
   * Absent on reports folded from caller-supplied text (generatorYield),
   * where no file read happened to truncate. */
  jobsTruncated?: boolean;
  /** Same disclosure for metrics/generation.jsonl. */
  generationTruncated?: boolean;
}
type Job = { generator: string | null; explicit: boolean; empty: boolean | null; pr: boolean; merged: boolean; diff: number | null; tokens: number | null;
  launched: boolean };
function observedSource(value: unknown): string | null {
  const source = nonEmptyString(value);
  return source?.toLowerCase() === 'unknown' ? null : source;
}
const count = (v: unknown): number | null => isNonNegativeFinite(v) ? v : null;
const PR_KEYS = ['pr', 'pr_url', 'prUrl', 'url', 'html_url'] as const;
function terminalVerdict(row: Record<string, unknown>, event: string | undefined): 'MERGED' | 'CLOSED' | null {
  for (const key of LEDGER_PHASE_KEYS) {
    const phase = nonEmptyString(row[key])?.toUpperCase();
    if (phase === 'MERGED' || phase === 'CLOSED') return phase;
  }
  if (event === 'merged') return 'MERGED';
  if (event === 'closed') return 'CLOSED';
  return null;
}
function generator(id: string): string {
  if (/^FIXUP-/i.test(id)) return 'fixup';
  if (/^RQ-DRAIN-/i.test(id)) return 'drain';
  if (/A\d+Q8$/i.test(id)) return 'filler';
  if (/N9[^\s]*Q8$/i.test(id)) return 'leader';
  return 'unknown';
}
/** Events in the window are grouped by job ID; repeated events never count twice. */
export function generatorYield(raw: string, hours = 24, now = Date.now(), decisions = ''): GeneratorYieldReport {
  const jobs = new Map<string, Job>(); let malformedLines = 0;
  const drafts = new Map<string, Set<string>>();
  const generation = new Map<string, Map<string, { drafted: boolean; reasons: Set<string> }>>();
  const launchedBatches = new Map<string, number>();
  const memberBatches = new Map<string, Map<string, number>>();
  const rows: { id: string; at: number; event: string | undefined; terminal: ReturnType<typeof terminalVerdict>; row: Record<string, unknown>; line: string }[] = [];
  const since = now - hours * 3600000;
  for (const [text, isGenerationJournal] of [[raw, false], [decisions, true]] as const) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { malformedLines++; continue; }
      if (!isPlainRecord(value)) { malformedLines++; continue; }
      const r = value;
      if (isNodePoolLedgerRow(r)) continue;
      const event = pickTrimmedString(r, LEDGER_EVENT_KEYS)?.toLowerCase();
      const isDecision = event === 'drafted' || event === 'rejected';
      if (isGenerationJournal !== isDecision) continue;
      if (!isDecision && r.launched === false) continue;
      const id = ledgerJobId(r);
      const terminal = isDecision ? null : terminalVerdict(r, event);
      // Reconciled outcomes can retain the original publish timestamp.
      const at = ledgerEventTs(r, terminal);
      if (!id || at === null) { malformedLines++; continue; }
      if (at < since || at > now) continue;
      rows.push({ id, at, event, terminal, row: r, line });
    }
  }
  // Late receipts can be appended out of order. Stable sorting preserves
  // ledger order when receipts share a timestamp.
  let receiptTime: number | undefined;
  const seenReceipts = new Set<string>();
  for (const { id, at, event, terminal, row: r, line } of rows.sort((a, b) => a.at - b.at)) {
    const launch = event === 'launch' || event === 'launched';
    if (id.startsWith('RQ-BATCH-')) {
      if (launch) launchedBatches.set(id, at);
      continue;
    }
    if (event === 'drafted' || event === 'rejected') {
      const observed = observedSource(r.src);
      const source = observed ?? 'unknown', group = generation.get(source) ?? new Map<string, { drafted: boolean; reasons: Set<string> }>();
      const decision = group.get(id) ?? { drafted: false, reasons: new Set<string>() };
      if (event === 'drafted') {
        decision.drafted = true;
        if (observed !== null) {
          const sources = drafts.get(id) ?? new Set<string>();
          sources.add(observed);
          drafts.set(id, sources);
        }
      }
      else decision.reasons.add(nonEmptyString(r.reason) ?? 'unknown');
      group.set(id, decision); generation.set(source, group); continue;
    }
    if (at !== receiptTime) {
      seenReceipts.clear();
      receiptTime = at;
    }
    let receipt = line.trim();
    try {
      receipt = canonicalJson(r);
    } catch {
      // Fall back to the original text for rows that cannot be canonicalized.
    }
    if (seenReceipts.has(receipt)) continue;
    seenReceipts.add(receipt);
    const job = jobs.get(id) ?? { generator: null, explicit: false, empty: null, pr: false, merged: false, diff: null, tokens: null, launched: false };
    const src = observedSource(r.src);
    if (src) { job.generator = src; job.explicit = true; }
    else if (!job.explicit) job.generator = generator(id);
    const phase = pickTrimmedString(r, LEDGER_PHASE_KEYS);
    if (launch) job.launched = true;
    if (event === 'batch_claim') {
      const batch = pickTrimmedString(r, ['batch', 'batch_id', 'batchId']);
      if (batch?.startsWith('RQ-BATCH-')) {
        const batches = memberBatches.get(id) ?? new Map<string, number>();
        if (!batches.has(batch)) batches.set(batch, at);
        memberBatches.set(id, batches);
      }
    }
    const reserved = event === 'claim' && r.launch_dedupe === true;
    const empty = phase?.toLowerCase() === 'empty' ? true : typeof r.empty === 'boolean' ? r.empty : null;
    if (reserved) job.empty = null;
    else if (launch || event === 'batch_claim' || empty !== null) job.empty = empty;
    if (!job.pr && PR_KEYS.some(key => {
      const pr = prKeyOf(r[key]);
      return pr !== null && Number.isSafeInteger(pr.number) && pr.number > 0;
    })) job.pr = true;
    if (terminal === 'MERGED') { job.merged = true; job.pr = true; }
    job.diff = count(r.diff_lines) ?? job.diff;
    job.tokens = count(r.tokens_total ?? r.tokens) ?? job.tokens;
    jobs.set(id, job);
  }
  const groups = new Map<string, Job[]>();
  for (const [id, job] of jobs) {
    for (const [batch, claimedAt] of memberBatches.get(id) ?? []) {
      const launchedAt = launchedBatches.get(batch);
      if (launchedAt !== undefined && launchedAt >= claimedAt) {
        job.launched = true;
        break;
      }
    }
    const sources = drafts.get(id);
    let name = job.generator ?? 'unknown';
    if (!job.explicit && sources) {
      name = sources.size === 1 ? [...sources][0]! : 'unknown';
    }
    const group = groups.get(name) ?? [];
    group.push(job);
    groups.set(name, group);
  }
  const generators = [...new Set([...groups.keys(), ...generation.keys()])].map(name => {
    const rows = groups.get(name) ?? [], decisions = [...(generation.get(name)?.values() ?? [])];
    const diffs = rows.map(r => r.diff).filter((n): n is number => n !== null).sort((a, b) => a - b);
    const measured = rows.filter(r => r.empty !== null);
    const merged = rows.filter(r => r.merged);
    const tokensKnown = rows.every(r => r.tokens !== null);
    const mid = Math.floor(diffs.length / 2);
    return { generator: name, jobs: rows.length, prs: rows.filter(r => r.pr).length, merged: merged.length,
      drafted: decisions.filter(r => r.drafted).length, rejected: decisions.filter(r => r.reasons.size).length, launched: rows.filter(r => r.launched).length,
      rejections: Object.fromEntries([...new Set(decisions.flatMap(r => [...r.reasons]))].sort().map(reason => [reason, decisions.filter(r => r.reasons.has(reason)).length])),
      emptyRate: measured.length ? measured.filter(r => r.empty).length / measured.length : null,
      medianDiffLines: diffs.length ? (diffs.length % 2 ? diffs[mid]! : (diffs[mid - 1]! + diffs[mid]!) / 2) : null,
      tokensPerMergedPr: merged.length && tokensKnown ? rows.reduce((sum, r) => sum + r.tokens!, 0) / merged.length : null };
  }).sort((a, b) => a.generator.localeCompare(b.generator));
  return { schema: 'queue.generator-yield.v1', sinceHours: hours, known: true, jobsKnown: true, generationKnown: true, malformedLines, generators };
}
export interface GeneratorYieldReadBounds {
  /** Newest-bytes bound for metrics/jobs.jsonl; defaults to GENERATOR_YIELD_JOBS_TAIL_BYTES. */
  jobs?: number;
  /** Newest-bytes bound for metrics/generation.jsonl; defaults to GENERATOR_YIELD_GENERATION_TAIL_BYTES. */
  generation?: number;
}

/** Bounded tail reads of both journals. A missing, unreadable or non-regular
 * file leaves that journal unknown — never a claimed zero — and a retained
 * tail that does not reach the window start is disclosed as truncated. */
export async function readGeneratorYield(runsDir = defaultRunsDir(), hours = 24, now = Date.now(), bounds: GeneratorYieldReadBounds = {}): Promise<GeneratorYieldReport> {
  const [jobs, decisions] = await Promise.all([
    readLedgerTail(join(runsDir, 'metrics', 'jobs.jsonl'), bounds.jobs ?? GENERATOR_YIELD_JOBS_TAIL_BYTES),
    readLedgerTail(join(runsDir, 'metrics', 'generation.jsonl'), bounds.generation ?? GENERATOR_YIELD_GENERATION_TAIL_BYTES),
  ]);
  const jobsKnown = jobs.state === 'read';
  const generationKnown = decisions.state === 'read';
  return {
    ...generatorYield(jobsKnown ? jobs.text : '', hours, now, generationKnown ? decisions.text : ''),
    known: jobsKnown || generationKnown,
    jobsKnown,
    generationKnown,
    jobsTruncated: tailTruncated(jobs),
    generationTruncated: tailTruncated(decisions),
  };
}
