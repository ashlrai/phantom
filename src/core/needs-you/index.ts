/**
 * The "Needs you" list over the NEEDS-MASON.md ledger, split by classifyNeedsYou:
 *
 *   listNeedsYou()            → hard_limit items as one short list, plus auto items
 *   resolveAutoNeedsYou(opts) → each auto item takes its default forward action
 *                               (an approval's first option, else "go ahead") and
 *                               one audit record {item, action, at, reason} is
 *                               appended to <runs>/needs-you-auto.jsonl; an
 *                               attempt that fails to resolve appends the same
 *                               record marked result:'failed' with a bounded
 *                               error, so recurring auto-resolve failures stay
 *                               durable evidence instead of living only in the
 *                               returned report
 *   readNeedsYouAudit()       → those audit records, newest last
 *
 * Resolving goes through resolveNeedsMason with source 'leader', the same path
 * `ashlr fleet needs-triage --apply` uses, so the bus envelope never claims
 * Mason answered. A dry run reads only.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { approvalOfLine } from '../fleet/approvals.js';
import { askOfLine, shortIds } from '../fleet/asks.js';
import {
  readNeedsMasonLedger, resolveNeedsMason, type NeedsMasonOptions,
} from '../fleet/needs-mason-resolve.js';
import { scrubSecrets } from '../util/scrub.js';
import { classifyNeedsYou, needsYouWords, type NeedsYouClass, type NeedsYouLimit } from './classify.js';

export * from './classify.js';

export const NEEDS_YOU_SCHEMA = 'phantom.needs-you.v1';
export const NEEDS_YOU_RESOLVE_SCHEMA = 'phantom.needs-you.resolve.v1';
export const NEEDS_YOU_BATCH_SCHEMA = 'phantom.needs-you.batch.v1';
export const NEEDS_YOU_AUDIT_FILE = 'needs-you-auto.jsonl';
/** `--limit` caps the items shown in each class bucket on every surface; the
 *  list is a short distilled set, so the bound only guards a runaway ledger. */
export const NEEDS_YOU_LIMIT_MAX = 1000;
const TITLE_MAX = 80;
const AUDIT_READ_MAX = 256 * 1024;
/** `--contains` bound, the same 512 the shared bus read rule applies. */
const NEEDS_YOU_CONTAINS_MAX = 512;
/** Failed-attempt error text is journaled bounded, like every other audit field. */
const AUDIT_ERROR_MAX = 200;

export interface NeedsYouItem {
  /** Ledger id, `nm-` + 12 hex. */
  id: string;
  /** Shortest unique hex prefix, for a one-word reply. */
  ref: string;
  /** Plain words, at most 80 characters. */
  title: string;
  class: NeedsYouClass;
  limit: NeedsYouLimit | null;
  reason: string;
  /** One-tap answers. */
  answers: string[];
  /** What `resolve --auto` does for an auto item: an approval's first option, else "go ahead". */
  forward: string;
  /** The existing command that records an answer (its own checks still apply). */
  answer: string;
}

/** The read filter `phm needs-you` narrows the open set by; every field is
 * optional and they compose conjunctively, the same rule every other bus and
 * comms read's filters follow. `resolve --auto`, `batch` and the audit log
 * never take one — they must always see the whole open set. */
export interface NeedsYouListFilter {
  /** Keep only this class's items; absent keeps both buckets. */
  cls?: NeedsYouClass;
  /** Case-insensitive substring matched against the item's id, ref, title,
   *  reason, forward action and answer command (already normalized). */
  contains?: string;
  /** Keep the one item whose ledger id or short ref strictly equals this. */
  id?: string;
  /** Cap the items shown in each class bucket; absent shows every match. */
  limit?: number;
}

export interface NeedsYouList {
  schema: typeof NEEDS_YOU_SCHEMA;
  /** missing = no ledger yet; unavailable = unreadable, so the list is unknown. */
  ledger: 'available' | 'missing' | 'unavailable';
  /** Open items by class BEFORE any filter — the store's true totals, so a
   *  filtered read can never pass a narrowed slice off as the whole set. */
  counts: { hardLimit: number; auto: number };
  /** Only these wait on Mason (the filtered view when a filter applied). */
  hardLimit: NeedsYouItem[];
  /** These resolve themselves with `phm needs-you resolve --auto` (filtered view). */
  auto: NeedsYouItem[];
  /** Echo of the applied filter; absent on the unfiltered read. */
  filter?: NeedsYouListFilter;
  /** Filtered items across both buckets before `limit`. */
  matched?: number;
  /** Filtered items `limit` left out across both buckets. */
  omitted?: number;
}

