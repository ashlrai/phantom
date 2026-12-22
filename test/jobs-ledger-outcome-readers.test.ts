import { describe, expect, it } from 'vitest';
import {
  ledgerEventName,
  ledgerLane,
  ledgerPhase,
  ledgerPrUrl,
  ledgerStateTokens,
} from '../src/core/fleet/empty-cause.js';

/**
 * jobs.jsonl is written by several producers that disagree on field names.
 * These readers are the one place the finish/outcome dialect is decided, so
 * the alias order and normalization are pinned here.
 */
describe('jobs ledger outcome readers', () => {
  describe('ledgerEventName', () => {
    it('reads event, then type, then kind', () => {
      expect(ledgerEventName({ event: 'launch', type: 'merge', kind: 'close' })).toBe('launch');
      expect(ledgerEventName({ type: 'merge', kind: 'close' })).toBe('merge');
      expect(ledgerEventName({ kind: 'close' })).toBe('close');
    });

    it('lowercases and trims the name', () => {
      expect(ledgerEventName({ event: '  Merged ' })).toBe('merged');
    });

    it("folds 'published' to 'publish' in any case", () => {
      expect(ledgerEventName({ event: 'published' })).toBe('publish');
      expect(ledgerEventName({ type: 'PUBLISHED' })).toBe('publish');
      expect(ledgerEventName({ event: 'publish' })).toBe('publish');
    });

    it('skips blank and non-string fields, and is null when none names an event', () => {
      expect(ledgerEventName({ event: '   ', type: 7, kind: 'finish' })).toBe('finish');
      expect(ledgerEventName({ event: null, type: ['merge'] })).toBeNull();
      expect(ledgerEventName({})).toBeNull();
    });
  });

  describe('ledgerPhase', () => {
    it('reads phase, state, outcome, status, result, conclusion in that order', () => {
      const row = { phase: 'a', state: 'b', outcome: 'c', status: 'd', result: 'e', conclusion: 'f' };
      const order = ['phase', 'state', 'outcome', 'status', 'result', 'conclusion'] as const;
      const expected = ['A', 'B', 'C', 'D', 'E', 'F'];
      const remaining: Record<string, unknown> = { ...row };
      order.forEach((key, index) => {
        expect(ledgerPhase(remaining)).toBe(expected[index]);
        delete remaining[key];
      });
      expect(ledgerPhase(remaining)).toBeNull();
    });

    it('uppercases and trims the phase', () => {
      expect(ledgerPhase({ state: ' empty_done ' })).toBe('EMPTY_DONE');
    });

    it('does not read the event name as a phase', () => {
      expect(ledgerPhase({ event: 'publish' })).toBeNull();
    });

    it('skips blank and non-string phase fields', () => {
      expect(ledgerPhase({ phase: '', state: 0, outcome: 'merged' })).toBe('MERGED');
    });
  });

  describe('ledgerStateTokens', () => {
    it('lists the event name and every phase field, uppercased', () => {
      // A reconciler row keeps a publish-shaped event while carrying the terminal phase.
      expect(ledgerStateTokens({ event: 'published', phase: 'merged', status: ' empty_done ' }))
        .toEqual(['PUBLISH', 'MERGED', 'EMPTY_DONE']);
    });

    it('keeps phase fields in dialect order whatever the row order is', () => {
      expect(ledgerStateTokens({ conclusion: 'c', phase: 'p', result: 'r' })).toEqual(['P', 'R', 'C']);
    });

    it('is empty for a row with no state-like strings', () => {
      expect(ledgerStateTokens({ job: 'RQ-1', phase: '  ', status: 3 })).toEqual([]);
    });
  });

  describe('ledgerPrUrl', () => {
    it('reads url, pr_url, prUrl, pr, html_url in that order', () => {
      const row: Record<string, unknown> = {
        url: 'https://example.test/1', pr_url: 'https://example.test/2', prUrl: 'https://example.test/3',
        pr: 'https://example.test/4', html_url: 'https://example.test/5',
      };
      for (const [index, key] of ['url', 'pr_url', 'prUrl', 'pr', 'html_url'].entries()) {
        expect(ledgerPrUrl(row)).toBe(`https://example.test/${index + 1}`);
        delete row[key];
      }
      expect(ledgerPrUrl(row)).toBeNull();
    });

    it('ignores a numeric pr field instead of stringifying it', () => {
      expect(ledgerPrUrl({ pr: 14797 })).toBeNull();
      expect(ledgerPrUrl({ pr: 14797, html_url: ' https://example.test/pull/14797 ' }))
        .toBe('https://example.test/pull/14797');
    });
  });

  describe('ledgerLane', () => {
    it('reads lane, then pool, then arm', () => {
      expect(ledgerLane({ lane: 'claude', pool: 'codex', arm: 'devin' })).toBe('claude');
      expect(ledgerLane({ pool: 'codex', arm: 'devin' })).toBe('codex');
      expect(ledgerLane({ arm: 'devin' })).toBe('devin');
    });

    it('keeps the lane case, trims it, and is null when absent or blank', () => {
      expect(ledgerLane({ lane: ' Codex-Personal ' })).toBe('Codex-Personal');
      expect(ledgerLane({ lane: '', pool: null })).toBeNull();
      expect(ledgerLane({})).toBeNull();
    });
  });
});
