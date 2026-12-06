import { accessSync, constants, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { scrubAdapterEnv } from '../../providers/coding-cli/env.js';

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
 * Environment for this machine's provider-CLI probes and node-runner spawns:
 * the coding-CLI adapter's allowlisted session env — identity, locale, temp
 * and CLI-home variables with every secret-shaped name dropped — plus this
 * machine's resolved home. A bare {PATH, HOME} env left claude's auth lookup
 * without USER and reported a signed-in machine as logged out, so the claude
 * lane was never advertised; USER/LOGNAME fall back to the OS account when
 * the environment lacks them (a launchd context). CODEX_HOME,
 * CLAUDE_CONFIG_DIR and the XDG dirs ride along so a CLI configured outside
 * its default dot-dir still finds its login.
 */
export function providerSessionEnv(): NodeJS.ProcessEnv {
  const env = scrubAdapterEnv(process.env);
  env.HOME = homedir();
  if (env.USER === undefined || env.LOGNAME === undefined) {
    try {
      const info = userInfo();
      if (env.USER === undefined) env.USER = info.username;
      if (env.LOGNAME === undefined) env.LOGNAME = info.username;
    } catch { /* no passwd entry: the environment's own vars still apply */ }
  }
  return env;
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
    if (communityCliPresent(bins, deps, executable)) found.push(cap);
  }
  // COMMUNITY_CLI_CANDIDATES is grouped for readability, not guaranteed
  // alphabetical (aw precedes ashlrcode), so sort here: the documented
  // contract is a sorted cap list and every consumer — the join reply's
  // installedClis, contributor status and the pool join note — displays it
  // verbatim.
  return found.sort();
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

/** The provider CLI a cap executes — the provider lane itself or a
 * provider-suffixed pack cap — or null for a cap that names no provider
 * binary. The explicit `--caps` join's sign-in check and unverifiedCliCaps
 * share this mapping so a pack cap is treated exactly like the lane it runs. */
export function providerLaneCap(cap: string): NodeProvider | null {
  return isNodeProvider(cap) ? cap : packCapProvider(cap);
}

/** The advertised caps a dead provider sign-in strands — each cap naming (via
 * `providerLaneCap`, so a provider-suffixed pack cap counts exactly like the
 * lane it runs) a provider in `signedOut`, the set whose own sign-in check
 * read the CLI's refusal. Caps naming no provider binary never mark;
 * sorted, deduped. contributor status's `signedOutLanes` and the standalone
 * node status's `signed-out-caps=` annotation share this one rule so both
 * surfaces name the same stranded caps for the same verdicts. */
export function signedOutProviderCaps(caps: readonly string[], signedOut: ReadonlySet<NodeProvider>): string[] {
  const out = new Set<string>();
  for (const cap of caps) {
    const provider = providerLaneCap(cap);
    if (provider !== null && signedOut.has(provider)) out.add(cap);
  }
  return [...out].sort();
}

/**
 * Advertised caps that name a known agent CLI with no executable binary at
 * the allowlisted install locations — the explicit `--caps` honesty check.
 * A bare join's lanes come from sign-in probes that already required the
 * binary, so only a manual advertisement can claim a CLI this machine does
 * not have; codex and claude resolve through providerBinaryCandidates, the
 * community harness caps through the same presence probe as installedAgentClis,
 * and a provider-suffixed pack cap through the provider it executes. Caps
 * naming no agent CLI and no provider pack (build, gh, pack:shell-check,
 * omlx*, phm-*, custom names) are not checked — file presence says nothing
 * about them. A miss means "not at an allowlisted path", never proof the
 * operator cannot serve the lane another way, and a hit still says nothing
 * about sign-in. Sorted, deduped; file presence only.
 */
export function unverifiedCliCaps(caps: readonly string[], deps: ProviderBinaryDeps = {}): string[] {
  const executable = deps.executable ?? executableFile;
  const missing = new Set<string>();
  for (const cap of caps) {
    if (missing.has(cap)) continue;
    const provider = providerLaneCap(cap);
    if (provider !== null) {
      if (!providerBinaryCandidates(provider, deps).some(path => executable(path))) missing.add(cap);
      continue;
    }
    const candidate = COMMUNITY_CLI_CANDIDATES.find(c => c.cap === cap);
    if (candidate !== undefined && !communityCliPresent(candidate.bins, deps, executable)) {
      missing.add(cap);
    }
  }
  return [...missing].sort();
}
