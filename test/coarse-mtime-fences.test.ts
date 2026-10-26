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
const json = (org: string, s: number) => JSON.stringify({ oauthAccount: { emailAddress: 'demo@example.invalid', organizationUuid: org }, settings: s });

beforeEach(() => {
  frozen.clear();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ashlr-coarse-'))); state = join(root, 'native-state'); mkdirSync(state, { mode: 0o700 });
  resolver.mockReset().mockImplementation(({ provider, seatId }) => ({ ok: true,
    launch: { provider, seatId, nativeStatePath: state, command: claude.command, executable: '/private/inert/native' } }));
});
afterEach(() => { frozen.clear(); rmSync(root, { recursive: true, force: true }); });

describe('account identity epoch (Claude) under a frozen stat', () => {
  it('same-size swap within one tick changes the epoch; restore matches again', () => {
    const file = join(state, '.claude.json');
    writeFileSync(file, json('org-1', 1), { mode: 0o600 });
    freeze(file);
    const before = readResourceAccountLocalEpoch(root, claude)!;
    expect(before).not.toBeNull();
    writeFileSync(file, json('org-1', 2), { mode: 0o600 }); // same size, same account, stat frozen
    const swapped = readResourceAccountLocalEpoch(root, claude)!;
    expect(swapped.accountDigest).toBe(before.accountDigest);
    expect(swapped.epochDigest).not.toBe(before.epochDigest);
    writeFileSync(file, json('org-1', 1), { mode: 0o600 });
    expect(readResourceAccountLocalEpoch(root, claude)!.epochDigest).toBe(before.epochDigest);
  });

  it('delete-and-recreate with different same-size bytes under the old stat is caught', () => {
    const file = join(state, '.claude.json');
    writeFileSync(file, json('org-1', 1), { mode: 0o600 });
    freeze(file);
    const before = readResourceAccountLocalEpoch(root, claude)!;
    unlinkSync(file);
    writeFileSync(file, json('org-2', 1), { mode: 0o600 });
    const after = readResourceAccountLocalEpoch(root, claude)!;
    expect(after.epochDigest).not.toBe(before.epochDigest);
    expect(after.accountDigest).not.toBe(before.accountDigest);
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
