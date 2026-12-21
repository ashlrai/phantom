import { describe, expect, it, vi } from 'vitest';
import { checkModelDoc } from '../src/core/fleet/model-docs-verify.js';

describe('model documentation verification', () => {
  it('reports confirmed, not-found and unknown from provider responses without credentials', async () => {
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      expect(init?.credentials).toBe('omit');
      expect(init?.redirect).toBe('error');
      if (String(input).includes('claude.com')) throw new Error('offline');
      return new Response('gpt-6-astra gpt-6.1-sol-extra', { status: 200 });
    });
    const openai = 'https://developers.openai.com/api/docs/models';
    expect(await checkModelDoc('gpt-6-astra', openai, { fetch: fetcher })).toBe('confirmed');
    expect(await checkModelDoc('gpt-6.1-sol', openai, { fetch: fetcher })).toBe('not-found');
    expect(await checkModelDoc('claude-opus-5-5', 'https://platform.claude.com/docs/en/models/overview', { fetch: fetcher })).toBe('unknown');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
