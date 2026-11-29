import { describe, expect, it } from 'vitest';

import {
  foldSpendBudgetAudit,
  spendBudgetBacklogItems,
  SPEND_BUDGET_MAX_ITEMS,
  SPEND_BUDGET_WINDOW_MS,
} from '../src/core/improve/spend-budget-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = new Date('2026-11-24T12:00:00Z').getTime();
const DAY = 24 * 3_600_000;
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

function row(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    at: iso(DAY), provider: 'claude-api', period: 'month', fromUsd: 50, toUsd: 80, by: 'owner', ...over,
  });
}

function journal(rows: unknown[]): string {
  return rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
}

describe('foldSpendBudgetAudit', () => {
  it('folds recurring (provider, period) churn across distinct UTC days', () => {
    const text = journal([
      row({ at: iso(6 * DAY), fromUsd: 50, toUsd: 80 }),
      row({ at: iso(5 * DAY), fromUsd: 80, toUsd: 100 }),
      row({ at: iso(4 * DAY), fromUsd: 100, toUsd: 120 }),
      row({ at: iso(DAY), provider: 'openai', period: 'week', fromUsd: 10, toUsd: 0 }),
    ]);
    const folded = foldSpendBudgetAudit(text, { nowMs: NOW, windowMs: SPEND_BUDGET_WINDOW_MS });
    expect(folded.rows).toBe(4);
    expect(folded.invalidRows).toBe(0);
    const cell = folded.cells.find((c) => c.provider === 'claude-api');
    expect(cell).toBeDefined();
    expect(cell!.changes).toBe(3);
    expect(cell!.days.size).toBe(3);
    expect(cell!.raises).toBe(3);
    expect(cell!.cuts).toBe(0);
    expect(cell!.latestFromUsd).toBe(100);
    expect(cell!.latestToUsd).toBe(120);
    // The single openai change does not meet the recurring bar.
    expect(folded.cells.some((c) => c.provider === 'openai')).toBe(false);
  });

  it('counts cuts and zero-sets as direction evidence', () => {
    const text = journal([
      row({ at: iso(6 * DAY), fromUsd: 100, toUsd: 60 }),
      row({ at: iso(5 * DAY), fromUsd: 60, toUsd: 0 }),
      row({ at: iso(4 * DAY), fromUsd: 0, toUsd: 0 }),
    ]);
    const folded = foldSpendBudgetAudit(text, { nowMs: NOW, windowMs: SPEND_BUDGET_WINDOW_MS });
    const cell = folded.cells[0]!;
    expect(cell.cuts).toBe(2);
    expect(cell.zeroSets).toBe(1);
    expect(cell.raises).toBe(0);
  });

  it('excludes rows outside the window and ahead of the fold clock', () => {
    const text = journal([
      row({ at: iso(SPEND_BUDGET_WINDOW_MS + DAY), fromUsd: 1, toUsd: 2 }),
      row({ at: iso(6 * DAY), fromUsd: 50, toUsd: 80 }),
      row({ at: iso(5 * DAY), fromUsd: 80, toUsd: 100 }),
      row({ at: new Date(NOW + DAY).toISOString(), fromUsd: 100, toUsd: 120 }),
    ]);
    const folded = foldSpendBudgetAudit(text, { nowMs: NOW, windowMs: SPEND_BUDGET_WINDOW_MS });
    expect(folded.outsideWindow).toBe(1);
    expect(folded.futureRows).toBe(1);
    // Only two in-window rows remain: below the recurring bar.
    expect(folded.cells).toEqual([]);
  });

  it('requires changes across two distinct UTC days, not just a count', () => {
    const sameDay = journal([
      row({ at: '2026-11-20T01:00:00Z', fromUsd: 50, toUsd: 80 }),
      row({ at: '2026-11-20T05:00:00Z', fromUsd: 80, toUsd: 100 }),
      row({ at: '2026-11-20T09:00:00Z', fromUsd: 100, toUsd: 120 }),
    ]);
    const folded = foldSpendBudgetAudit(sameDay, { nowMs: NOW, windowMs: SPEND_BUDGET_WINDOW_MS });
    expect(folded.cells).toEqual([]);
  });

  it('skips malformed lines and non-writer shapes without coercing them', () => {
    const text = [
      'not json',
      JSON.stringify({ at: iso(DAY) }),
      JSON.stringify({ at: 'nope', provider: 'claude-api', period: 'month', fromUsd: 1, toUsd: 2, by: 'owner' }),
      JSON.stringify({ at: iso(DAY), provider: 'BAD PROVIDER!', period: 'month', fromUsd: 1, toUsd: 2, by: 'owner' }),
      JSON.stringify({ at: iso(DAY), provider: 'claude-api', period: 'year', fromUsd: 1, toUsd: 2, by: 'owner' }),
      JSON.stringify({ at: iso(DAY), provider: 'claude-api', period: 'month', fromUsd: -1, toUsd: 2, by: 'owner' }),
      JSON.stringify({ at: iso(DAY), provider: 'claude-api', period: 'month', fromUsd: 1, toUsd: 2, by: 'agent' }),
      row({ at: iso(6 * DAY) }), row({ at: iso(5 * DAY) }), row({ at: iso(4 * DAY) }),
    ].join('\n');
    const folded = foldSpendBudgetAudit(text, { nowMs: NOW, windowMs: SPEND_BUDGET_WINDOW_MS });
    expect(folded.invalidRows).toBe(7);
    expect(folded.rows).toBe(3);
    expect(folded.cells).toHaveLength(1);
  });
});

