/**
 * Saved `phm eval attention` reports → self-improvement backlog items.
 *
 * `phm eval attention --save` (src/cli/eval-attention.ts →
 * buildAttentionEvalReport in src/core/eval/attention.ts) persists one
 * AttentionEvalReport per save through saveAttentionReport
 * (src/core/eval/attention-store.ts) to
 * <eval root>/eval/attention/reports/<id>.json — and the command refuses
 * to save unless the agent-action source read healthy and complete, so
 * every persisted report is an authoritative roll-up, never a partial
 * one. The report is metadata-only by construction
 * (dataQuality.privacyMode 'metadata-only', persistedTextFields 0): it
 * carries the writer's own aggregate verdicts over the agent-action
 * ledger — repoAttention.verdict ('quiet' | 'balanced' |
 * 'concentrated', the writer's call at topRepoShare >= 0.75) and
 * dataQuality.warnings (its own coverage codes: 'no-events',
 * 'no-context-summary-events', 'no-production-attempts') — plus the
 * context-pressure, retrieval, yield, routing-cost, evidence and
 * trajectory summaries a reader quotes but never re-derives.
 *
 * Until now the store was write-only: loadAttentionReports
 * (attention-store.ts) is the typed, schema-validated reader and it had
 * no non-test caller anywhere in src/. The agent-context backlog feed
 * folds the same agent-action ledger per-day for context-pressure and
 * retrieval recurrence — but it reads live partitions, so it can never
 * say what a deliberately saved evaluation concluded, and it has no
 * access to the report-level verdicts (repo concentration, the
 * writer's own coverage warnings) at all. A fleet operator or agent
 * who runs --save is persisting exactly the kind of self-observation
 * evidence this loop exists to consume; the reports simply had no
 * reader. This feed carries the newest saved verdicts into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue them like every sibling journal source.
 *
 * The store is a directory of independent JSON documents, not a
 * journal, so the fold is anchored on report order, never invented
 * timestamps:
 *
 *  - generatedAt is the only dated field. Reports stamped past the
 *    clock plus the sibling feeds' future-skew tolerance are corrupt
 *    or replayed and never become the anchor; the shared reader sorts
 *    ascending and the fold re-sorts on the parsed instant.
 *  - Only the newest ATTENTION_REPORT_WINDOW reports are retained for
 *    recurrence math — enough to distinguish a streak from a
 *    one-off — while totals still quote the whole store honestly.
 *  - Two evidence axes, both read off the newest retained report so a
 *    recovered store simply stops re-firing (dedup is downstream):
 *      · concentrated attention: the newest report's own
 *        repoAttention.verdict is 'concentrated', with the trailing
 *        streak of agreeing saved reports quoted as context;
 *      · recurring coverage warnings: the newest report's
 *        dataQuality.warnings is non-empty AND at least one warning
 *        code also appears on an earlier retained report — the same
 *        gap recorded twice, not a single quiet-window artifact.
 *  - Every other report field is quoted as recorded context only —
 *    the fold never invents thresholds over the numeric summaries
 *    (truncationRate, hit rates, proposalRate), because the report
 *    itself issues no verdict on them.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. loadAttentionReports performs the store's own bounded
 *    directory read (malformed files skipped, never repaired); nothing
 *    is written and no report is regenerated.
 *  - Missing or unreadable evidence yields no items. A missing reports
 *    directory is the writer's normal state — --save is a manual,
 *    opt-in command — and contributes nothing rather than an error.
 *  - Only the fleet's own repository inherits the items: the evidence
 *    describes this install's attention profile, so items emit only
 *    when the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling fleet-evidence sources apply.
 *  - Dedup is downstream. The ids are stable strings, so a refresh
 *    re-derives the same ids and appendUserBacklogItems adds only what
 *    is new; shifted tallies do not spawn twin items and a store whose
 *    newest report recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: verdicts and
 *    warning codes pass through the scrub/flatten/cap rule, counts
 *    are quoted only as recorded, and the brief names the store, the
 *    save command, the eval modules and the agent-context sibling
 *    feed — with the usual no-change escape when the verdict was a
 *    bounded window artifact, the save was a one-off diagnostic, or
 *    the concentration is the designed steady state.
 */
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { loadAttentionReports } from '../eval/attention-store.js';
import type { AttentionEvalReport } from '../eval/attention.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit: at most one per evidence axis. */
export const ATTENTION_REPORT_MAX_ITEMS = 2;
const ATTENTION_REPORT_ITEM_HARD_MAX = 25;
/**
 * Newest saved reports the fold retains for streak and recurrence
 * math. Saves are manual and rare, so a dozen covers any plausible
 * streak; older reports still count toward the quoted totals.
 */