export interface NeedsYouAuditRecord {
  item: { id: string; title: string };
  action: string;
  at: string;
  reason: string;
  /** 'failed' marks an auto-resolve attempt that did not resolve; absent on every resolved attempt — including all records written before failures were journaled. */
  result?: 'resolved' | 'failed';
  /** Why a 'failed' attempt did not resolve; bounded and secret-scrubbed. Absent on successes. */
  error?: string;
}

export interface NeedsYouResolveReport {
  schema: typeof NEEDS_YOU_RESOLVE_SCHEMA;
  dryRun: boolean;
  ledger: NeedsYouList['ledger'];
  resolved: NeedsYouAuditRecord[];
  failed: Array<{ id: string; error: string }>;
  /** Still waiting on Mason after this run. */
  hardLimit: number;
}

export interface NeedsYouBatch {
  schema: typeof NEEDS_YOU_BATCH_SCHEMA;
  ledger: NeedsYouList['ledger'];
  count: number;
  /** One message for one phone tap; empty when nothing needs Mason. */
  message: string;
  /** Numbered as in the message: reply "<n> <answer>" per item. */
  items: Array<{ n: number; id: string; ref: string; title: string; reason: string; answers: string[] }>;
}

export interface NeedsYouOptions extends Pick<NeedsMasonOptions, 'runsDir' | 'bus'> {
  now?: () => number;
  resolve?: typeof resolveNeedsMason;
}

const runsDirOf = (options: NeedsYouOptions): string =>
  options.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
const cap = (text: string): string => (text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text);

function itemOf(id: string, ref: string, text: string): NeedsYouItem {
  const verdict = classifyNeedsYou({ text });
  const approval = approvalOfLine(text);
  const ask = approval ? null : askOfLine(text);
  const answers = approval ? approval.options : ['yes', 'no'];
  const answer = approval ? `phm approvals answer ${approval.number} <${approval.options.join('|')}>`
    : ask ? `phm asks answer ${ref} yes|no`
      : `ashlr fleet needs-resolve ${id} --reply yes|no`;
  return {
    id, ref, title: cap(scrubSecrets(needsYouWords(text)) || 'Untitled item'),
    class: verdict.class, limit: verdict.limit, reason: verdict.reason, answers,
    forward: approval ? approval.options[0]! : 'go ahead', answer,
  };
}

/** The normalized form of a `--contains` value: lowercase, whitespace
 * collapsed, trimmed — the same normalization every bus read applies, so a
 * needs-you `--contains` can never disagree about what names a match. */
function needsYouContainsNeedle(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** `--contains` validation shared with the CLI: bounded non-blank free text.
 * Answers the normalized needle, or `null` when the value is unusable — the
 * same contract `busReadContains` gives every bus read. */
export function needsYouContains(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > NEEDS_YOU_CONTAINS_MAX) return null;
  return needsYouContainsNeedle(value);
}

/** Open items split by class, ledger order kept. Never throws. `filter`
 * narrows the reported `hardLimit`/`auto` views only — `counts` always reports
 * the unfiltered open totals, and `resolve --auto`/`batch` (which call this
 * without a filter) always see the whole open set. */
export function listNeedsYou(options: NeedsYouOptions = {}, filter?: NeedsYouListFilter): NeedsYouList {
  const ledger = readNeedsMasonLedger({ runsDir: runsDirOf(options) });
  const open = ledger.items.filter(item => !item.resolved);
  const refs = shortIds(open);
  const items = open.map(item => itemOf(item.id, refs.get(item.id) ?? item.id.slice(3), item.text));
  const hardLimit = items.filter(item => item.class === 'hard_limit');
  const auto = items.filter(item => item.class === 'auto');
  const counts = { hardLimit: hardLimit.length, auto: auto.length };
  if (filter === undefined) {
    return { schema: NEEDS_YOU_SCHEMA, ledger: ledger.status, counts, hardLimit, auto };
  }
  const needle = filter.contains === undefined ? undefined : needsYouContainsNeedle(filter.contains);
  const keep = (item: NeedsYouItem): boolean => {
    if (filter.cls !== undefined && item.class !== filter.cls) return false;
    if (filter.id !== undefined && item.id !== filter.id && item.ref !== filter.id) return false;
    if (needle !== undefined) {
      const haystack = `${item.id} ${item.ref} ${item.title} ${item.reason} ${item.forward} ${item.answer}`
        .toLowerCase().replace(/\s+/g, ' ');
      if (!haystack.includes(needle)) return false;
    }
    return true;
  };
  let shownHard = hardLimit.filter(keep);
  let shownAuto = auto.filter(keep);
  const matched = shownHard.length + shownAuto.length;
  if (filter.limit !== undefined) {
    shownHard = shownHard.slice(0, filter.limit);
    shownAuto = shownAuto.slice(0, filter.limit);
  }
  const shown = shownHard.length + shownAuto.length;
  return {
    schema: NEEDS_YOU_SCHEMA, ledger: ledger.status, counts,
    hardLimit: shownHard, auto: shownAuto,
    filter, matched, omitted: matched - shown,
  };
}