describe('spendBudgetBacklogItems', () => {
  const churn = journal([
    row({ at: iso(6 * DAY), fromUsd: 50, toUsd: 80 }),
    row({ at: iso(5 * DAY), fromUsd: 80, toUsd: 100 }),
    row({ at: iso(4 * DAY), fromUsd: 100, toUsd: 120 }),
  ]);

  it('emits one honest item per recurring cell for the fleet repo', async () => {
    const items = await spendBudgetBacklogItems({ repo: 'ashlrai/phantom', auditText: churn, now: () => NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^spend-budget-[0-9a-f]{16}$/);
    expect(item.area).toBe('spend-budget');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(item.title).toContain('claude-api/month');
    expect(item.prompt).toContain('owner policy events, not fleet failures');
    expect(item.prompt).toContain('120');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits nothing for other repositories or an empty repo', async () => {
    expect(await spendBudgetBacklogItems({ repo: 'ashlrai/other', auditText: churn, now: () => NOW })).toEqual([]);
    expect(await spendBudgetBacklogItems({ repo: '  ', auditText: churn, now: () => NOW })).toEqual([]);
    expect(await spendBudgetBacklogItems({ repo: 'phantom', auditText: churn, now: () => NOW })).toHaveLength(1);
  });

  it('emits nothing below the recurring bar, on empty input, or on read failure', async () => {
    const quiet = journal([row({ at: iso(DAY) })]);
    expect(await spendBudgetBacklogItems({ repo: 'ashlrai/phantom', auditText: quiet, now: () => NOW })).toEqual([]);
    expect(await spendBudgetBacklogItems({ repo: 'ashlrai/phantom', auditText: '', now: () => NOW })).toEqual([]);
    expect(await spendBudgetBacklogItems({ repo: 'ashlrai/phantom', auditText: 'garbage\n', now: () => NOW })).toEqual([]);
  });

  it('caps emitted items and keeps the churniest cells', async () => {
    const rows: string[] = [];
    for (const [provider, period] of [['alpha', 'day'], ['beta', 'day'], ['gamma', 'week'], ['delta', 'month']] as const) {
      for (let i = 6; i >= 4; i--) {
        rows.push(JSON.stringify({ at: iso(i * DAY), provider, period, fromUsd: 10, toUsd: 20, by: 'owner' }));
      }
    }
    const items = await spendBudgetBacklogItems({
      repo: 'ashlrai/phantom', auditText: journal(rows), now: () => NOW, limit: 2,
    });
    expect(items).toHaveLength(2);
    expect(items.length).toBeLessThanOrEqual(SPEND_BUDGET_MAX_ITEMS);
  });

  it('reads the audit journal through its injected path when no text is given', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'spend-budget-'));
    try {
      const auditPath = join(dir, 'spend-budget-audit.jsonl');
      writeFileSync(auditPath, churn);
      const items = await spendBudgetBacklogItems({ repo: 'ashlrai/phantom', auditPath, now: () => NOW });
      expect(items).toHaveLength(1);
      expect(await spendBudgetBacklogItems({ repo: 'ashlrai/phantom', auditPath: join(dir, 'missing.jsonl'), now: () => NOW })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
