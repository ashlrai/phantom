/**
 * Linux package-manager and OS-profile install locations in the CLI
 * allowlist: a contributor node on Linux installs its agent CLIs through
 * Linuxbrew (`/home/linuxbrew/.linuxbrew`), Nix (`~/.nix-profile`, the
 * `nix profile` state dir, `/run/current-system`, the default nix profile),
 * Guix (`~/.guix-profile`), per-user Snap (`~/snap/bin`) or Flatpak's
 * exported CLI symlinks. Before these directories joined the allowlist a
 * Linux node found no binaries there: a bare join reported installedClis
 * empty, an explicit --caps read every community cap as unverified, and
 * resolveProviderBinary missed provider CLIs the same installs provide.
 * They are appended after the system bins, so they resolve only when
 * nothing earlier exists — an existing resolution never changes — and on
 * macOS or Windows the paths simply do not exist.
 */
import { describe, expect, it } from 'vitest';
import {
  installedAgentClis, resolveProviderBinary, unverifiedCliCaps,
} from '../src/core/drive/nodes/provider-binary.js';

describe('Linux package-manager install locations', () => {
  const deps = { home: '/home/dev', execPath: '/nonexistent/node' };

  it('finds community CLIs at the Linuxbrew, Nix, Guix, Snap and Flatpak locations', () => {
    expect(installedAgentClis({ ...deps, executable: path => path === '/home/linuxbrew/.linuxbrew/bin/aider' }))
      .toEqual(['aider']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/home/dev/.nix-profile/bin/gemini' }))
      .toEqual(['gemini']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/home/dev/.local/state/nix/profiles/profile/bin/opencode' }))
      .toEqual(['opencode']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/run/current-system/sw/bin/droid' }))
      .toEqual(['droid']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/home/dev/.guix-profile/bin/goose' }))
      .toEqual(['goose']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/home/dev/snap/bin/copilot' }))
      .toEqual(['copilot']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/var/lib/flatpak/exports/bin/cursor-agent' }))
      .toEqual(['cursor']);
    expect(installedAgentClis({ ...deps, executable: path => path === '/home/dev/.local/share/flatpak/exports/bin/hermes' }))
      .toEqual(['hermes']);
  });

  it('resolves provider CLIs installed only at a Linux package-manager location', () => {
    expect(resolveProviderBinary('codex', { ...deps, executable: path => path === '/home/linuxbrew/.linuxbrew/bin/codex' }))
      .toBe('/home/linuxbrew/.linuxbrew/bin/codex');
    expect(resolveProviderBinary('claude', { ...deps, executable: path => path === '/nix/var/nix/profiles/default/bin/claude' }))
      .toBe('/nix/var/nix/profiles/default/bin/claude');
  });

  it('verifies an advertised cap whose CLI sits at a Linux install location', () => {
    // A `brew install` on Linuxbrew or a `nix profile install` CLI is
    // installed, so advertising its cap must not read unverified.
    expect(unverifiedCliCaps(['aider', 'codex'], {
      ...deps, executable: path => path === '/home/linuxbrew/.linuxbrew/bin/aider',
    })).toEqual(['codex']);
    expect(unverifiedCliCaps(['gemini'], {
      ...deps, executable: path => path === '/home/dev/.nix-profile/bin/gemini',
    })).toEqual([]);
  });

  it('keeps every pre-existing install location ahead of the appended Linux locations', () => {
    // The Linux dirs resolve only when nothing earlier exists: a CLI in both
    // ~/.local/bin and a nix profile still resolves to ~/.local/bin.
    const executable = (path: string) => ['/home/dev/.local/bin/codex', '/home/dev/.nix-profile/bin/codex'].includes(path);
    expect(resolveProviderBinary('codex', { ...deps, executable })).toBe('/home/dev/.local/bin/codex');
    // A relative home contributes no home-relative dirs, but the absolute
    // Linux system locations are still candidates.
    const relative = { home: 'relative-home', execPath: '/x/bin/node' };
    expect(installedAgentClis({ ...relative, executable: path => path === '/run/current-system/sw/bin/aider' }))
      .toEqual(['aider']);
    expect(installedAgentClis({ ...relative, executable: path => path === 'relative-home/.nix-profile/bin/aider' }))
      .toEqual([]);
  });
});
