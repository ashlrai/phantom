import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, win32 } from 'node:path';

/** Provider lanes a node may advertise from a native CLI sign-in. */
export const NODE_PROVIDERS = ['codex', 'claude'] as const;
export type NodeProvider = typeof NODE_PROVIDERS[number];
export type ProviderBinaries = Partial<Record<NodeProvider, string>>;

export interface ProviderBinaryDeps {
  home?: string;
  /** Platform for the community CLI presence probe. */
  platform?: NodeJS.Platform;
  /** The node binary's directory is the default npm-global prefix bin. */
  execPath?: string;
  executable?: (path: string) => boolean;
}

export function isNodeProvider(value: unknown): value is NodeProvider {
  return typeof value === 'string' && (NODE_PROVIDERS as readonly string[]).includes(value);
}

/** The login command each sign-in-probed provider's own CLI documents — the
 * fix a join reply or doctor line names when the binary is installed but the
 * sign-in check does not pass. */
export const PROVIDER_LOGIN_COMMANDS: Readonly<Record<NodeProvider, string>> = Object.freeze({
  codex: 'codex login',
  claude: 'claude auth login',
});

/** Ordered allowlist of absolute install locations. PATH is never consulted. */
export function providerBinaryCandidates(provider: NodeProvider, deps: ProviderBinaryDeps = {}): string[] {
  return isNodeProvider(provider) ? binaryCandidates(provider, deps) : [];
}

/** The same allowlist for any plain CLI name (used by the read-only node doctor).
 * The first group covers macOS and user-level installs; the version-manager
 * directories appended after the Node prefix, then the community-CLI install
 * locations, resolve only when nothing earlier exists, so an existing
 * resolution never changes. They exist so a contributor node on Linux can
 * find the same provider CLIs, and so a community agent CLI installed the
 * documented way — opencode's `~/.opencode/bin`, a `pnpm add -g` global bin,
 * a cargo/go/deno user bin — is found instead of reported missing. PATH is
 * never consulted. */
export function binaryCandidates(name: string, deps: ProviderBinaryDeps = {}): string[] {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) return [];
  const home = deps.home ?? homedir();
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin',
    ...(isAbsolute(home) ? [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin')] : []),
    dirname(deps.execPath ?? process.execPath),
    ...(isAbsolute(home)
      ? [join(home, '.volta', 'bin'), join(home, '.bun', 'bin'),
        join(home, '.local', 'share', 'mise', 'shims'), join(home, '.asdf', 'shims')]
      : []),
    ...(isAbsolute(home)
      ? [join(home, 'Library', 'pnpm'), join(home, 'Library', 'pnpm', 'bin'),
        join(home, '.local', 'share', 'pnpm'), join(home, '.local', 'share', 'pnpm', 'bin'),
        join(home, '.opencode', 'bin'), join(home, 'bin'),
        join(home, '.cargo', 'bin'), join(home, 'go', 'bin'),
        join(home, '.proto', 'shims'), join(home, '.deno', 'bin')]
      : []),
    '/usr/bin', '/bin', '/snap/bin'];
  // Linux package-manager and OS-profile locations, appended after the
  // literal so they resolve only when nothing earlier exists: Linuxbrew
  // keeps Homebrew's prefix under /home/linuxbrew, NixOS exposes system
  // packages under /run/current-system plus the default nix profile, `nix
  // profile` installs under the per-user state profile, Guix under
  // ~/.guix-profile, per-user snaps under ~/snap and Flatpak's exported CLI
  // symlinks under its exports dirs. On macOS and Windows none of these
  // paths exist.
  dirs.push('/home/linuxbrew/.linuxbrew/bin', '/run/current-system/sw/bin',
    '/nix/var/nix/profiles/default/bin', '/var/lib/flatpak/exports/bin',
    ...(isAbsolute(home)
      ? [join(home, '.nix-profile', 'bin'),
        join(home, '.local', 'state', 'nix', 'profiles', 'profile', 'bin'),
        join(home, '.guix-profile', 'bin'), join(home, 'snap', 'bin'),
        join(home, '.local', 'share', 'flatpak', 'exports', 'bin')]
      : []));
  return [...new Set(dirs.filter(dir => isAbsolute(dir)).map(dir => join(dir, name)))];
}

/** Executable-name spellings a Windows install adds beside the bare binary:
 * npm's extensionless shell shim plus its `.cmd`/`.ps1` pair, `.bat` shims and
 * native `.exe` binaries. The bare name leads, matching every other dir. */
