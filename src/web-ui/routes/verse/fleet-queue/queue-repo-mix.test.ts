import { describe, expect, it } from 'vitest';
import { isPhantomJob } from './queue-repo-mix.js';

describe('queue repo mix', () => {
  it('recognizes all Phantom jobs by id or case-insensitive owner-prefixed repo', () => {
    const jobs = [
      { lane: 'personal', id: 'RQ-PHX-1', repo: 'other' },
      { lane: 'personal', repo: 'SomeOwner/PHANTOM' },
    ];
    expect(jobs.every(isPhantomJob)).toBe(true);
    expect(isPhantomJob({ lane: 'personal', repo: 'phantom-tools' })).toBe(false);
  });

  it('does not count a job with no repo and no id as Phantom', () => {
    expect(isPhantomJob({ lane: 'personal' })).toBe(false);
    expect(isPhantomJob({ lane: 'personal', repo: ' ' })).toBe(false);
  });
});