/** Every hard-limit item as one message with a one-word reply each. Read-only; auto items never appear. */
export function batchNeedsYou(options: NeedsYouOptions = {}): NeedsYouBatch {
  const list = listNeedsYou(options);
  const items = list.hardLimit.map((item, i) => ({
    n: i + 1, id: item.id, ref: item.ref, title: item.title, reason: item.reason, answers: item.answers,
  }));
  const message = items.length ? [
    `${items.length} ${items.length === 1 ? 'thing needs' : 'things need'} you:`,
    ...items.map(i => `${i.n}. ${i.title} (${i.reason}) — ${i.answers.join(' or ')}`),
    `Reply with one word each, like: ${items.map(i => `${i.n} ${i.answers[0]}`).join(', ')}`,
  ].join('\n') : '';
  return { schema: NEEDS_YOU_BATCH_SCHEMA, ledger: list.ledger, count: items.length, message, items };
}

/** Resolve every auto item with its forward action; a dry run reports the same records and writes nothing. */
export function resolveAutoNeedsYou(options: NeedsYouOptions & { dryRun?: boolean } = {}): NeedsYouResolveReport {
  const dryRun = options.dryRun === true;
  const runsDir = runsDirOf(options);
  const now = options.now ?? Date.now;
  const list = listNeedsYou({ ...options, runsDir });
  const resolved: NeedsYouAuditRecord[] = [], failed: NeedsYouResolveReport['failed'] = [];
  for (const item of list.auto) {
    const record: NeedsYouAuditRecord = {
      item: { id: item.id, title: item.title }, action: item.forward, at: new Date(now()).toISOString(), reason: item.reason,
    };
    if (dryRun) { resolved.push(record); continue; }
    let outcome: ReturnType<typeof resolveNeedsMason>;
    try {
      outcome = (options.resolve ?? resolveNeedsMason)(
        { itemId: item.id, reply: `auto: ${record.action} (${record.reason})` },
        { runsDir, bus: options.bus, now, source: 'leader' },
      );
    } catch { outcome = { ok: false, code: 'unavailable', error: 'The resolve step threw.' }; }
    if (!outcome.ok && outcome.code !== 'already-resolved') {
      // Journal the failed attempt too: a resolve that keeps failing is
      // durable evidence (the audit file is the only record of auto
      // attempts), where the report's failed list evaporates with it.
      const failure: NeedsYouAuditRecord = { ...record, result: 'failed', error: scrubSecrets(outcome.error).slice(0, AUDIT_ERROR_MAX) };
      try { appendFileSync(join(runsDir, NEEDS_YOU_AUDIT_FILE), `${JSON.stringify(failure)}\n`, { mode: 0o600 }); }
      catch { /* the report's failed list still carries it; a lost row is a lost signal, never a lost item */ }
      failed.push({ id: item.id, error: outcome.error });
      continue;
    }
    try { appendFileSync(join(runsDir, NEEDS_YOU_AUDIT_FILE), `${JSON.stringify(record)}\n`, { mode: 0o600 }); }
    catch { failed.push({ id: item.id, error: 'Resolved, but the audit record could not be written.' }); continue; }
    resolved.push(record);
  }
  return { schema: NEEDS_YOU_RESOLVE_SCHEMA, dryRun, ledger: list.ledger, resolved, failed, hardLimit: list.counts.hardLimit };
}

const isRecord = (value: unknown): value is NeedsYouAuditRecord => {
  const r = value as NeedsYouAuditRecord | null;
  return !!r && typeof r === 'object' && typeof r.action === 'string' && typeof r.at === 'string'
    && typeof r.reason === 'string' && !!r.item && typeof r.item.id === 'string' && typeof r.item.title === 'string'
    && (r.result === undefined || r.result === 'resolved' || r.result === 'failed')
    && (r.error === undefined || typeof r.error === 'string');
};

/** Audit records of auto-resolve attempts — resolved and failed — oldest first; malformed lines are skipped. */
export function readNeedsYouAudit(options: Pick<NeedsYouOptions, 'runsDir'> = {}): NeedsYouAuditRecord[] {
  let text: string;
  try { text = readFileSync(join(runsDirOf(options), NEEDS_YOU_AUDIT_FILE), 'utf8'); } catch { return []; }
  const records: NeedsYouAuditRecord[] = [];
  for (const line of text.slice(-AUDIT_READ_MAX).split('\n')) {
    try { const parsed: unknown = JSON.parse(line); if (isRecord(parsed)) records.push(parsed); } catch { /* skip */ }
  }
  return records;
}