const WINDOWS_BINARY_SUFFIXES = ['', '.exe', '.cmd', '.bat', '.ps1'] as const;

/** Windows install roots the POSIX list cannot name: npm's default global
 * prefix (`%APPDATA%\npm`), pnpm's (`%LOCALAPPDATA%\pnpm`), WinGet's portable
 * links, Scoop's shims and Chocolatey's machine-wide bin. The `C:\` literals
 * self-filter off Windows through the same isAbsolute check the POSIX dirs
 * pass, and the home-relative joins emit only for an absolute home, exactly
 * like binaryCandidates. */
function windowsInstallDirs(home: string): string[] {
  return [
    ...(isAbsolute(home)
      ? [join(home, 'AppData', 'Roaming', 'npm'), join(home, 'AppData', 'Local', 'pnpm'),
        join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links'),
        join(home, 'scoop', 'shims')]
      : []),
    'C:\\ProgramData\\chocolatey\\bin',
  ].filter(dir => isAbsolute(dir));
}

/** The presence-probe allowlist: every binaryCandidates path plus the Windows
 * install locations and executable spellings above. It answers only "is the
 * CLI installed where Phantom looks" — the same file-presence rule
 * installedAgentClis and the community half of unverifiedCliCaps apply — so a
 * `.cmd` or `.ps1` shim counts as installed even though a shell:false spawn
 * could never run it. Execution resolution stays on binaryCandidates: a path
 * this list adds is evidence of an install, never a binary Phantom executes. */
export function installedBinaryCandidates(name: string, deps: ProviderBinaryDeps = {}): string[] {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) return [];
  const home = deps.home ?? homedir();
  const candidates = [...binaryCandidates(name, deps)];
  for (const dir of windowsInstallDirs(home)) {
    for (const suffix of WINDOWS_BINARY_SUFFIXES) candidates.push(join(dir, name + suffix));
  }
  return [...new Set(candidates)];
}

/** Executable regular file at an allowlisted path; the presence check the
 * installed-CLI probe and resolveProviderBinary share. */
export function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

/** The one absolute binary both the lane probe and the runner execute; null when none is installed. */
export function resolveProviderBinary(provider: NodeProvider, deps: ProviderBinaryDeps = {}): string | null {
  const executable = deps.executable ?? executableFile;
  return providerBinaryCandidates(provider, deps).find(path => executable(path)) ?? null;
}

/**
 * Agent CLIs a community node can advertise as `--caps` that the join
 * sign-in probe does not cover: every cloud-cli harness the capacity
 * measurement knows (src/core/drive/nodes/harness-adapters.ts) except the
 * sign-in-probed providers (codex, claude — their lanes come from
 * probeProviderBinaries) and local-model (its caps come from the
 * local-lanes.json opt-in, never a bare --caps name). `bins` are the CLI
 * binary names binaryCandidates resolves; the cap is the harness id the
 * capacity report and job `--requires` already use. Presence is file
 * existence at an allowlisted path only — installed is not signed in, and
 * nothing is executed or read.
 */
export const COMMUNITY_CLI_CANDIDATES: readonly { cap: string; bins: readonly string[] }[] = Object.freeze([
  { cap: 'aider', bins: ['aider'] },
  { cap: 'aw', bins: ['aw'] },
  { cap: 'ashlrcode', bins: ['ac', 'ashlrcode'] },
  { cap: 'cline', bins: ['cline'] },
  { cap: 'copilot', bins: ['copilot'] },
  { cap: 'cursor', bins: ['cursor-agent'] },
  { cap: 'devin', bins: ['devin'] },
  { cap: 'droid', bins: ['droid'] },
  { cap: 'gemini', bins: ['gemini'] },
  { cap: 'goose', bins: ['goose'] },
  { cap: 'grok', bins: ['grok'] },
  { cap: 'hermes', bins: ['hermes'] },
  { cap: 'opencode', bins: ['opencode'] },
  { cap: 'pi', bins: ['pi'] },
]);

const WINDOWS_COMMUNITY_CLI_DIRS = [
  'AppData/Roaming/npm',
  'AppData/Local/Programs',
  'AppData/Local/pnpm',
  'AppData/Local/Volta/bin',
  'AppData/Local/mise/shims',
  'scoop/shims',
];

