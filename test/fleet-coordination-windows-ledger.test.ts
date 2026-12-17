/**
 * Windows reports mode 0o666 for an ordinary file, which the POSIX group/other
 * mask treats as unsafe. The ledger must accept that file when the platform is
 * win32 and the private-storage ACL helper accepts it, and still reject a
 * group-writable file on POSIX.
 */
import { spawnSync } from 'node:child_process';
import fs, { mkdtempSync, rmSync, type BigIntStats, type Stats } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimFleetWork, readFleetBoard } from '../src/core/fleet/coordination.js';
import * as privateStorage from '../src/core/util/private-storage.js';

const dirs: string[] = [];
const WORK = { repo: 'example/project', task: 'windows ledger privacy', agent: 'alice', ttlMs: 60_000 };

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coordination-windows-ledger-'));
  dirs.push(dir);
  return join(dir, 'coordination.jsonl');
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function widenMode(stat: Stats | BigIntStats): Stats | BigIntStats {
  if (typeof stat.mode === 'number') {
    Object.defineProperty(stat, 'mode', { configurable: true, value: (stat.mode & ~0o777) | 0o666 });
  }
  return stat;
}

const seenFileModes: number[] = [];

/** Report group/other bits from fstat and lstat so privateFile sees mode 0o666. */
function installMode666(): void {
  seenFileModes.length = 0;
  const fstat = fs.fstatSync;
  const lstat = fs.lstatSync;
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
    const stat = widenMode(options === undefined ? fstat(fd) : fstat(fd, options));
    if (typeof stat.mode === 'number') seenFileModes.push(stat.mode & 0o777);
    return stat;
  }) as typeof fs.fstatSync);
  vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: { bigint?: boolean }) => {
    const stat = options === undefined ? lstat(path) : lstat(path, options);
    return widenMode(stat);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
}

function withWin32(run: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  try {
    run();
  } finally {
    if (previous) Object.defineProperty(process, 'platform', previous);
  }
}

describe('coordination ledger privacy on Windows', () => {
  it('accepts mode 0o666 when the platform is win32 and the ACL helper accepts the file', () => {
    const path = fixture();
    const modes: string[] = [];
    vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((_path, kind, mode) => {
      modes.push(`${kind}:${mode}`);
      return { ok: true, reason: 'exact-private-dacl' };
    });
    withWin32(() => {
      installMode666();
      const claimed = claimFleetWork(WORK, { path, now: 1_000 });
      expect(claimed.ok).toBe(true);
      expect(seenFileModes).toContain(0o666);
      expect(modes[0]).toBe('directory:inspect-existing');
      expect(modes).toContain('file:secure-created');
      expect(readFleetBoard({ path, now: 1_000 })).toMatchObject({ state: 'known', claims: [{ agent: 'alice' }] });
      expect(modes).toContain('file:inspect-existing');
    });
  });

  it('replaces a pre-created empty win32 ledger instead of appending to that inode', () => {
    const path = fixture();
    fs.writeFileSync(path, '', { mode: 0o600 });
    const before = fs.statSync(path).ino;
    const modes: string[] = [];
    vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockImplementation((_path, _kind, mode) => {
      modes.push(mode);
      return { ok: true, reason: 'exact-private-dacl' };
    });
    withWin32(() => {
      installMode666();
      expect(claimFleetWork({ ...WORK, task: 'adopt empty ledger' }, { path, now: 1_000 }).ok).toBe(true);
      expect(fs.statSync(path).ino).not.toBe(before);
      expect(modes).toContain('secure-created');
      expect(readFleetBoard({ path, now: 1_000 })).toMatchObject({ state: 'known', claims: [{ task: 'adopt empty ledger' }] });
    });
  });

  it('refuses a win32 ledger when the ACL helper rejects it', () => {
    const path = fixture();
    const check = vi.spyOn(privateStorage, 'assurePrivateStoragePath').mockReturnValue({
      ok: false, reason: 'dacl-not-protected',
    });
    withWin32(() => {
      installMode666();
      expect(claimFleetWork(WORK, { path, now: 1_000 })).toEqual({ ok: false, error: 'unavailable' });
      expect(check.mock.calls.some((call) => call[1] === 'directory' && call[2] === 'secure-created')).toBe(true);
      expect(fs.existsSync(path)).toBe(false);
      expect(readFleetBoard({ path, now: 1_000 })).toMatchObject({ state: 'known', claims: [], messages: [], proposals: [] });
      fs.writeFileSync(path, 'not-a-ledger\n', { mode: 0o600 });
      expect(readFleetBoard({ path, now: 1_000 }).state).toBe('unknown');
    });
  });

  it.runIf(process.platform !== 'win32')('still rejects mode 0o666 on POSIX', () => {
    const path = fixture();
    expect(claimFleetWork(WORK, { path, now: 1_000 }).ok).toBe(true);
    fs.chmodSync(path, 0o666);
    expect(readFleetBoard({ path, now: 1_000 }).state).toBe('unknown');
    expect(claimFleetWork({ ...WORK, task: 'another task' }, { path, now: 2_000 })).toEqual({ ok: false, error: 'unavailable' });
  });

  it.runIf(process.platform === 'win32')('accepts a real mode 0o666 ledger and refuses an Everyone ACE', () => {
    const path = fixture();
    expect(claimFleetWork(WORK, { path, now: 1_000 }).ok).toBe(true);
    expect(fs.statSync(path).mode & 0o777).toBe(0o666);
    expect(readFleetBoard({ path, now: 1_000 }).state).toBe('known');
    const grant = spawnSync('icacls.exe', [path, '/grant', '*S-1-1-0:R'], {
      windowsHide: true, shell: false, timeout: 15_000, encoding: 'utf8',
    });
    expect(grant.status, grant.stderr).toBe(0);
    expect(readFleetBoard({ path, now: 1_000 }).state).toBe('unknown');
  }, 30_000);
});
