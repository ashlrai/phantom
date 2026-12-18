import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backoffMs, readKeychainSecret, type SecurityRun } from '../src/core/secrets/keychain-read.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'kcr-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const ok = (stdout = ''): SecurityRun => ({ code: 0, stdout, timedOut: false });
const missing: SecurityRun = { code: 44, stdout: '', timedOut: false };
const hung: SecurityRun = { code: null, stdout: '', timedOut: true };

describe('readKeychainSecret', () => {
  it('reads after a metadata probe and never leaks the value into breaker state', async () => {
    const calls: string[][] = [];
    const r = await readKeychainSecret({ service: 'svc', account: 'acct' }, {
      platform: 'darwin', stateDir: dir,
      run: async args => { calls.push(args); return args.includes('-w') ? ok('s3cret\n') : ok(); },
    });
    expect(r).toEqual({ ok: true, value: 's3cret' });
    expect(calls[0]).not.toContain('-w');
    expect(calls[1]).toContain('-w');
  });

  it('never reads an absent item and rechecks only after a pause', async () => {
    let reads = 0;
    const deps = { platform: 'darwin' as const, stateDir: dir, now: () => 1_000, run: async (a: string[]) => { if (a.includes('-w')) reads += 1; return missing; } };
    expect(await readKeychainSecret({ service: 'gone' }, deps)).toEqual({ ok: false, reason: 'absent' });
    expect(await readKeychainSecret({ service: 'gone' }, deps)).toEqual({ ok: false, reason: 'backoff' });
    expect(reads).toBe(0);
  });

  it('a hung read kills nothing itself but dismisses the orphaned dialog and backs off', async () => {
    let dismissed = 0;
    let spawned = 0;
    let t = 0;
    const deps = {
      platform: 'darwin' as const, stateDir: dir, now: () => t,
      dismissDialog: async () => { dismissed += 1; },
      run: async (a: string[]) => { spawned += 1; return a.includes('-w') ? hung : ok(); },
    };
    expect(await readKeychainSecret({ service: 'svc' }, deps)).toEqual({ ok: false, reason: 'timeout' });
    expect(dismissed).toBe(1);
    const before = spawned;
    t = 29 * 60_000;
    expect(await readKeychainSecret({ service: 'svc' }, deps)).toEqual({ ok: false, reason: 'backoff' });
    expect(spawned).toBe(before); // no process spawned while the breaker is open
    t = 31 * 60_000;
    expect(await readKeychainSecret({ service: 'svc' }, deps)).toEqual({ ok: false, reason: 'timeout' });
    expect(dismissed).toBe(2);
    expect(backoffMs(2)).toBe(60 * 60_000);
  });

  it('a denied read opens the breaker and success closes it', async () => {
    let t = 0;
    let allow = false;
    const deps = {
      platform: 'darwin' as const, stateDir: dir, now: () => t,
      run: async (a: string[]) => (a.includes('-w') ? (allow ? ok('v\n') : { code: 51, stdout: '', timedOut: false }) : ok()),
    };
    expect(await readKeychainSecret({ service: 'svc' }, deps)).toEqual({ ok: false, reason: 'denied' });
    allow = true;
    t = 31 * 60_000;
    expect(await readKeychainSecret({ service: 'svc' }, deps)).toEqual({ ok: true, value: 'v' });
    const state = JSON.parse(await readFile(join(dir, 'keychain-read-breaker.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(state)).toHaveLength(0);
    expect(JSON.stringify(state)).not.toContain('v');
  });

  // Another process trips a breaker between this reader's first state read and
  // its lock. Simulated by a clock hook: the first now() call happens after the
  // pre-lock snapshot and before the lock is taken.
  function tripElsewhereOnFirstTick(service: string): () => number {
    let ticks = 0;
    return () => {
      if (ticks++ === 0) {
        writeFileSync(join(dir, 'keychain-read-breaker.json'),
          JSON.stringify({ [service + '\u0000']: { failures: 1, until: 30 * 60_000 } }));
      }
      return 0;
    };
  }

  it('re-reads breaker state under the lock instead of trusting the pre-lock snapshot', async () => {
    const calls: string[][] = [];
    const r = await readKeychainSecret({ service: 'raced' }, {
      platform: 'darwin', stateDir: dir, now: tripElsewhereOnFirstTick('raced'),
      run: async a => { calls.push(a); return ok('v\n'); },
    });
    expect(r).toEqual({ ok: false, reason: 'backoff' });
    expect(calls).toEqual([]); // no probe, no second dialog for the item that just failed
  });

  it('keeps breaker entries another process wrote after the snapshot', async () => {
    expect(await readKeychainSecret({ service: 'other' }, {
      platform: 'darwin', stateDir: dir, now: tripElsewhereOnFirstTick('raced'), run: async () => missing,
    })).toEqual({ ok: false, reason: 'absent' });
    const state = JSON.parse(await readFile(join(dir, 'keychain-read-breaker.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(state).sort()).toEqual(['other\u0000', 'raced\u0000']);
  });

  it('is single flight and platform and name checked', async () => {
    let runs = 0;
    const deps = { platform: 'darwin' as const, stateDir: dir, run: async (a: string[]) => { runs += 1; await new Promise(r => setTimeout(r, 10)); return a.includes('-w') ? ok('x\n') : ok(); } };
    const [a, b] = await Promise.all([readKeychainSecret({ service: 's' }, deps), readKeychainSecret({ service: 's' }, deps)]);
    expect(a).toEqual(b);
    expect(runs).toBe(2); // one probe + one read for both callers
    expect(await readKeychainSecret({ service: 's' }, { platform: 'linux' })).toEqual({ ok: false, reason: 'unsupported' });
    expect(await readKeychainSecret({ service: 'bad name; rm' }, { platform: 'darwin', stateDir: dir })).toEqual({ ok: false, reason: 'invalid' });
  });
});
