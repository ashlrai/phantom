/**
 * Slice H: coarse-mtime tamper fences. A frozen lstat stands in for a
 * filesystem whose timestamps did not tick (HFS+ 1s, FAT 2s, some network FS):
 * every stat field is identical before and after, so only content proves change.
 */
import * as realFs from 'node:fs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const frozen = vi.hoisted(() => new Map<string, unknown>());
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  const lstatSync = ((p: string, o?: { bigint?: boolean }) => (o?.bigint ? frozen.get(String(p)) : undefined) ?? (actual.lstatSync as (a: string, b?: unknown) => unknown)(p, o)) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});
const resolver = vi.hoisted(() => vi.fn());
vi.mock('../src/core/resources/native-profile.js', () => ({ resolveNativeSeatLaunch: resolver }));

import { readResourceAccountLocalEpoch } from '../src/core/resources/account-identity-witness.js';
import { goalMembershipDigest } from '../src/core/goals/timestamp-repair.js';
import type { ResourceConnectionConfig } from '../src/core/resources/connection-monitor.js';

type Account = ResourceConnectionConfig['accounts'][number];
const claude: Account = { id: 'claude-a', label: 'Demo', provider: 'claude', command: ['/private/inert/node', '/private/inert/launcher.mjs'] };
let root: string; let state: string;
const freeze = (p: string) => frozen.set(p, realFs.lstatSync(p, { bigint: true }));

beforeEach(() => {
  frozen.clear();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ashlr-coarse-'))); state = join(root, 'native-state'); mkdirSync(state, { mode: 0o700 });
  resolver.mockReset().mockImplementation(({ provider, seatId }) => ({ ok: true,
    launch: { provider, seatId, nativeStatePath: state, command: claude.command, executable: '/private/inert/native' } }));
});
afterEach(() => { frozen.clear(); rmSync(root, { recursive: true, force: true }); });

describe('account identity epoch: racy-timestamp rule (no credential bytes read)', () => {
  const codex: Account = { ...claude, id: 'codex-a', provider: 'codex' };
  const mtimeMs = (p: string) => Number(realFs.lstatSync(p, { bigint: true }).mtimeNs / 1_000_000n);
  const readSpy = () => vi.spyOn(realFs, 'readFileSync');

  it('a same-tick, same-size rewrite is never reported fresh (frozen stat stands in for a coarse FS)', () => {
    const file = join(state, 'auth.json');
    writeFileSync(file, 'credential-AAAA', { mode: 0o600 });
    freeze(file);
    const t0 = mtimeMs(file);
    expect(readResourceAccountLocalEpoch(root, codex, t0 + 500)).toBeNull();
    writeFileSync(file, 'credential-BBBB', { mode: 0o600 }); // same size; stat tuple frozen
    expect(readResourceAccountLocalEpoch(root, codex, t0 + 900)).toBeNull();
    unlinkSync(file); writeFileSync(file, 'credential-CCCC', { mode: 0o600 }); // delete and recreate, same tick
    expect(readResourceAccountLocalEpoch(root, codex, t0 + 1_500)).toBeNull();
    // Once the tick has passed it is certified, through the normal path.
    expect(readResourceAccountLocalEpoch(root, codex, t0 + 2_500)).not.toBeNull();
  });

  it('a stable file older than one tick is not re-validated needlessly', () => {
    const file = join(state, 'auth.json');
    writeFileSync(file, 'credential-AAAA', { mode: 0o600 });
    const t0 = mtimeMs(file);
    const a = readResourceAccountLocalEpoch(root, codex, t0 + 3_000);
    expect(a).not.toBeNull();
    expect(readResourceAccountLocalEpoch(root, codex, t0 + 60_000)).toEqual(a);
    expect(readResourceAccountLocalEpoch(root, codex, t0 + 86_400_000)).toEqual(a);
  });

  it('never reads Codex or Grok credential bytes', () => {
    const file = join(state, 'auth.json');
    writeFileSync(file, 'SECRET_SENTINEL', { mode: 0o600 });
    const t0 = mtimeMs(file);
    const spy = readSpy();
    for (const provider of ['codex', 'grok'] as const) {
      const r = readResourceAccountLocalEpoch(root, { ...codex, id: `${provider}-a`, provider }, t0 + 3_000);
      expect(r).not.toBeNull();
      expect(JSON.stringify(r)).not.toContain('SECRET_SENTINEL');
    }
    expect(spy.mock.calls.some(([p]) => String(p) === file)).toBe(false);
  });
});

describe('goals-directory membership digest', () => {
  it('names, not dir mtime, prove membership: add, swap, delete-and-recreate', () => {
    const dir = join(root, 'goals'); mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, 'a.json'), '{}');
    const base = goalMembershipDigest(dir);
    writeFileSync(join(dir, 'b.json'), '{}');
    expect(goalMembershipDigest(dir)).not.toBe(base);
    unlinkSync(join(dir, 'b.json'));
    expect(goalMembershipDigest(dir)).toBe(base);
    unlinkSync(join(dir, 'a.json')); writeFileSync(join(dir, 'c.json'), '{}'); // same count, swapped name
    expect(goalMembershipDigest(dir)).not.toBe(base);
    unlinkSync(join(dir, 'c.json')); writeFileSync(join(dir, 'a.json'), '{"x":1}'); // recreate same name
    expect(goalMembershipDigest(dir)).toBe(base);
  });
});
