/**
 * bus-work-feed-query.ts — `parseBusWorkFeedQuery` pins the filter contract
 * `GET /api/verse/agent-bus/work-feed` shares with the two feed CLIs
 * (`phm fleet work-feed`, `phm agents bus work feed`), the fleet MCP server's
 * work-feed tool, the mesh read and the unified inbox. Every malformed value
 * is a usage error — `{ ok: false, error }` — never a silently empty view;
 * every accepted value lands on the `BusWorkFeedViewFilters` field the feed
 * read consumes, and `open`/`claimable`/`holder` imply the claims join while
 * `diverged` does not.
 *
 * Hermetic: an empty registry root keeps the `to`/`owner`/`excludeOwner`/
 * `holder`/`with` matchers on the documented exact-label fallback — unknown
 * identity state never widens a filter.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  parseBusWorkFeedQuery, type BusWorkFeedQueryInput,
} from '../src/core/agents/bus-work-feed-query.js';
import { BUS_WORK_FEED_CONTAINS_MAX, BUS_WORK_FEED_LIMIT_MAX } from '../src/core/agents/bus-work-feed-read.js';

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const root = mkdtempSync(join(tmpdir(), 'bus-work-feed-query-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const parse = (input: BusWorkFeedQueryInput) => parseBusWorkFeedQuery(input, { root, now: NOW });
const ok = (input: BusWorkFeedQueryInput) => {
  const r = parse(input);
  if (!r.ok) throw new Error(`expected ok, got ${r.error}`);
  return r;
};
const bad = (input: BusWorkFeedQueryInput) => {
  const r = parse(input);
  if (r.ok) throw new Error('expected a usage error');
  return r.error;
};

describe('work-feed query flags and the claims join', () => {
  it('an empty query is an unfiltered view with no claims join and no limit', () => {
    const r = ok({});
    expect(r.claims).toBe(false);
    expect(r.filters).toEqual({});
    expect('limit' in r).toBe(false);
  });

  it('claims, open, claimable and diverged accept only the literal true', () => {
    for (const flag of ['claims', 'open', 'claimable', 'diverged'] as const) {
      for (const value of ['false', '1', 'yes', 'TRUE', '']) {
        expect(bad({ [flag]: value })).toBe('claims, open, claimable and diverged take only the value true.');
      }
    }
  });

  it('claims=true joins claims without marking a filter', () => {
    const r = ok({ claims: 'true' });
    expect(r.claims).toBe(true);
    expect(r.filters).toEqual({});
  });

  it('open and claimable mark their filter and imply the claims join', () => {
    const open = ok({ open: 'true' });
    expect(open.claims).toBe(true);
    expect(open.filters.open).toBe(true);
    const claimable = ok({ claimable: 'true' });
    expect(claimable.claims).toBe(true);
    expect(claimable.filters.claimable).toBe(true);
  });

  it('diverged marks its filter but needs no claims join', () => {
    const r = ok({ diverged: 'true' });
    expect(r.claims).toBe(false);
    expect(r.filters.diverged).toBe(true);
  });

  it('a holder ref implies the claims join like open/claimable', () => {
    const r = ok({ holder: 'claude' });
    expect(r.claims).toBe(true);
    expect(r.filters.holderMatch).toBeTypeOf('function');
  });
});

describe('work-feed query label filters', () => {
  it('job, to, owner, excludeOwner and id take a printable label of 1-128 chars', () => {
    for (const key of ['job', 'to', 'owner', 'excludeOwner', 'id'] as const) {
      for (const value of ['', 'has space', 'tab\tchar', 'x'.repeat(129)]) {
        expect(bad({ [key]: value })).toBe(`${key} takes a printable routing label of 1-128 characters.`);
      }
    }
  });

  it('job and id land on the verbatim filter fields', () => {
    const r = ok({ job: 'RQ-123', id: 'env-abc' });
    expect(r.filters.jobId).toBe('RQ-123');
    expect(r.filters.id).toBe('env-abc');
  });

  it('a 128-char label is the boundary of valid', () => {
    expect(ok({ job: 'j'.repeat(128) }).filters.jobId).toBe('j'.repeat(128));
  });

  it('with requires to — the exchange pairs an addressed agent and a peer', () => {
    expect(bad({ with: 'claude' })).toBe('with takes a printable routing label and requires to.');
    expect(bad({ with: 'has space', to: 'claude' })).toBe('with takes a printable routing label of 1-128 characters.');
  });

  it('with+to sets both the addressed matcher and the exchange matcher', () => {
    const r = ok({ to: 'agent:claude', with: 'agent:grok' });
    expect(r.filters.toMatch).toBeTypeOf('function');
    expect(r.filters.withMatch).toBeTypeOf('function');
  });
});

describe('work-feed query matchers keep exact-label matching on an unreadable registry', () => {
  it('owner/excludeOwner/holder match the literal label only', () => {
    const r = ok({ owner: 'agent:claude', excludeOwner: 'agent:grok', holder: 'claude' });
    expect(r.filters.ownerMatch!('agent:claude')).toBe(true);
    expect(r.filters.ownerMatch!('agent:grok')).toBe(false);
    expect(r.filters.excludeOwnerMatch!('agent:grok')).toBe(true);
    expect(r.filters.holderMatch!('claude')).toBe(true);
    expect(r.filters.holderMatch!('agent:claude')).toBe(false);
  });

  it('to matches the literal address; with pairs the two refs either direction', () => {
    const r = ok({ to: 'claude', with: 'grok' });
    expect(r.filters.toMatch!('claude', 'anyone')).toBe(true);
    expect(r.filters.toMatch!('grok', 'anyone')).toBe(false);
    expect(r.filters.withMatch!('claude', 'grok')).toBe(true);
    expect(r.filters.withMatch!('grok', 'claude')).toBe(true);
    expect(r.filters.withMatch!('claude', 'someone-else')).toBe(false);
  });
});

describe('work-feed query value filters', () => {
  it('status takes the work-status vocabulary verbatim', () => {
    expect(ok({ status: 'running' }).filters.status).toBe('running');
    const e = bad({ status: 'queued-up' });
    expect(e).toContain('status takes one of');
    expect(e).toContain('terminated');
  });

  it('repo normalizes to the lowercase owner/name claim key', () => {
    expect(ok({ repo: 'Ashlrai/Phantom' }).filters.repo).toBe('ashlrai/phantom');
    expect(bad({ repo: 'not-a-slug' })).toBe('repo takes an owner/name repo slug.');
  });

  it('provider takes the provider vocabulary', () => {
    expect(ok({ provider: 'devin' }).filters.provider).toBe('devin');
    const e = bad({ provider: 'Devin' });
    expect(e).toContain('provider takes one of');
    expect(e).toContain('devin');
  });

  it('priority takes the P0..P3 band the announcement carried', () => {
    expect(ok({ priority: 'P0' }).filters.priority).toBe('P0');
    expect(bad({ priority: 'P9' })).toBe('priority takes one of P0, P1, P2, P3.');
    expect(bad({ priority: 'p0' })).toBe('priority takes one of P0, P1, P2, P3.');
  });

  it('tier takes the queue tier vocabulary', () => {
    expect(ok({ tier: 'frontier' }).filters.tier).toBe('frontier');
    const e = bad({ tier: 'standard' });
    expect(e).toContain('tier takes one of');
    expect(e).toContain('frontier');
  });

  it('result takes the work.result outcome vocabulary', () => {
    expect(ok({ result: 'complete' }).filters.result).toBe('complete');
    const e = bad({ result: 'done' });
    expect(e).toContain('result takes one of');
    expect(e).toContain('complete');
  });

  it('key takes the v2 claim-key grammar — wider than the label bound', () => {
    expect(ok({ key: 'repo:owner/name' }).filters.claimKey).toBe('repo:owner/name');
    expect(ok({ key: 'path:owner/name:src/**' }).filters.claimKey).toBe('path:owner/name:src/**');
    expect(ok({ key: 'pr:owner/name#12' }).filters.claimKey).toBe('pr:owner/name#12');
    expect(ok({ key: 'queue:lane-1' }).filters.claimKey).toBe('queue:lane-1');
    expect(bad({ key: 'bogus' })).toBe('key takes a v2 claim key (repo:, path:, queue: or pr:).');
  });
});

describe('work-feed query time, text and page filters', () => {
  it('since and before parse the shared grammar into epoch ms', () => {
    const r = ok({ since: '15m', before: '2h' });
    expect(r.filters.since).toBe(NOW - 15 * 60_000);
    expect(r.filters.before).toBe(NOW - 2 * 3_600_000);
    expect(ok({ since: '1700000000000' }).filters.since).toBe(1700000000000);
    expect(ok({ since: '2026-01-02T03:04:05Z' }).filters.since).toBe(Date.parse('2026-01-02T03:04:05Z'));
    expect(bad({ since: 'yesterday' })).toBe('since takes 15m, 2h, 1d, epoch ms or an ISO time.');
    expect(bad({ since: '0m' })).toBe('since takes 15m, 2h, 1d, epoch ms or an ISO time.');
    expect(bad({ before: 'nope' })).toBe('before takes 15m, 2h, 1d, epoch ms or an ISO time.');
  });

  it('contains takes a non-empty needle of at most the cap, stored verbatim', () => {
    expect(ok({ contains: 'fix parser' }).filters.contains).toBe('fix parser');
    expect(ok({ contains: ' fix ' }).filters.contains).toBe(' fix ');
    expect(ok({ contains: 'x'.repeat(BUS_WORK_FEED_CONTAINS_MAX) }).filters.contains).toHaveLength(BUS_WORK_FEED_CONTAINS_MAX);
    expect(bad({ contains: '   ' })).toContain('contains takes a non-empty search text');
    expect(bad({ contains: 'x'.repeat(BUS_WORK_FEED_CONTAINS_MAX + 1) })).toContain(`${BUS_WORK_FEED_CONTAINS_MAX} characters`);
  });

  it('channel and topic take the strict bus channel-name grammar', () => {
    expect(ok({ channel: 'fleet-ops' }).filters.channel).toBe('fleet-ops');
    expect(ok({ topic: 'ci_red' }).filters.topic).toBe('ci_red');
    for (const key of ['channel', 'topic'] as const) {
      const noun = key === 'channel' ? 'name' : 'topic';
      expect(bad({ [key]: 'Upper' })).toBe(`${key} takes a bus channel ${noun} (a-z, 0-9, _ -; 1-32 chars).`);
      expect(bad({ [key]: '_lead' })).toBe(`${key} takes a bus channel ${noun} (a-z, 0-9, _ -; 1-32 chars).`);
      expect(bad({ [key]: 'a'.repeat(33) })).toBe(`${key} takes a bus channel ${noun} (a-z, 0-9, _ -; 1-32 chars).`);
      expect(ok({ [key]: 'a'.repeat(32) }).filters[key]).toBe('a'.repeat(32));
    }
  });

  it('limit is an integer page bound in 1..max, absent meaning the whole view', () => {
    expect(ok({ limit: '1' }).limit).toBe(1);
    expect(ok({ limit: String(BUS_WORK_FEED_LIMIT_MAX) }).limit).toBe(BUS_WORK_FEED_LIMIT_MAX);
    expect(ok({ limit: '050' }).limit).toBe(50);
    for (const value of ['0', String(BUS_WORK_FEED_LIMIT_MAX + 1), '3.5', '-1', ' 5', '5 ', 'abc', '9'.repeat(20)]) {
      expect(bad({ limit: value })).toBe(`limit takes an integer from 1 to ${BUS_WORK_FEED_LIMIT_MAX}.`);
    }
  });
});

describe('work-feed query error precedence', () => {
  it('a malformed flag beats every later field', () => {
    expect(bad({ claims: 'no', status: 'bad', job: 'x y' })).toBe('claims, open, claimable and diverged take only the value true.');
  });

  it('status beats the label fields; earlier labels beat later ones', () => {
    expect(bad({ status: 'bad', job: 'x y' })).toContain('status takes one of');
    expect(bad({ job: 'x y', owner: 'x y' })).toBe('job takes a printable routing label of 1-128 characters.');
    expect(bad({ owner: 'x y', id: 'x y' })).toBe('owner takes a printable routing label of 1-128 characters.');
  });

  it('holder is checked before key, repo, provider and the tail filters', () => {
    expect(bad({ holder: 'x y', key: 'bad', repo: 'bad', contains: '' }))
      .toBe('holder takes a printable routing label of 1-128 characters.');
    expect(bad({ contains: '', limit: '0' })).toContain('contains takes a non-empty search text');
  });
});
