/** Contract for the weight-replay evidence-source vocabulary and its projection. */
import { describe, expect, it } from 'vitest';

import {
  WEIGHT_REPLAY_ADVERSE_SOURCE_STATES, WEIGHT_REPLAY_SOURCE_NAMES, weightReplaySourceReads,
} from '../src/core/router/weight-replay-sources.js';

describe('weightReplaySourceReads', () => {
  it('keeps only contract names, in the fold order, with a per-source truncated flag', () => {
    const reads = weightReplaySourceReads(
      { eval: 'read', spend: 'missing', jobs: 'read', router_weights: 'unreadable', bogus: 'read' },
      ['spend', 'jobs'],
    );
    expect(Object.keys(reads)).toEqual(['eval', 'spend', 'router_weights']);
    expect(reads.eval).toEqual({ state: 'read', truncated: false });
    expect(reads.spend).toEqual({ state: 'missing', truncated: true });
    expect(reads.router_weights).toEqual({ state: 'unreadable', truncated: false });
  });
  it('leaves an unreported source absent rather than guessing a state', () => {
    expect(weightReplaySourceReads({}, ['eval'])).toEqual({});
    expect(weightReplaySourceReads({ eval: '' }, [])).toEqual({});
  });
  it('ignores non-string states from a malformed row', () => {
    const sources = { eval: 3, spend: null } as unknown as Record<string, string>;
    expect(weightReplaySourceReads(sources, [])).toEqual({});
  });
});

describe('weight-replay vocabulary', () => {
  it('names fifteen unique snake_case sources', () => {
    expect(WEIGHT_REPLAY_SOURCE_NAMES).toHaveLength(15);
    expect(new Set(WEIGHT_REPLAY_SOURCE_NAMES).size).toBe(15);
    for (const name of WEIGHT_REPLAY_SOURCE_NAMES) expect(name).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
  });
  it('treats present-but-broken states as adverse and absence or health as not', () => {
    for (const state of ['unreadable', 'not-file', 'too-large', 'broken', 'degraded']) {
      expect(WEIGHT_REPLAY_ADVERSE_SOURCE_STATES.has(state)).toBe(true);
    }
    for (const state of ['read', 'missing', 'healthy', 'ok']) {
      expect(WEIGHT_REPLAY_ADVERSE_SOURCE_STATES.has(state)).toBe(false);
    }
  });
});
