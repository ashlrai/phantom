import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/** Provider lanes a node may advertise from a native CLI sign-in. */
export const NODE_PROVIDERS = ['codex', 'claude'] as const;
export type NodeProvider = typeof NODE_PROVIDERS[number];
export type ProviderBinaries = Partial<Record<NodeProvider, string>>;

export interface ProviderBinaryDeps {
  home?: string;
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

/** Cap names of the community agent CLIs installed on this machine, sorted.
 * File presence at allowlisted paths only: no CLI is executed, no sign-in is
 * checked and no credential is read — a hit means "installed", never "ready". */
export function installedAgentClis(deps: ProviderBinaryDeps = {}): string[] {
  const executable = deps.executable ?? executableFile;
  const found: string[] = [];
  for (const { cap, bins } of COMMUNITY_CLI_CANDIDATES) {
    if (bins.some(bin => installedBinaryCandidates(bin, deps).some(path => executable(path)))) found.push(cap);
  }
  return found;
}

/**
 * Advertised caps that name a known agent CLI with no binary Phantom can
 * back — the explicit `--caps` honesty check. A bare join's lanes come from
 * sign-in probes that already required the binary, so only a manual
 * advertisement can claim a CLI this machine cannot serve; codex and claude
 * resolve through providerBinaryCandidates — the exec allowlist the runner
 * and pack spawns use — while the community harness caps resolve through
 * installedBinaryCandidates, the wider presence allowlist, because Phantom
 * never spawns those CLIs itself. Caps naming no agent CLI (build, gh,
 * pack:*, omlx*, phm-*, custom names) are not checked — file presence says
 * nothing about them. A miss means "not at an allowlisted path", never proof
 * the operator cannot serve the lane another way, and a hit still says
 * nothing about sign-in. Sorted, deduped; file presence only.
 */
export function unverifiedCliCaps(caps: readonly string[], deps: ProviderBinaryDeps = {}): string[] {
  const executable = deps.executable ?? executableFile;
  const missing = new Set<string>();
  for (const cap of caps) {
    if (missing.has(cap)) continue;
    if (isNodeProvider(cap)) {
      // Provider caps gate lanes Phantom itself spawns — the sign-in probe,
      // the runner's providerBinaries receipt and the codex-file pack all go
      // through resolveProviderBinary with shell:false. "Verified" here means
      // a binary the exec allowlist can actually run, so a Windows `.cmd`
      // shim — installed, but unspawnable — still warns: jobs requiring the
      // cap would route here and cannot run.
      if (!providerBinaryCandidates(cap, deps).some(path => executable(path))) missing.add(cap);
      continue;
    }
    const candidate = COMMUNITY_CLI_CANDIDATES.find(c => c.cap === cap);
    // Community caps are routing tags Phantom never spawns — the node's own
    // agent runs the harness — so the honest check is install presence at
    // the full allowlist, Windows PATHEXT spellings included.
    if (candidate !== undefined &&
        !candidate.bins.some(bin => installedBinaryCandidates(bin, deps).some(path => executable(path)))) {
      missing.add(cap);
    }
  }
  return [...missing].sort();
}
