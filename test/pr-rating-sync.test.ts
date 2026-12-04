/** Inert fixtures only. The producer module is injected; no gh, router or journal is touched. */
import { describe, expect, it } from 'vitest';

import {
  PR_RATING_SYNC_LIMIT, PR_RATING_SYNC_RATE, syncPrRating,
  type PrRatingGh, type PrRatingProducer,
} from '../src/core/metrics/pr-rating-sync.js';
import type { Rater } from '../src/core/metrics/raters.js';

const rater: Rater = { id: 'test-rater', rate: async () => ({ rating: 4, rubric: 'test' }) };
const gh: PrRatingGh = async () => '{"title":"t","body":"b"}';

const producerWith = (impl: PrRatingProducer['rateMergedPrs']): PrRatingProducer => ({ rateMergedPrs: impl });

describe('syncPrRating', () => {
  it('reports producer-missing when the loader resolves null', async () => {
    const result = await syncPrRating({ loadProducer: async () => null, gh, rater });
    expect(result.state).toBe('producer-missing');
    expect(result.rating).toBeUndefined();
  });

  it('reports producer-missing when the loader throws', async () => {
    const result = await syncPrRating({
      loadProducer: async () => { throw new Error('module not found'); }, gh, rater,
    });
    expect(result.state).toBe('producer-missing');
  });

  it('reports producer-missing when the module lacks a callable rateMergedPrs', async () => {
    const result = await syncPrRating({
      loadProducer: async () => ({ rateMergedPrs: 42 as never }), gh, rater,
    });
    expect(result.state).toBe('producer-missing');
  });

  it('invokes the producer with the wired gh, rater and daemon bounds', async () => {
    const seen: { gh?: PrRatingGh; rater?: Rater; rate?: number; limit?: number } = {};
    const rating = { state: 'ok', rated: 2, merged: 5 };
    const result = await syncPrRating({
      loadProducer: async () => producerWith(async (opts) => {
        seen.gh = opts.gh; seen.rater = opts.rater; seen.rate = opts.rate; seen.limit = opts.limit;
        return rating;
      }),
      gh, rater,
    });
    expect(result.state).toBe('ok');
    expect(result.rating).toEqual(rating);
    expect(seen.gh).toBe(gh);
    expect(seen.rater).toBe(rater);
    expect(seen.rate).toBe(PR_RATING_SYNC_RATE);
    expect(seen.limit).toBe(PR_RATING_SYNC_LIMIT);
  });

  it('honors explicit rate and limit overrides', async () => {
    const seen: { rate?: number; limit?: number } = {};
    await syncPrRating({
      loadProducer: async () => producerWith(async (opts) => {
        seen.rate = opts.rate; seen.limit = opts.limit;
        return {};
      }),
      gh, rater, rate: 0.5, limit: 2,
    });
    expect(seen.rate).toBe(0.5);
    expect(seen.limit).toBe(2);
  });

  it('reports error — never throws — when the producer call rejects', async () => {
    const result = await syncPrRating({
      loadProducer: async () => producerWith(async () => { throw new Error('journal blew up'); }),
      gh, rater,
    });
    expect(result.state).toBe('error');
    expect(result.detail).toContain('journal blew up');
  });

  it('reports ok without a rating payload when the producer returns a non-object', async () => {
    const result = await syncPrRating({
      loadProducer: async () => producerWith(async () => 'not-an-object' as never),
      gh, rater,
    });
    expect(result.state).toBe('ok');
    expect(result.rating).toBeUndefined();
  });
});