function communityCliPresent(
  bins: readonly string[], deps: ProviderBinaryDeps, executable: (path: string) => boolean,
): boolean {
  if (bins.some(bin => binaryCandidates(bin, deps).some(executable))) return true;
  if ((deps.platform ?? process.platform) !== 'win32') return false;

  const home = deps.home ?? homedir();
  // A Windows root without a drive or UNC share depends on the current drive.
  if (!win32.isAbsolute(home) || win32.parse(home).root.length < 3) return false;

  // Keep Windows shims in the community presence probe. The runner's
  // execution allowlist and the sign-in probes use binaryCandidates alone.
  return WINDOWS_COMMUNITY_CLI_DIRS.some(dir => bins.some(bin =>
    executable(win32.join(home, dir, `${bin}.exe`)) ||
    executable(win32.join(home, dir, `${bin}.cmd`)),
  ));
}

/** Cap names of the community agent CLIs installed on this machine, sorted.
 * File presence at allowlisted paths only: no CLI is executed, no sign-in is
 * checked and no credential is read — a hit means "installed", never "ready". */
export function installedAgentClis(deps: ProviderBinaryDeps = {}): string[] {
  const executable = deps.executable ?? executableFile;
  const found: string[] = [];
  for (const { cap, bins } of COMMUNITY_CLI_CANDIDATES) {
    if (communityCliPresent(bins, deps, executable)
      || bins.some(bin => installedBinaryCandidates(bin, deps).some(path => executable(path)))) found.push(cap);
  }
  return found;
}

/** The pack caps the claim bridge generates for provider lanes —
 * `pack:<cap>-file` / `pack:<cap>-worktree` where the lane resolves to codex
 * or claude (remotePackFor/remoteLaneCap). The pack runs that provider's own
 * CLI on the job's files or worktree — `codex-file` spawns `codex exec` — so
 * its binary is the same file-presence evidence the lane cap's check uses.
 * Every other `pack:*` name is runner-declared and stays unchecked: file
 * presence cannot prove what a custom runner executes. */
const PACK_PROVIDER_CAP = /^pack:(codex|claude)-(?:file|worktree)$/;

/** The provider a provider-suffixed pack cap executes, or null for any other
 * cap spelling. */
function packCapProvider(cap: string): NodeProvider | null {
  const match = PACK_PROVIDER_CAP.exec(cap);
  return match !== null && isNodeProvider(match[1]) ? match[1] : null;
}

/**
 * Advertised caps that name a known agent CLI with no executable binary at
 * the allowlisted install locations — the explicit `--caps` honesty check.
 * A bare join's lanes come from sign-in probes that already required the
 * binary, so only a manual advertisement can claim a CLI this machine does
 * not have; codex and claude resolve through providerBinaryCandidates (the
 * exec allowlist Phantom spawns — a Windows `.cmd` shim still warns), the
 * community harness caps through the presence probe plus
 * installedBinaryCandidates (Windows install roots and PATHEXT spellings,
 * because Phantom never spawns those CLIs), and a provider-suffixed pack cap
 * through the provider it executes. Caps naming no agent CLI and no provider
 * pack (build, gh, pack:shell-check, omlx*, phm-*, custom names) are not
 * checked — file presence says nothing about them. A miss means "not at an
 * allowlisted path", never proof the operator cannot serve the lane another
 * way, and a hit still says nothing about sign-in. Sorted, deduped; file
 * presence only.
 */
export function unverifiedCliCaps(caps: readonly string[], deps: ProviderBinaryDeps = {}): string[] {
  const executable = deps.executable ?? executableFile;
  const missing = new Set<string>();
  for (const cap of caps) {
    if (missing.has(cap)) continue;
    // Provider caps and provider-suffixed pack caps gate lanes Phantom itself
    // spawns. "Verified" means a binary the exec allowlist can run, so a
    // Windows `.cmd` shim — installed, but unspawnable — still warns.
    const provider = isNodeProvider(cap) ? cap : packCapProvider(cap);
    if (provider !== null) {
      if (!providerBinaryCandidates(provider, deps).some(path => executable(path))) missing.add(cap);
      continue;
    }
    const candidate = COMMUNITY_CLI_CANDIDATES.find(c => c.cap === cap);
    // Community caps are routing tags Phantom never spawns, so the check is
    // install presence: the Windows-aware community probe plus the wider
    // installedBinaryCandidates allowlist (PATHEXT spellings included).
    const communityPresent = candidate !== undefined && (
      communityCliPresent(candidate.bins, deps, executable)
      || candidate.bins.some(bin => installedBinaryCandidates(bin, deps).some(path => executable(path))));
    if (candidate !== undefined && !communityPresent) {
      missing.add(cap);
    }
  }
  return [...missing].sort();
}
