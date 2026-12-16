/**
 * Owner spend-budget audit journal → self-improvement backlog items.
 *
 * `setSpendBudget` (src/core/spend/budget-store.ts) is the only writer of
 * `<account home>/.ashlr/spend-budget-audit.jsonl` — the owner-interactive
 * verb that records one metadata-only row per accepted budget change:
 *
 *   {at, provider, period, fromUsd, toUsd, by: 'owner'}
 *
 * provider matches the budget policy's own shape (/^[a-z][a-z0-9-]{0,32}$/,
 * e.g. 'claude-api', 'openai', 'devin'); period is the policy's closed
 * 'day' | 'week' | 'month' vocabulary; fromUsd/toUsd are the declared
 * ceilings before and after the change; by is always the literal 'owner'
 * because agents are refused before any write (spendBudgetChangeRefused +
 * interactiveTerminal). The path resolves through spendBudgetAuditPath() —
 * realHome()/.ashlr, the account home — so HOME and ASHLR_HOME cannot point
 * the reader at a decoy.
 *
 * Until now the journal's only "reader" was the writer itself: the audit
 * append is fire-and-forget inside setSpendBudget and nothing ever folded
 * the rows back. Cost is a first-class outcome signal — router weight
 * proposals carry cost_usd evidence, lane-auto scores rank on
 * usdPerHeldMerge, and the spend pools' burn projections feed `phm spend`
 * — yet the owner-side ceiling adjustments that bound that spend reached
 * no fold at all. A provider whose budget ceiling keeps being raised is
 * spend growth the fleet's cost-aware routing should see; a ceiling cut
 * to zero is a deliberate lockdown; rapid oscillation is policy churn.
 * None of it was work.
 *
 * spendBudgetBacklogItems carries the journal into discoverBacklog, so
 * `phm improve discover` and the scheduler's autoDiscover queue it exactly
 * like the sibling fleet-evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no network is touched. A
 *    missing journal reads as an empty ledger — a fresh install whose
 *    owner never adjusted a budget is clean, not degraded; an unreadable
 *    or non-file read yields no items rather than folding partial
 *    evidence.
 *  - Only well-formed rows count. A line that does not parse, or parses
 *    to a row missing a valid at/provider/period/fromUsd/toUsd shape, is
 *    skipped and counted — never coerced into a change it is not.
 *  - Unknown stays unknown. Rows outside the window or ahead of the fold
 *    clock are excluded, not folded; a truncated tail still folds the
 *    retained rows with the prompts stating the counts as recorded
 *    floors, never extrapolated totals.
 *  - These are owner policy events, not fleet failures. The prompts say
 *    exactly that: recurring adjustments are cost-governance evidence to
 *    weigh, and the work is deciding whether the churn signals spend
 *    pressure, an unstable ceiling, or a deliberate policy — never
 *    "the fleet broke".
 *  - Only the fleet's own repository inherits the items: the journal
 *    describes this install's owner budgets and carries no repo column,
 *    so items emit only when the backlog targets phantom itself.
 */
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

import { CLOUD_REPO_PATTERN, FLEET_REPO_NAME, fleetRepoName } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import { spendBudgetAuditPath } from '../spend/budget-store.js';

/** Items one call may emit; the (provider, period) cell space is small but unbounded in practice. */
export const SPEND_BUDGET_MAX_ITEMS = 8;
const SPEND_BUDGET_ITEM_HARD_MAX = 25;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Evidence window: the same 7-day recurrence horizon the sibling feeds fold. */
export const SPEND_BUDGET_WINDOW_MS = 7 * 24 * 3_600_000;
/** Recurring bar: at least this many changes across at least this many distinct UTC days. */
const SPEND_BUDGET_MIN_CHANGES = 3;
const SPEND_BUDGET_MIN_DAYS = 2;

/** The writer's provider shape (budget-policy.ts PROVIDER) and closed period vocabulary. */
const PROVIDER_RE = /^[a-z][a-z0-9-]{0,32}$/;
const PERIODS: ReadonlySet<string> = new Set(['day', 'week', 'month']);

