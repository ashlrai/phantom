/**
 * ensurePrivateDirectory on Windows: a directory it creates must pass the same
 * strict check (`inspect-existing`) every private store runs next. Before this,
 * mkdir's 0o700 did nothing on Windows, the directory kept its parent's ACL,
 * and the check refused it (`dacl-not-protected`) — so the fleet bus, and
 * asks answered through it, could never write.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assurePrivateStoragePath } from '../src/core/util/private-storage.js';
import { ensurePrivateDirectory, isExactPrivateDirectorySddl, parseWhoamiUserSid } from '../src/core/verse/preferences.js';

describe('parseWhoamiUserSid', () => {
  it('reads the SID from whoami /user /fo csv /nh', () => {
    expect(parseWhoamiUserSid('"desktop-1\\alex","S-1-5-21-111-222-333-1001"\r\n')).toBe('S-1-5-21-111-222-333-1001');
    expect(parseWhoamiUserSid('')).toBeNull();
    expect(parseWhoamiUserSid('"desktop-1\\alex","not-a-sid"')).toBeNull();
  });
});

describe('isExactPrivateDirectorySddl', () => {
  const sid = 'S-1-5-21-111-222-333-1001';
  const saved = (dacl: string) => `fleet\r\n${dacl}\r\n`;

  it('accepts exactly this user and SYSTEM, protected, in either order', () => {
    expect(isExactPrivateDirectorySddl(saved(`D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${sid})`), sid)).toBe(true);
    expect(isExactPrivateDirectorySddl(saved(`D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)`), sid)).toBe(true);
  });

  it('refuses an extra explicit entry, such as Administrators from an elevated token', () => {
    expect(isExactPrivateDirectorySddl(saved(`D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;${sid})`), sid)).toBe(false);
  });

  it('refuses an unprotected list, a missing or duplicated principal, other rights and unreadable output', () => {
    expect(isExactPrivateDirectorySddl(saved(`D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;${sid})`), sid)).toBe(false);
    expect(isExactPrivateDirectorySddl(saved(`D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;SY)`), sid)).toBe(false);
    expect(isExactPrivateDirectorySddl(saved(`D:PAI(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;${sid})`), sid)).toBe(false);
    expect(isExactPrivateDirectorySddl(saved(`D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;S-1-5-21-9-9-9-1002)`), sid)).toBe(false);
    expect(isExactPrivateDirectorySddl('', sid)).toBe(false);
  });
});

describe.runIf(process.platform === 'win32')('ensurePrivateDirectory on Windows', () => {
  it('creates a directory that passes the strict private check, including as its own anchor', () => {
    const root = mkdtempSync(join(tmpdir(), 'ashlr-private-dir-'));
    try {
      const dir = join(root, 'fleet');
      ensurePrivateDirectory(dir);
      expect(assurePrivateStoragePath(dir, 'directory', 'inspect-existing', { anchorPath: dir })).toEqual({ ok: true, reason: 'exact-private-dacl' });
      // A child created under it is secured on its own (inherited entries alone would not pass).
      const child = join(dir, 'bus-inbox');
      ensurePrivateDirectory(child);
      expect(assurePrivateStoragePath(child, 'directory', 'inspect-existing', { anchorPath: dir }).ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
