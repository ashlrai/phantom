/**
 * Windows hardening: the hook root is SID-keyed and owner-only, private-path
 * checks anchor above the item so the ancestor walk runs, icacls does not
 * follow a swapped symlink, and the installer creates shims with CreateNew.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { privateStorageTrustAnchor } from '../src/core/util/private-storage.js';
import {
  freshWindowsDirectoryIcaclsArgs,
  sameDirectoryIdentity,
  saveWindowsDirectoryIcaclsArgs,
} from '../src/core/verse/preferences.js';
import {
  agentHooksOwnerKey,
  agentHooksRootName,
  claimAgentHooksRoot,
  parseHooksUserSid,
} from '../src/core/verse/terminal-agent-hooks.js';

const homes = { profile: '/home/alex', ashlrHome: '/home/alex/.ashlr' };

describe('privateStorageTrustAnchor', () => {
  it('anchors a path inside the Ashlr home at that home, and the home itself at the profile', () => {
    expect(privateStorageTrustAnchor('/home/alex/.ashlr/verse', homes)).toBe(resolve(homes.ashlrHome));
    expect(privateStorageTrustAnchor('/home/alex/.ashlr/verse/preferences.json', homes)).toBe(resolve(homes.ashlrHome));
    expect(privateStorageTrustAnchor('/home/alex/.ashlr', homes)).toBe(resolve(homes.profile));
    expect(privateStorageTrustAnchor('/home/alex/notes', homes)).toBe(resolve(homes.profile));
  });

  it('does not use the item as its own anchor', () => {
    const verse = '/home/alex/.ashlr/verse';
    expect(privateStorageTrustAnchor(verse, homes)).not.toBe(resolve(verse));
    expect(privateStorageTrustAnchor(homes.ashlrHome, homes)).not.toBe(resolve(homes.ashlrHome));
  });
});

describe('icacls symlink window', () => {
  it('passes /L so icacls acts on the path and not a swapped link target', () => {
    const grant = freshWindowsDirectoryIcaclsArgs('C:\\fleet', 'S-1-5-21-1-2-3-4');
    const save = saveWindowsDirectoryIcaclsArgs('C:\\fleet', 'C:\\acl');
    expect(grant[1]).toBe('/L');
    expect(save[1]).toBe('/L');
    expect(grant).toContain('/inheritance:r');
    expect(save).toContain('/save');
  });

  it('treats a replaced directory as a different identity', () => {
    const directory = { dev: 1n, ino: 2n };
    expect(sameDirectoryIdentity(directory, { dev: 1n, ino: 2n })).toBe(true);
    expect(sameDirectoryIdentity(directory, { dev: 1n, ino: 9n })).toBe(false);
    expect(sameDirectoryIdentity(directory, null)).toBe(false);
    expect(sameDirectoryIdentity(null, directory)).toBe(false);
  });
});

describe('agent hooks root', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('keys the Windows root by SID and never by the fixed name user', () => {
    expect(() => agentHooksOwnerKey('win32', null, null)).toThrow(/SID/);
    expect(() => agentHooksOwnerKey('win32', null, 'user')).toThrow(/SID/);
    const sid = 'S-1-5-21-111-222-333-1001';
    expect(agentHooksOwnerKey('win32', null, sid)).toBe(sid);
    expect(agentHooksRootName(sid)).toBe(`ashlr-verse-agent-hooks-${sid}`);
    expect(agentHooksRootName(sid)).not.toContain('user');
    expect(() => agentHooksRootName('user')).toThrow(/owner key/);
    expect(agentHooksOwnerKey('linux', 1000, null)).toBe('1000');
    expect(() => agentHooksOwnerKey('linux', null, null)).toThrow(/user id/);
    expect(parseHooksUserSid('"desktop-1\\alex","S-1-5-21-111-222-333-1001"\r\n')).toBe(sid);
    expect(parseHooksUserSid('"desktop-1\\alex","user"')).toBeNull();
  });

  it('secure-creates a new root and refuses a pre-existing root that is not owner-only', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'hooks-root-'));
    roots.push(parent);
    const root = join(parent, 'ashlr-verse-agent-hooks-S-1-5-21-1-2-3-4');
    const modes: string[] = [];
    await claimAgentHooksRoot(root, (path, kind, mode, options) => {
      modes.push(mode);
      expect(path).toBe(root);
      expect(kind).toBe('directory');
      expect(options).toEqual({ anchorPath: root, platform: 'win32' });
      return { ok: true, reason: 'exact-private-dacl' };
    });
    expect(modes).toEqual(['secure-created']);
    await expect(claimAgentHooksRoot(root, () => ({ ok: false, reason: 'wrong-owner' }))).rejects.toThrow(/not owner-only \(wrong-owner\)/);
  });
});

describe('install.ps1 shims', () => {
  it('writes shim bytes with FileMode.CreateNew', () => {
    const script = readFileSync(new URL('../install.ps1', import.meta.url), 'utf8');
    expect(script).toContain('[System.IO.FileMode]::CreateNew');
    expect(script).not.toContain('WriteAllText');
  });
});