export interface SpendBudgetItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Audit journal override (default: spendBudgetAuditPath(), the writer's own resolver); tests only. */
  auditPath?: string;
  /** Most items one call emits (default SPEND_BUDGET_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Fold clock in ms (default Date.now()); tests inject a fixed instant. */
  now?: () => number;
  /** Evidence window in ms (default SPEND_BUDGET_WINDOW_MS). */
  windowMs?: number;
  /** Injected journal text (tests); skips the file read when set. */
  auditText?: string;
}

interface AuditChange {
  atMs: number;
  day: string;
  provider: string;
  period: string;
  fromUsd: number;
  toUsd: number;
}

interface AuditCell {
  provider: string;
  period: string;
  changes: number;
  days: Set<string>;
  raises: number;
  cuts: number;
  zeroSets: number;
  firstAtMs: number;
  lastAtMs: number;
  latestFromUsd: number;
  latestToUsd: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function usd(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** One audit row, or null when it is not the writer's shape. */
function auditRow(value: unknown): AuditChange | null {
  if (!isRecord(value)) return null;
  const at = value['at'];
  const provider = value['provider'];
  const period = value['period'];
  const fromUsd = value['fromUsd'];
  const toUsd = value['toUsd'];
  const by = value['by'];
  if (typeof at !== 'string' || typeof provider !== 'string' || !PROVIDER_RE.test(provider)) return null;
  if (typeof period !== 'string' || !PERIODS.has(period)) return null;
  if (!usd(fromUsd) || !usd(toUsd)) return null;
  // The writer's only actor is the owner; any other 'by' is not its shape.
  if (by !== 'owner') return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  return { atMs, day: new Date(atMs).toISOString().slice(0, 10), provider, period, fromUsd, toUsd };
}

/** Pure: fold one audit journal text into recurring (provider, period) churn cells. */
export function foldSpendBudgetAudit(
  text: string,
  window: { nowMs: number; windowMs: number },
): { cells: AuditCell[]; rows: number; invalidRows: number; outsideWindow: number; futureRows: number } {
  const cells = new Map<string, AuditCell>();
  let rows = 0;
  let invalidRows = 0;
  let outsideWindow = 0;
  let futureRows = 0;
  const cutoff = window.nowMs - window.windowMs;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = auditRow(parsed);
    if (row === null) {
      invalidRows += 1;
      continue;
    }
    rows += 1;
    if (row.atMs > window.nowMs) {
      futureRows += 1;
      continue;
    }
    if (row.atMs < cutoff) {
      outsideWindow += 1;
      continue;
    }
    const key = `${row.provider}${row.period}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { provider: row.provider, period: row.period, changes: 0, days: new Set(),
        raises: 0, cuts: 0, zeroSets: 0,
        firstAtMs: row.atMs, lastAtMs: row.atMs, latestFromUsd: row.fromUsd, latestToUsd: row.toUsd };
      cells.set(key, cell);
    }
    cell.changes += 1;
    cell.days.add(row.day);
    if (row.toUsd > row.fromUsd) cell.raises += 1;
    else if (row.toUsd < row.fromUsd) cell.cuts += 1;
    if (row.toUsd === 0 && row.fromUsd > 0) cell.zeroSets += 1;
    if (row.atMs < cell.firstAtMs) cell.firstAtMs = row.atMs;
    if (row.atMs >= cell.lastAtMs) {
      cell.lastAtMs = row.atMs;
      cell.latestFromUsd = row.fromUsd;
      cell.latestToUsd = row.toUsd;
    }
  }
  return {
    cells: [...cells.values()].filter(c => c.changes >= SPEND_BUDGET_MIN_CHANGES && c.days.size >= SPEND_BUDGET_MIN_DAYS),
    rows, invalidRows, outsideWindow, futureRows,
  };
}

function usdText(value: number): string {
  return Number.isInteger(value) ? `$${value}` : `$${Math.round(value * 100) / 100}`;
}

const NO_CHANGE = 'If the adjustments reflect deliberate owner intent with no fleet-side action warranted, the window has rolled forward past the churn, or the cause is owner-side policy or pinned ops machinery — report no-change and name the evidence.';

function spendBudgetItem(cell: AuditCell, repo: string, read: LedgerTailRead): CloudBacklogItem {
  const id = `spend-budget-${createHash('sha256').update(`spend-budget:${cell.provider}:${cell.period}`).digest('hex').slice(0, 16)}`;
  const title = `Spend budget churn: ${cell.provider}/${cell.period} ceiling adjusted ${cell.changes}x in ${cell.days.size}d`.slice(0, MAX_TITLE_CHARS);
  const directions = [
    cell.raises > 0 ? `${cell.raises} raise${cell.raises === 1 ? '' : 's'}` : '',
    cell.cuts > 0 ? `${cell.cuts} cut${cell.cuts === 1 ? '' : 's'}` : '',
    cell.zeroSets > 0 ? `${cell.zeroSets} zero-set${cell.zeroSets === 1 ? '' : 's'}` : '',
  ].filter(part => part !== '').join(', ');
  const coverage = read.state === 'read' && read.truncated
    ? ' The journal tail was truncated, so these counts are recorded floors, not totals.'
    : '';
  const prompt = [
    `Phantom's owner spend-budget audit journal records recurring ceiling adjustments on provider '${cell.provider}' for the '${cell.period}' period — ${cell.changes} changes across ${cell.days.size} distinct UTC days inside the window (${directions || 'no directional change'}), the cost-governance signal this backlog exists for.`,
    '',
    `Each row is one accepted setSpendBudget write: {at, provider, period, fromUsd, toUsd, by:'owner'} appended to spend-budget-audit.jsonl under the account home (~/.ashlr, resolved through realHome() — HOME and ASHLR_HOME cannot point the reader at a decoy). The newest recorded change moved the '${cell.period}' ceiling from ${usdText(cell.latestFromUsd)} to ${usdText(cell.latestToUsd)}. These are owner policy events, not fleet failures — the fleet never writes this journal (agents are refused before any write).`,
    '',
    `Decide what the churn means before changing anything: repeated raises on one provider/period are spend growth the fleet's cost-aware routing (router weight cost_usd evidence, lane-auto usdPerHeldMerge, ` + '`phm spend`' + ` pool projections) should weigh; a ceiling cut to zero is a deliberate lockdown; rapid oscillation is unstable policy. If the churn signals spend pressure or a ceiling that no longer matches measured burn, the work is in this repository's cost-governance surfaces (src/core/spend/, the budget consumers in routing/dispatch) — never the pinned ops dispatcher or ~/.ashlr. ${NO_CHANGE}`,
    '',
    `Reproduce read-only: the journal is <account home>/.ashlr/spend-budget-audit.jsonl (spendBudgetAuditPath() in src/core/spend/budget-store.ts); ` + '`phm spend --json`' + ` reports live pool burn against resets, and the enforced ceiling lives in spend-budget.json beside the audit.${coverage}`,
  ].join('\n');
  return {
    id,
    title,
    prompt,
    area: 'spend-budget',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the owner spend-budget audit journal's recurring
 * (provider, period) churn cells. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function spendBudgetBacklogItems(opts: SpendBudgetItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? Date.now)();
    const windowMs = opts.windowMs ?? SPEND_BUDGET_WINDOW_MS;
    let read: LedgerTailRead;
    if (opts.auditText !== undefined) {
      read = { state: 'read', text: opts.auditText, truncated: false };
    } else {
      // spendBudgetAuditPath() degrades to a bare filename when realHome()
      // resolves nothing; a relative path is no journal at all — never let
      // the read land on the process cwd.
      const auditPath = opts.auditPath ?? spendBudgetAuditPath();
      if (!isAbsolute(auditPath)) return [];
      read = await readLedgerTail(auditPath, 1024 * 1024);
    }
    if (read.state !== 'read') return [];
    const folded = foldSpendBudgetAudit(read.text, { nowMs, windowMs });
    const limit = Math.max(1, Math.min(opts.limit ?? SPEND_BUDGET_MAX_ITEMS, SPEND_BUDGET_ITEM_HARD_MAX));
    return folded.cells
      .sort((a, b) => b.changes - a.changes || b.days.size - a.days.size
        || a.provider.localeCompare(b.provider) || a.period.localeCompare(b.period))
      .slice(0, limit)
      .map(cell => spendBudgetItem(cell, repo, read));
  } catch {
    return [];
  }
}
