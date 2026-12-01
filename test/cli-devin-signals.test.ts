/**
 * `ashlr devin signals` (src/cli/devin.ts) — the review-observation
 * journal aggregate. Read-only: --json prints the report verbatim,
 * text mode summarizes it, and an unreadable journal is reported
 * honestly rather than as an empty success.
 */
import { describe, expect, it } from 'vitest';

import { runDevinCli, type DevinCliDeps } from '../src/cli/devin.js';
import { devinBudgetView } from '../src/core/devin/budget.js';
import { DEFAULT_DEVIN_BUDGET, type DevinStatus } from '../src/core/devin/types.js';
import {
  DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA,
  type DevinReviewSignalReport,
} from '../src/core/improve/devin-review-signal-report.js';

function report(patch: Partial<DevinReviewSignalReport> = {}): DevinReviewSignalReport {
  return {
    schema: DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA,
    journal: { state: 'read', truncated: false, invalidRows: 0 },
    totals: {
      observations: 9, triggered: 5, refused: 4,
      findingsKnown: 4, findingsUnknown: 1, clean: 1, findingsRows: 3, findingsTotal: 6,
      repos: 2, producers: 2,
      firstSeen: '2026-11-20T12:00:00.000Z', lastSeen: '2026-11-21T12:00:00.000Z',
    },
    refusals: [
      { reason: 'quota-exhausted', rows: 2 },
      { reason: 'daily-cap', rows: 1 },
      { reason: null, rows: 1 },
    ],
    producers: [
      {
        engine: 'grok-cli', model: 'grok-4', family: 'xai', seatId: 'seat-7',
        observations: 4, clean: 1, findingsUnknown: 1, findingsRows: 2, findingsTotal: 4, prs: 4,
        firstSeen: '2026-11-20T12:00:00.000Z', lastSeen: '2026-11-21T12:00:00.000Z',
      },
      {
        engine: null, model: null, family: null, seatId: null,
        observations: 1, clean: 0, findingsUnknown: 0, findingsRows: 1, findingsTotal: 2, prs: 1,
        firstSeen: '2026-11-20T12:00:00.000Z', lastSeen: '2026-11-20T12:00:00.000Z',
      },
    ],
    producerTotal: 2,
    repos: [
      { repo: 'ashlrai/phantom', observations: 8, triggered: 4, refused: 4, findingsRows: 2, findingsTotal: 4, prs: 8 },
      { repo: 'ashlrai/lexicon', observations: 1, triggered: 1, refused: 0, findingsRows: 1, findingsTotal: 2, prs: 1 },
    ],
    repoTotal: 2,
    ...patch,
  };
}

function harness(patch: Partial<DevinCliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const status: DevinStatus = {
    enabled: false, connected: false, state: 'disabled', reason: 'Off.', orgId: null, principal: null, principalName: null, keyStore: 'keychain',
    chatLine: 'Chat: n/a', fleetLine: 'Fleet: Off', fleetReady: false,
    chat: { ready: false, tone: 'off', word: 'n/a', detail: '', fix: null },
    fleet: { ready: false, tone: 'off', word: 'Off', detail: 'nope', fix: null, roles: [], reservePercent: null },
  };
  const deps: DevinCliDeps = {
    connect: async () => ({ orgId: 'org-x', principal: 'service_user', principalName: 'Verse' }),
    disconnect: async () => ({ removedKey: false }),
    setConfig: () => {},
    status: async () => status,
    launch: async () => ({ ok: false, task: null, error: 'unused', failure: null }),
    listTasks: () => [],
    refresh: async () => ({ checked: 0, updated: 0 }),
    message: async () => ({ ok: true, task: {} as never }),
    readBudget: () => ({ ...DEFAULT_DEVIN_BUDGET, updatedAt: new Date(0).toISOString() }),
    updateBudget: (u) => ({ ...DEFAULT_DEVIN_BUDGET, ...u, updatedAt: new Date(0).toISOString() }),
    budgetView: (tasks, b, now) => devinBudgetView(tasks, b, now),
    readSecret: async () => '',
    originRepo: () => null,
    cwd: () => '/tmp',
    now: () => new Date(),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...patch,
  };
  return { deps, out, err };
}

describe('ashlr devin signals', () => {
  it('--json prints the report verbatim and exits 0', async () => {
    const expected = report();
    const h = harness({ reviewSignals: async () => expected });
    expect(await runDevinCli(['signals', '--json'], h.deps)).toBe(0);
    expect(JSON.parse(h.out.join('\n'))).toEqual(expected);
  });

  it('text mode summarizes observations, findings, refusals and producers', async () => {
    const h = harness({ reviewSignals: async () => report() });
    expect(await runDevinCli(['signals'], h.deps)).toBe(0);
    const text = h.out.join('\n');
    expect(text).toContain('9 observation(s)');
    expect(text).toContain('5 triggered, 4 refused');
    expect(text).toContain('3 head(s) with devin-bot findings (6 items recorded)');
    expect(text).toContain('1 clean · 1 findings fetch(es) failed');
    expect(text).toContain('quota-exhausted ×2');
    expect(text).toContain('grok-cli/grok-4/xai/seat-7');
    expect(text).toContain('unknown/unknown/unknown/unknown');
    expect(text).toContain('ashlrai/phantom');
  });

  it('an unreadable journal is reported honestly, not as an empty success', async () => {
    const h = harness({
      reviewSignals: async () => report({
        journal: { state: 'missing', truncated: false, invalidRows: 0 },
        totals: null, refusals: [], producers: [], producerTotal: 0, repos: [], repoTotal: 0,
      }),
    });
    expect(await runDevinCli(['signals'], h.deps)).toBe(0);
    expect(h.out.join('\n')).toContain('missing');
    expect(h.out.join('\n')).toContain('could not be read');
    expect(h.out.join('\n')).not.toContain('observation(s)');
  });

  it('states truncation and invalid lines as lower-bound evidence', async () => {
    const h = harness({
      reviewSignals: async () => report({
        journal: { state: 'read', truncated: true, invalidRows: 3 },
      }),
    });
    expect(await runDevinCli(['signals'], h.deps)).toBe(0);
    const text = h.out.join('\n');
    expect(text).toContain('lower bound');
    expect(text).toContain('3 off-contract line(s) skipped');
  });

  it('rejects unexpected arguments and still accepts --help', async () => {
    const h = harness({ reviewSignals: async () => report() });
    expect(await runDevinCli(['signals', '--bogus'], h.deps)).toBe(2);
    expect(await runDevinCli(['signals', 'extra'], h.deps)).toBe(2);
    const help = harness();
    expect(await runDevinCli(['signals', '--help'], help.deps)).toBe(0);
    expect(help.out.join('\n')).toContain('devin signals');
  });
});