export const ATTENTION_REPORT_WINDOW = 12;
/** Future-skew allowance on report timestamps, the sibling feeds' one-minute tolerance for same-host clock drift. */
export const ATTENTION_REPORT_FUTURE_SKEW_MS = 60_000;
/** The fleet's own repository label: attention evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Report-recorded strings are bounded writer output; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Warning codes quoted per report — the writer emits a fixed vocabulary, but the cap bounds a foreign file. */
const MAX_WARNINGS = 8;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A non-negative safe integer, the shape every recorded count takes. */
function nonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** A bounded non-empty string, scrubbed, printable-only, flattened and capped — store text is untrusted. */
function fieldText(value: unknown, max = FIELD_MAX): string {
  if (typeof value !== 'string') return '';
  return scrubSecrets(value).replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

const VERDICTS = new Set(['quiet', 'balanced', 'concentrated']);

/** The dated, fold-relevant fields one saved report contributes — the rest of the contract is validated by the store reader, not carried. */
export interface AttentionReportSummary {
  atMs: number;
  /** The report's own id (attention-<base36 ms>), quoted in prompts as recorded. */
  reportId: string;
  /** The evaluated window label ('1d' | '7d' | '30d'), quoted as recorded. */
  window: string;
  eventCount: number | null;
  /** The writer's repoAttention.verdict; null when the field is absent or off-vocabulary (coverage, never guessed). */
  verdict: 'quiet' | 'balanced' | 'concentrated' | null;
  /** repoAttention.topRepoShare in [0,1]; null when absent or malformed. */
  topRepoShare: number | null;
  activeRepos: number | null;
  /** The writer's repoAttention.topRepos[0] label, scrubbed; '' when absent. */
  topRepoLabel: string;
  /** dataQuality.warnings codes, scrubbed/deduped/capped; [] when absent. */
  warnings: string[];
}

/** The fold's measured evidence; every count is over the retained store only. */
export interface AttentionReportEvidence {
  /** Schema-valid reports the store returned (all of them, not just retained). */
  reports: number;
  /** Reports inside the fold window after skew exclusion. */
  retained: number;
  /** Reports stamped past the clock-skew tolerance — corrupt or replayed, never the anchor. */
  skewedReports: number;
  /** ISO generatedAt of the newest on-contract, non-skewed report; null when none. */
  lastReportAt: string | null;
  lastReportMs: number | null;
  /** The newest retained report's summary; null when the store is empty or all skewed. */
  lastReport: AttentionReportSummary | null;
  /** Trailing 'concentrated' verdicts ending at the newest report (0 when the newest is not concentrated). */
  concentratedStreak: number;
  /** Retained reports carrying at least one dataQuality warning. */
  warningReports: number;
  /** The newest report's warning codes that also appear on an earlier retained report — same-code recurrence. */
  recurringWarnings: string[];
}

/**
 * Pure: extract the fold-relevant fields from one schema-valid report.
 * The store's type guard checks only schemaVersion/id/generatedAt, so
 * every deeper field is re-validated here: malformed values become
 * null/[] (coverage the prompts can state) rather than guessed numbers.
 * Returns null only when generatedAt cannot anchor a time.
 */
export function summarizeAttentionReport(report: AttentionEvalReport): AttentionReportSummary | null {
  const atMs = Date.parse(report.generatedAt);
  if (!Number.isFinite(atMs)) return null;
  const repoAttention = isRecord(report.repoAttention) ? report.repoAttention : undefined;
  const rawVerdict = repoAttention?.['verdict'];
  const verdict = typeof rawVerdict === 'string' && VERDICTS.has(rawVerdict)
    ? rawVerdict as AttentionReportSummary['verdict']
    : null;
  const rawShare = repoAttention?.['topRepoShare'];
  const topRepoShare = typeof rawShare === 'number' && Number.isFinite(rawShare) && rawShare >= 0 && rawShare <= 1
    ? Math.round(rawShare * 1000) / 1000
    : null;
  const rawRepos = repoAttention?.['activeRepos'];
  const activeRepos = nonNegativeInt(rawRepos) ? rawRepos : null;
  const topRepos = Array.isArray(repoAttention?.['topRepos']) ? repoAttention['topRepos'] : [];
  const firstRepo = isRecord(topRepos[0]) ? topRepos[0] : undefined;
  const topRepoLabel = fieldText(firstRepo?.['repoLabel'], 96);
  const dataQuality = isRecord(report.dataQuality) ? report.dataQuality : undefined;
  const rawWarnings = Array.isArray(dataQuality?.['warnings']) ? dataQuality['warnings'] : [];
  const warnings = [...new Set(rawWarnings.map((w) => fieldText(w, 64)).filter((w) => w !== ''))].slice(0, MAX_WARNINGS);
  return {
    atMs,
    reportId: fieldText(report.id, 96),
    window: fieldText(report.window, 16),
    eventCount: nonNegativeInt(report.eventCount) ? report.eventCount : null,
    verdict,
    topRepoShare,
    activeRepos,
    topRepoLabel,
    warnings,
  };
}

/**
 * Pure: fold the store's report summaries into the measured evidence.
 * Skewed reports never anchor; the retained window is the newest
 * ATTENTION_REPORT_WINDOW on-contract reports. The two axes read only
 * the newest retained report plus same-code warning recurrence, so a
 * recovered store stops re-firing without any state of its own.
 */
export function foldAttentionReportEvidence(
  summaries: AttentionReportSummary[],
  opts: { nowMs: number; totalReports?: number },
): { evidence: AttentionReportEvidence } {
  const sorted = [...summaries].sort((a, b) => a.atMs - b.atMs);
  const skewLimit = opts.nowMs + ATTENTION_REPORT_FUTURE_SKEW_MS;
  const valid = sorted.filter((s) => s.atMs <= skewLimit);
  const skewedReports = sorted.length - valid.length;
  const retained = valid.slice(-ATTENTION_REPORT_WINDOW);
  const lastReport = retained[retained.length - 1] ?? null;
  let concentratedStreak = 0;
  if (lastReport?.verdict === 'concentrated') {
    for (let i = retained.length - 1; i >= 0; i -= 1) {
      if (retained[i]!.verdict !== 'concentrated') break;
      concentratedStreak += 1;
    }
  }
  const warningReports = retained.filter((r) => r.warnings.length > 0).length;
  const priorCodes = new Set(retained.slice(0, -1).flatMap((r) => r.warnings));
  const newestWarnings = lastReport?.warnings ?? [];
  const recurringWarnings = newestWarnings.filter((w) => priorCodes.has(w));
  return {
    evidence: {
      reports: opts.totalReports ?? summaries.length,
      retained: retained.length,
      skewedReports,
      lastReportAt: lastReport ? new Date(lastReport.atMs).toISOString() : null,
      lastReportMs: lastReport?.atMs ?? null,
      lastReport,
      concentratedStreak,
      warningReports,
      recurringWarnings,
    },
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const EVIDENCE = 'The evidence is <eval root>/eval/attention/reports/*.json — AttentionEvalReport records (schemaVersion 1, src/core/eval/attention.ts) written by `phm eval attention --save` through saveAttentionReport (src/core/eval/attention-store.ts); the eval root resolves ASHLR_HOME else ~/.ashlr (resolveEvalRoot in src/core/eval/dataset-jsonl.ts). --save refuses unless the agent-action source read healthy and complete, so every persisted report is authoritative. Each report is a metadata-only roll-up (dataQuality.privacyMode \'metadata-only\', persistedTextFields 0) over the agent-action ledger (<state>/agent-actions/<UTC-date>.jsonl, agentActionsDir in src/core/fleet/agent-action-ledger.ts): repoAttention.verdict is the writer\'s own quiet|balanced|concentrated call — concentrated at topRepoShare >= 0.75 — and dataQuality.warnings its own coverage codes (no-events, no-context-summary-events, no-production-attempts). The agent-context backlog feed folds the same ledger per-day for context-pressure and retrieval recurrence, but it reads live partitions and never sees the saved report\'s verdicts; until this feed loadAttentionReports had no non-test caller, so a deliberately persisted evaluation never became work. `phm eval attention --window 1d|7d|30d --save` writes another report; `phm eval attention` prints the same roll-up without saving.';

const NO_CHANGE = 'If the newest saved report no longer shows the verdict or warnings — the window rolled forward, the concentration was a bounded burst, the save was a one-off diagnostic — or the attention profile is the designed steady state for this install, report no-change and name the evidence.';

/** The writer's documented warning vocabulary → one-line meaning for prompts; unknown codes are quoted as recorded. */
const KNOWN_WARNING_CODES = new Map<string, string>([
  ['no-events', 'zero agent-action events in the window'],
  ['no-context-summary-events', 'no contextSummary-bearing rows — the M264 context injection recorded nothing'],
  ['no-production-attempts', 'no dispatch/proposal production attempts in the window'],
]);

function shareText(share: number | null): string {
  return share === null ? 'unrecorded' : `${Math.round(share * 100)}%`;
}

function concentratedPrompt(ev: AttentionReportEvidence, unparseable: number): string {
  const r = ev.lastReport!;
  const streak = ev.concentratedStreak > 1
    ? `, and ${ev.concentratedStreak} of the last ${ev.retained} saved reports agree`
    : '';
  const repos = r.activeRepos === null ? 'an unrecorded number of' : String(r.activeRepos);
  const top = r.topRepoLabel === '' ? 'the top repo (label unrecorded)' : `"${r.topRepoLabel}"`;
  return [
    `Phantom's saved attention eval reports concentrated repo attention — the newest report's own repoAttention.verdict is 'concentrated'${streak}, the self-improvement work this backlog exists for.`,
    '',
    `The verdict is the report writer's own call (src/core/eval/attention.ts repoVerdict): 'concentrated' means one repository took at least 75% of the agent-action events in the evaluated window. The newest saved report (${r.reportId || 'id unrecorded'}, ${ev.lastReportAt}, ${r.window || 'window unrecorded'}) recorded ${r.eventCount === null ? 'an unrecorded event count' : `${r.eventCount} event(s)`} across ${repos} repo(s), top-repo share ${shareText(r.topRepoShare)} — the top repo being ${top}. ${ev.reports} report(s) are stored; ${ev.retained} sit inside the fold window${ev.skewedReports > 0 ? ` and ${ev.skewedReports} were stamped past the clock-skew tolerance and not counted` : ''}${unparseable > 0 ? `; ${unparseable} report(s) could not be anchored to a time and were not counted` : ''}.`,
    '',
    EVIDENCE,
    '',
    `Find out whether the concentration is real fleet behavior or an attribution artifact: check the agent-action ledger partitions the report rolled up (<state>/agent-actions/, agentActionsDir in src/core/fleet/agent-action-ledger.ts) for whether one repo legitimately dominates dispatch, whether repo-scope or basename+sha256 repo keys are collapsing distinct repos into one label, and whether the window simply caught a single-repo burst. If the fleet is intentionally single-repo for this install the verdict is the designed steady state — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function warningsPrompt(ev: AttentionReportEvidence): string {
  const r = ev.lastReport!;
  const codeText = ev.recurringWarnings.map((w) => `\`${w}\``).join(', ');
  const known = r.warnings.filter((w) => KNOWN_WARNING_CODES.has(w));
  const meaning = known.length > 0
    ? ` Known codes: ${known.map((w) => `${w} — ${KNOWN_WARNING_CODES.get(w)}`).join('; ')}.`
    : '';
  return [
    `Phantom's saved attention eval reports keep recording the same data-coverage warnings — ${codeText} appear on the newest report and at least one earlier saved report, the self-improvement work this backlog exists for.`,
    '',
    `dataQuality.warnings is the report writer's own coverage ledger (src/core/eval/attention.ts buildAttentionEvalReport): a code means the agent-action events the attention metrics need were absent from the evaluated window.${meaning} The newest saved report (${r.reportId || 'id unrecorded'}, ${ev.lastReportAt}, ${r.window || 'window unrecorded'}) carries ${r.warnings.length} warning(s); ${ev.warningReports} of the last ${ev.retained} saved reports carry warnings and ${ev.recurringWarnings.length} code(s) recur. ${ev.reports} report(s) are stored${ev.skewedReports > 0 ? `; ${ev.skewedReports} were stamped past the clock-skew tolerance and not counted` : ''}.`,
    '',
    EVIDENCE,
    '',
    `Find out why the coverage gap persists across saved evaluations: check the agent-action ledger (<state>/agent-actions/, agentActionsDir in src/core/fleet/agent-action-ledger.ts) still receives the event kinds the report counts — dispatch/proposal rows for production attempts, contextSummary-bearing rows for the M264 context injection (summarizeLocalContextBundle in src/core/run/local-context.ts) — and whether the fleet has simply been idle inside every saved window (a designed quiet state, not a gap). If the warnings reflect an intentionally quiet install or a window artifact, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function attentionReportItem(id: string, title: string, prompt: string, repo: string): CloudBacklogItem {
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'attention-eval',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface AttentionReportItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Eval state root override (default: resolveEvalRoot — ASHLR_HOME else ~/.ashlr). */
  evalRoot?: string;
  /** Most items one call emits (default ATTENTION_REPORT_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring report-skew exclusion (default: now). */
  now?: Date;
}

/**
 * Backlog items for the saved attention-eval store's adverse verdicts:
 * a newest report whose own repoAttention.verdict is 'concentrated',
 * and coverage warnings recurring across saved reports. Total: any
 * read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function attentionReportBacklogItems(opts: AttentionReportItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const reports = loadAttentionReports(opts.evalRoot === undefined ? {} : { rootDir: opts.evalRoot });
    const summaries: AttentionReportSummary[] = [];
    let unparseable = 0;
    for (const report of reports) {
      const summary = summarizeAttentionReport(report);
      if (summary === null) unparseable += 1;
      else summaries.push(summary);
    }
    const nowMs = (opts.now ?? new Date()).getTime();
    const { evidence } = foldAttentionReportEvidence(summaries, { nowMs, totalReports: reports.length });
    // A store with no on-contract reports — empty, missing or every
    // report skewed — is the writer's normal quiet state and yields
    // nothing rather than an error.
    if (evidence.lastReport === null) return [];
    const items: CloudBacklogItem[] = [];
    if (evidence.lastReport.verdict === 'concentrated') {
      items.push(attentionReportItem(
        'attention-report-concentrated',
        'Saved attention eval reports concentrated repo attention',
        concentratedPrompt(evidence, unparseable),
        repo,
      ));
    }
    if (evidence.lastReport.warnings.length > 0 && evidence.recurringWarnings.length > 0) {
      items.push(attentionReportItem(
        'attention-report-warnings',
        'Saved attention evals keep recording data-coverage warnings',
        warningsPrompt(evidence),
        repo,
      ));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? ATTENTION_REPORT_MAX_ITEMS, ATTENTION_REPORT_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
