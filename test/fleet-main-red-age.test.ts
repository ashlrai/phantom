/** Behavior contract for the main guardian's red-age projection (core/fleet/main-red-age.ts). */
import { afterEach, describe, expect, it } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildMainRedAge, defaultStatePath, mainRedAgeView, parseGuardianState } from '../src/core/fleet/main-red-age.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60000).toISOString();

describe('parseGuardianState', () => {
  it('reads a flat map and the {repos} wrapper identically', () => {
    const flat = { 'a/x': { state: 'red' } };
    expect(parseGuardianState(JSON.stringify(flat))).toEqual(flat);
    expect(parseGuardianState(JSON.stringify({ repos: flat }))).toEqual(flat);
  });

  it('returns null for text that is not a state', () => {
    for (const raw of ['', '{oops', 'null', '[]', '3', '"x"']) expect(parseGuardianState(raw)).toBeNull();
  });

  it('keeps a malformed entry as an empty one and drops repo names that are not tokens', () => {
    const out = parseGuardianState(JSON.stringify({ 'a/x': 'red', 'a/y': [], 'bad name': { state: 'red' }, 'a/z': null }));
    expect(out).toEqual({ 'a/x': {}, 'a/y': {}, 'a/z': {} });
  });

  it('caps the number of repos at 200, alphabetically', () => {
    const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`o/r${String(i).padStart(3, '0')}`, {}]));
    const out = parseGuardianState(JSON.stringify(many))!;
    expect(Object.keys(out)).toHaveLength(200);
    expect(out['o/r199']).toBeDefined();
    expect(out['o/r200']).toBeUndefined();
  });
});

describe('buildMainRedAge', () => {
  it('computes whole minutes red, preferring red_first over red_since', () => {
    const r = buildMainRedAge({ 'a/x': { state: 'red', red_first: ago(90.9), red_since: ago(5), attempts: 2, cur_job: 'RQ-1' } }, NOW);
    expect(r.repos[0]).toEqual({ repo: 'a/x', state: 'red', redSince: ago(90.9), redMinutes: 90, attempts: 2, currentJob: 'RQ-1' });
    const s = buildMainRedAge({ 'a/x': { state: 'red', red_since: ago(5) } }, NOW);
    expect(s.repos[0]!.redMinutes).toBe(5);
  });

  it('treats a future stamp as clock skew, not red time', () => {
    const r = buildMainRedAge({ 'a/x': { state: 'red', red_first: ago(-10) } }, NOW);
    expect(r.repos[0]!.redMinutes).toBeNull();
  });

  it('reports a stamp equal to now as zero minutes', () => {
    expect(buildMainRedAge({ 'a/x': { state: 'red', red_first: ago(0) } }, NOW).repos[0]!.redMinutes).toBe(0);
  });

  it('never invents values: bad fields become unknown/null', () => {
    const r = buildMainRedAge({ 'a/x': { state: 'on fire', red_first: 'soon', attempts: -1, cur_job: 'has space' }, 'a/y': { attempts: 1.5 } }, NOW);
    for (const row of r.repos) {
      expect(row).toMatchObject({ state: 'unknown', redSince: null, redMinutes: null, attempts: null, currentJob: null });
    }
  });

  it('sorts red first, then longest red, then by name', () => {
    const r = buildMainRedAge({
      'a/green': { state: 'green' },
      'a/young': { state: 'red', red_first: ago(5) },
      'a/old': { state: 'red', red_first: ago(500) },
      'a/aaa-unknown': {},
    }, NOW);
    expect(r.repos.map(x => x.repo)).toEqual(['a/old', 'a/young', 'a/aaa-unknown', 'a/green']);
  });

  it('marks an unread state as unread and a parsed one as read', () => {
    expect(buildMainRedAge(null, NOW, '/p')).toMatchObject({ v: 1, repos: [], source: { path: '/p', status: 'unread' }, collectedAt: NOW.toISOString() });
    expect(buildMainRedAge({}, NOW, '/p').source.status).toBe('read');
  });
});

describe('mainRedAgeView', () => {
  it('is known:false with no repos when the state could not be read, never green', () => {
    expect(mainRedAgeView(null, NOW)).toEqual({ v: 1, generatedAt: NOW.toISOString(), known: false, repos: [] });
  });

  it('is known:true for an empty but readable state and never carries a path', () => {
    const v = mainRedAgeView({ 'a/x': { state: 'green' } }, NOW);
    expect(v.known).toBe(true);
    expect(JSON.stringify(v)).not.toContain('path');
  });
});

describe('defaultStatePath', () => {
  const saved = process.env.ASHLR_RUNS_DIR;
  afterEach(() => { if (saved === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = saved; });

  it('honors ASHLR_RUNS_DIR and otherwise lives under the home runs dir', () => {
    process.env.ASHLR_RUNS_DIR = join('/tmp', 'runs-x');
    expect(defaultStatePath()).toBe(join('/tmp', 'runs-x', 'guardian', 'state.json'));
    delete process.env.ASHLR_RUNS_DIR;
    expect(defaultStatePath()).toBe(join(homedir(), '.ashlr-runs', 'guardian', 'state.json'));
  });
});
