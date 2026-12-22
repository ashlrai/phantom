/**
 * `ashlr mcp` command dispatcher.
 *
 * Subcommands:
 *   (default / "run")  — run the aggregation gateway on stdio
 *   "list"             — print discovered servers + per-server tool counts; --json
 *   "doctor"           — per-server health (starts? #tools?); --json; exit 1 if required servers down
 *   "install <target> [--config <path>]" — idempotently add "ashlr" gateway entry to a target config
 *
 * SAFETY: install NEVER targets real configs unless explicitly passed via --config or invoked
 * interactively with the real target paths. In tests, always pass --config to a temp file.
 */

import { readFileSync, writeFileSync, existsSync, copyFileSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join, dirname, delimiter, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

import type { McpRegistry, McpServerHealth } from '../core/types.js';
import { locusServerSpec } from '../core/integrations/locus.js';
import {
  GATEWAY_MCP_SERVER,
  LEGACY_GATEWAY_MCP_SERVER,
  isOwnGatewayEntry,
  legacyGatewayKeys,
} from '../core/integrations/gateway-entry.js';
import { companionExecutableCandidates, companionExecutableKind } from '../core/companion-inventory.js';

// ---------------------------------------------------------------------------
// ANSI helpers
// ---------------------------------------------------------------------------

import { pad, makeColors, isTty } from './ui.js';
import { redactArgs } from '../core/mcp-argv-safety.js';
import { cliErrorMessage, isCliDebug, shownToken, unknownSubcommandMessage, writeDebugStack } from './errors.js';
export { redactArgs } from '../core/mcp-argv-safety.js';

const { bold, dim, red, green, yellow, cyan, gray, magenta } = makeColors(isTty());

// ---------------------------------------------------------------------------
// Lazy imports — the gateway/registry modules depend on @modelcontextprotocol/sdk
// and must be dynamically imported so that non-gateway commands stay fast.
// ---------------------------------------------------------------------------

async function importRegistry() {
  return import('../core/mcp-registry.js');
}

async function importGateway() {
  return import('../core/mcp-gateway.js');
}

async function registerFleetTools(): Promise<void> {
  const { registerFleetNativeTools } = await import('../core/mcp-native-fleet.js');
  registerFleetNativeTools();
}

async function importToolsRegistry() {
  return import('../core/tools-registry.js');
}

// ---------------------------------------------------------------------------
// Redaction — env values MUST never be printed
// ---------------------------------------------------------------------------

function redactEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const result: Record<string, string> = {};
  for (const key of Object.keys(env)) {
    result[key] = '<set>';
  }
  return result;
}

// ---------------------------------------------------------------------------
// Resolve the absolute path to the bin/ashlr executable
// ---------------------------------------------------------------------------

function resolveAshlrBin(): string {
  // __filename is unavailable in ESM; resolve relative to this module file
  const thisFile = fileURLToPath(import.meta.url);
  // src/cli/mcp.ts  ->  two levels up = project root
  const projectRoot = resolve(dirname(thisFile), '..', '..');
  const binPath = join(projectRoot, 'bin', 'ashlr');
  return binPath;
}

// ---------------------------------------------------------------------------
// Default target config paths for `ashlr mcp install`
// ---------------------------------------------------------------------------

/** Shown when `mcp install` has no valid target. */
const MCP_INSTALL_USAGE = '`phm mcp install` needs a target: `claude` (Claude Code) or `ashlrcode`. '
  + 'Run `phm mcp install claude`, or add `--config <path>` to write a different file.';

const DEFAULT_TARGETS: Record<string, string> = {
  claude:     join(homedir(), '.claude.json'),
  ashlrcode:  join(homedir(), '.ashlrcode', 'settings.json'),
};

const FLEET_ENGINE_MCP_HOST = 'ashlr-fleet-engine';

function fleetEngineMcpIsolationEnabled(): boolean {
  return process.env['ASHLR_MCP_HOST'] === FLEET_ENGINE_MCP_HOST;
}

async function discoverRegistryForMcpHost(discoverMcpServers: () => Promise<McpRegistry>): Promise<McpRegistry> {
  // The sandboxed fleet's strict Claude MCP config launches only `ashlr mcp`.
  // That nested gateway must not re-scan the user's global/home MCP configs.
  if (fleetEngineMcpIsolationEnabled()) return { servers: [] };
  return discoverMcpServers();
}

// ---------------------------------------------------------------------------
// Subcommand: run (default)
// ---------------------------------------------------------------------------

async function cmdMcpRun(lazy = false): Promise<number> {
  // Pure stdio — log only to stderr, never stdout.
  // Overlap the three independent inputs — fleet-native tool registration
  // (the mcp-native import graph), the MCP SDK gateway module, and config
  // discovery — instead of paying each import graph serially before the
  // gateway can answer its first request.
  const registryP = (async () => {
    const { discoverMcpServersAsync } = await importRegistry();
    return discoverRegistryForMcpHost(discoverMcpServersAsync);
  })();
  const gatewayP = importGateway();
  try {
    const [registry, { startGateway }] = await Promise.all([registryP, gatewayP, registerFleetTools()]);
    process.stderr.write(`[ashlr mcp] starting gateway with ${registry.servers.length} discovered server(s)\n`);
    await startGateway(registry, undefined, { lazy });
    // The CLI dispatcher only sets exitCode; unrelated handles may still exist.
    setTimeout(() => process.exit(0), 100).unref();
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ashlr mcp] gateway error: ${msg}\n`);
    process.stderr.write(
      'Why: the gateway could not start, so editors that launch `phm mcp` get no tools.\n' +
      'Fix: run `phm mcp doctor` to find the failing server or config; if this install is incomplete or stale, `phm update` (source checkout: `npm ci && npm run build`).\n' +
      'For a stack trace, rerun with `phm --debug mcp`.\n',
    );
    writeDebugStack(err);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Subcommand: list
// ---------------------------------------------------------------------------

async function cmdMcpList(args: string[]): Promise<number> {
  const jsonMode = args.includes('--json');

  // Overlap the three independent inputs: fleet-tool registration (imports the
  // native registry), config discovery (reads the known MCP config paths —
  // ~/.claude.json alone is routinely several MB), and the ecosystem tool
  // probes. The probes go through the parallel, in-process-PATH variant —
  // serially spawning `which` + `--version` per binary was the slowest part of
  // this command.
  const [registry, toolsReg] = await Promise.all([
    (async () => {
      const { discoverMcpServersAsync } = await importRegistry();
      return discoverRegistryForMcpHost(discoverMcpServersAsync);
    })(),
    (async () => {
      const { getToolsRegistry } = await importToolsRegistry();
      return getToolsRegistry({ parallel: true, nativePath: true });
    })(),
    registerFleetTools(),
  ]);

  // M31: native ashlr tools served by the gateway itself (no probe needed).
  const { nativeToolDefs } = await import('../core/mcp-native.js');
  const native = nativeToolDefs();

  if (jsonMode) {
    // Redact env before serializing
    const safe = registry.servers.map(s => ({
      ...s,
      args: redactArgs(s.args),
      env: redactEnv(s.env),
    }));
    process.stdout.write(
      JSON.stringify(
        {
          servers: safe,
          tools: toolsReg,
          native: native.map(t => ({ name: t.name, safety: t.safety })),
        },
      ) + '\n',
    );
    return 0;
  }

  // Human output
  console.log('');
  console.log(bold('  ashlr mcp list') + gray(`  — ${registry.servers.length} discovered server(s) + ${native.length} native tool(s)`));
  console.log('');

  // Native (built-in) tools — always available, served by the gateway itself.
  console.log(bold('  Native (built-in)') + gray('  — served by `ashlr mcp` directly'));
  console.log('');
  {
    const nameW = Math.max(10, ...native.map(t => t.name.length));
    for (const t of native) {
      const safetyStr =
        t.safety === 'read' ? green(t.safety) : t.safety === 'append' ? yellow(t.safety) : magenta(t.safety);
      console.log(`  ${pad(cyan(t.name), nameW)}  ${pad(safetyStr, 10)}  ${dim(t.description.split('. ')[0] ?? '')}`);
    }
    console.log('');
  }

  if (registry.servers.length === 0) {
    console.log('  ' + dim('No MCP servers discovered.'));
    console.log('');
  } else {
    const nameW = Math.max(8, ...registry.servers.map(s => s.name.length));
    const srcW  = Math.max(8, ...registry.servers.map(s => s.source.length));
    const cmdW  = 36;

    console.log(
      `  ${bold(pad('Name', nameW))}  ${bold(pad('Source', srcW))}  ${bold(pad('Command', cmdW))}`
    );
    console.log(`  ${'─'.repeat(nameW)}  ${'─'.repeat(srcW)}  ${'─'.repeat(cmdW)}`);

    for (const srv of registry.servers) {
      const isAshlr   = srv.name === 'ashlr';
      const isPhantom = srv.name === 'phantom-secrets' || srv.name === 'phantom';
      const isLocus   = srv.name === 'locus';
      const nameStr   = isAshlr
        ? magenta(srv.name)
        : isPhantom || isLocus
          ? cyan(srv.name)
          : srv.name;

      const safeArgs = redactArgs(srv.args);
      const cmdStr = [srv.command, ...(safeArgs.length > 0 ? safeArgs : [])].join(' ');
      const cmdTrunc = cmdStr.length > cmdW ? cmdStr.slice(0, cmdW - 1) + '…' : cmdStr;
      const envCount = srv.env ? Object.keys(srv.env).length : 0;
      const envStr   = envCount > 0 ? gray(` +${envCount} env`) : '';

      console.log(
        `  ${pad(nameStr, nameW)}  ${pad(gray(srv.source), srcW)}  ${dim(cmdTrunc)}${envStr}`
      );
    }
    console.log('');
  }

  // Tools registry summary
  const installed = toolsReg.tools.filter(t => t.installed);
  console.log(bold('  Ecosystem tools') + gray(`  — ${installed.length}/${toolsReg.tools.length} installed`));
  console.log('');

  if (toolsReg.tools.length > 0) {
    const idW  = Math.max(8, ...toolsReg.tools.map(t => t.id.length));
    const verW = 12;

    console.log(`  ${bold(pad('Tool', idW))}  ${bold(pad('Version', verW))}  ${bold('Path')}`);
    console.log(`  ${'─'.repeat(idW)}  ${'─'.repeat(verW)}  ${'─'.repeat(40)}`);

    for (const tool of toolsReg.tools) {
      const nameStr = tool.installed ? green(tool.id) : dim(tool.id);
      const verStr  = tool.version ? cyan(tool.version) : dim('—');
      const pathStr = tool.path
        ? gray(tool.path.replace(homedir(), '~'))
        : dim('not found');
      console.log(`  ${pad(nameStr, idW)}  ${pad(verStr, verW)}  ${pathStr}`);
    }
    console.log('');
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Subcommand: doctor
// ---------------------------------------------------------------------------

async function cmdMcpDoctor(args: string[]): Promise<number> {
  await registerFleetTools();
  const jsonMode  = args.includes('--json');
  const timeoutMs = 8000;

  const { discoverMcpServersAsync } = await importRegistry();
  const {
    diagnoseMcpServers,
    hasRequiredMcpServerDown,
    REQUIRED_MCP_DOCTOR_SERVERS,
  } = await import('../core/mcp-doctor.js');

  const registry = await discoverRegistryForMcpHost(discoverMcpServersAsync);

  if (!jsonMode) {
    console.log('');
    console.log(bold('  ashlr mcp doctor') + gray(`  — checking ${registry.servers.length} server(s)`));
    console.log('');
  }

  // M31: native tools need no probe — they are in-process and always present.
  const { nativeToolDefs } = await import('../core/mcp-native.js');
  const nativeCount = nativeToolDefs().length;
  if (!jsonMode) {
    console.log(`  ${bold('native')}  ${green('ok')}      ${cyan(String(nativeCount))} built-in ashlr tool(s) (no probe needed)`);
    console.log('');
  }

  const diagnosed = await diagnoseMcpServers(registry.servers, timeoutMs, {
    onCheck: jsonMode
      ? undefined
      : (srv, selfGateway) => {
          process.stderr.write(
            selfGateway
              ? `  checking ${srv.name} (gateway launcher)…\n`
              : `  probing ${srv.name}…\n`,
          );
        },
  });
  const healths: McpServerHealth[] = diagnosed.map((entry) => entry.health);

  if (jsonMode) {
    process.stdout.write(JSON.stringify(healths) + '\n');
  } else if (diagnosed.length === 0) {
    console.log('  ' + dim('No MCP servers discovered.'));
    console.log('');
  } else {
    const nameW  = Math.max(8, ...healths.map(h => h.name.length));
    const statusW = 6;
    const toolW  = 7;

    console.log(
      `  ${bold(pad('Server', nameW))}  ${bold(pad('Status', statusW))}  ${bold(pad('#Tools', toolW))}  ${bold('Info')}`
    );
    console.log(`  ${'─'.repeat(nameW)}  ${'─'.repeat(statusW)}  ${'─'.repeat(toolW)}  ${'─'.repeat(40)}`);

    for (const entry of diagnosed) {
      const h = entry.health;
      const isRequired  = REQUIRED_MCP_DOCTOR_SERVERS.has(h.name);
      const statusStr   = h.ok ? green('ok') : (isRequired ? red('DOWN') : yellow('down'));
      const toolStr     = h.ok ? cyan(String(h.toolCount)) : dim('0');
      let infoStr: string;
      if (!h.ok) {
        infoStr = red(h.error ?? 'failed');
      } else if (entry.selfGateway) {
        const versionNote = entry.versionMismatch
          ? `v${entry.gatewayVersion}; current CLI v${entry.versionMismatch}`
          : entry.gatewayVersion
            ? `v${entry.gatewayVersion}; launcher verified`
            : 'launcher verified';
        infoStr = dim(`this gateway (${versionNote})`);
      } else {
        infoStr = dim(h.tools.slice(0, 3).join(', ') + (h.tools.length > 3 ? ` +${h.tools.length - 3} more` : ''));
      }

      console.log(
        `  ${pad(bold(h.name), nameW)}  ${pad(statusStr, statusW)}  ${pad(toolStr, toolW)}  ${infoStr}`
      );
    }
    console.log('');
  }

  // Exit 1 if any REQUIRED server is down
  const anyRequiredDown = hasRequiredMcpServerDown(healths);
  if (anyRequiredDown && !jsonMode) {
    console.log(red('  One or more required servers (ashlr-hub, ashlr, phantom-secrets, locus) are down.'));
    console.log('');
  }

  return anyRequiredDown ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Subcommand: install
// ---------------------------------------------------------------------------

/** Shape of an mcpServers map as found in a config file. */
type McpServersConfig = Record<string, {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}>;

/** Top-level config file shape (just what we care about). */
interface ConfigFileShape {
  mcpServers?: McpServersConfig;
  [key: string]: unknown;
}

/**
 * Sentinel thrown by parseConfigFile when a target file exists and is non-empty
 * but is NOT valid JSON. cmdMcpInstall MUST abort on this rather than treating
 * the file as {} — otherwise a deep-merge would clobber the user's real config
 * (every other key AND every other mcpServers entry) down to just our entry.
 */
class ConfigParseError extends Error {
  constructor(public readonly path: string) {
    super(`config is not valid JSON: ${path}`);
    this.name = 'ConfigParseError';
  }
}

/**
 * Parse a target config file.
 *   - absent or empty            → {} (a fresh config we may safely create)
 *   - present + valid JSON       → the parsed object
 *   - present + UNPARSEABLE JSON → throws ConfigParseError (caller aborts; we
 *     never derive a merged write from a file we failed to parse).
 */
function parseConfigFile(filePath: string): ConfigFileShape {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as ConfigFileShape;
  } catch {
    throw new ConfigParseError(filePath);
  }
}

async function cmdMcpInstall(args: string[]): Promise<number> {
  // Parse: install <target> [--config <path>]
  const positional = args.filter(a => !a.startsWith('--'));
  const target = positional[0];

  if (!target || (target !== 'claude' && target !== 'ashlrcode')) {
    console.error(red('error: ') + MCP_INSTALL_USAGE);
    return 2;
  }

  // --config override
  const configFlagIdx = args.indexOf('--config');
  const configPath = configFlagIdx !== -1 && args[configFlagIdx + 1]
    ? resolve(args[configFlagIdx + 1]!)
    : DEFAULT_TARGETS[target]!;

  const binPath = resolveAshlrBin();

  // The gateway entry we want to install
  const gatewayEntry = {
    command: binPath,
    args:    ['mcp'],
  };

  // ── Parse FIRST — abort on malformed input, before any write/backup ──────
  // A file that exists but is not valid JSON must be left byte-for-byte
  // unchanged. Parsing before backup/write guarantees we never destroy a real
  // config (or its .bak) because of a transient trailing comma / partial write.
  let existing: ConfigFileShape;
  try {
    existing = parseConfigFile(configPath);
  } catch (err) {
    if (err instanceof ConfigParseError) {
      console.error(
        red('error: ') +
        `refusing to write: ${err.path} is not valid JSON, so nothing was changed. ` +
        `Fix the JSON (or restore its .bak copy if one exists), or write to another file with ` +
        `\`phm mcp install ${target} --config <path>\`.`,
      );
      return 1;
    }
    throw err;
  }

  // ── Backup (only after a clean parse) ────────────────────────────────────
  if (existsSync(configPath)) {
    // Primary recovery slot: <config>.bak (documented; what users look for).
    const bakPath = configPath + '.bak';
    // If a .bak already exists that we did NOT create this run, snapshot it to a
    // timestamped sidecar first so a second run can't destroy an older backup.
    if (existsSync(bakPath)) {
      try {
        copyFileSync(bakPath, `${bakPath}.${Date.now()}`);
      } catch { /* best-effort — never block install on backup-of-backup */ }
    }
    copyFileSync(configPath, bakPath);
    console.log(dim(`  backed up: ${configPath} → ${bakPath}`));
  } else {
    // Ensure the parent directory exists
    const dir = dirname(configPath);
    mkdirSync(dir, { recursive: true });
  }

  // ── Idempotency check ────────────────────────────────────────────────────
  // Claude Code shares ~/.claude.json with `phm wire claude`, which registers
  // the gateway as "ashlr-hub" (the bare "ashlr" key also belongs to the
  // separate ashlr-plugin server). Use that same key so running both commands
  // leaves exactly one gateway entry, and migrate a legacy "ashlr" entry only
  // when it launches this product's own binary. ashlrcode keeps "ashlr".
  const serverKey = target === 'claude' ? GATEWAY_MCP_SERVER : LEGACY_GATEWAY_MCP_SERVER;
  const existingServers: McpServersConfig = existing.mcpServers ?? {};
  const legacyKeys = target === 'claude' ? legacyGatewayKeys(existingServers) : [];
  const existingEntry = existingServers[serverKey];
  // `phm wire claude` writes the same gateway with a bare PATH command; keep it.
  const wiredByPath =
    existingEntry !== undefined &&
    target === 'claude' &&
    isOwnGatewayEntry(existingEntry) &&
    !/[\\/]/.test(existingEntry.command);

  if (existingEntry) {
    const same =
      existingEntry.command === gatewayEntry.command &&
      JSON.stringify(existingEntry.args ?? []) === JSON.stringify(gatewayEntry.args);

    if ((same || wiredByPath) && legacyKeys.length === 0) {
      console.log(green('  ✓ already installed — no changes needed.'));
      console.log(dim(`    config: ${configPath}`));
      return 0;
    }

    if (target === 'claude' && !isOwnGatewayEntry(existingEntry)) {
      console.error(
        red('error: ') +
        `refusing to overwrite: "${serverKey}" in ${configPath} is not the Phantom gateway; ` +
        `rename or remove it, then re-run.`,
      );
      return 1;
    }

    if (!same && !wiredByPath) {
      console.log(yellow(`  ! existing "${serverKey}" entry differs — updating.`));
    }
  }

  // ── Deep merge: add/update the gateway key only, preserve all others ─────
  const keptServers: McpServersConfig = { ...existingServers };
  for (const key of legacyKeys) {
    delete keptServers[key];
    console.log(yellow(`  ! removed duplicate legacy "${key}" gateway entry (now "${serverKey}").`));
  }
  const writtenEntry = wiredByPath && existingEntry ? existingEntry : gatewayEntry;
  const merged: ConfigFileShape = {
    ...existing,
    mcpServers: {
      ...keptServers,
      [serverKey]: writtenEntry,
    },
  };

  writeFileSync(configPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');

  console.log('');
  console.log(green('  ✓ installed') + '  ashlr gateway → ' + cyan(configPath));
  console.log('');
  console.log(`  ${bold('entry added:')}`);
  console.log(`  ${gray('"mcpServers"')}: {`);
  console.log(`    ${gray(`"${serverKey}"`)}: {`);
  console.log(`      ${gray('"command"')}: ${cyan(`"${writtenEntry.command}"`)},`);
  console.log(`      ${gray('"args"')}: ${cyan(JSON.stringify(writtenEntry.args ?? []))}`);
  console.log(`    }`);
  console.log(`  }`);
  console.log('');
  console.log(dim(`  Point your agent at this config to get every discovered MCP tool.`));
  console.log('');

  return 0;
}


// ---------------------------------------------------------------------------
// Subcommand: ecosystem
// ---------------------------------------------------------------------------

/**
 * Canonical ecosystem MCP server definitions.
 * Each entry declares a well-known tool name, the binary to probe in PATH,
 * and the stable command + args to launch it as an MCP stdio server.
 *
 * Keep this list conservative: only add servers that are verifiably
 * installable and stable. Absent tools are skipped — never error.
 *
 * Naming note:
 *   - MCP config key for Phantom is `phantom-secrets` (discovery / REQUIRED_SERVERS
 *     health check in this CLI). Do not rename without a migration path.
 *   - Locus agent-report contract may say `phantom` (binary / plane name) —
 *     that is a different layer from the MCP server key.
 *   - Locus write path uses `locusServerSpec()` so env (LOCUS_HOME, LOCUS_CLIENT,
 *     LOCUS_NOTIFY) is always present — not command-only.
 *   - Lexicon and Stack ship Node/Bun launchers for MCP, which the
 *     native-executable rule refuses, so they are deliberately absent.
 */
interface EcosystemServer {
  name: string;         // Key used in mcpServers map
  probe: string;        // Executable to look for in PATH
  command: string;      // Launch command
  args: string[];       // Launch args
  label: string;        // Human display name
}

/** Shape written into ~/.ashlr/settings.json mcpServers. */
export type EcosystemMcpEntry = {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
};

const ECOSYSTEM_SERVERS: EcosystemServer[] = [
  {
    // MCP config key stays `phantom-secrets` (not `phantom`) — gateway + doctor match this name.
    name: 'phantom-secrets',
    probe: 'phantom',
    command: 'phantom',
    args: ['mcp', 'serve'],
    label: 'Phantom Secrets (phantom-mcp)',
  },
  {
    // Identity plane — multiplexor only; never ambient provider MCPs.
    // Env is filled at write time via locusServerSpec() (LOCUS_HOME / LOCUS_CLIENT).
    name: 'locus',
    probe: 'locus-mcp',
    command: 'locus-mcp',
    args: [],
    label: 'Locus (identity plane)',
  },
  {
    // Optional Markdown viewer: a native Rust stdio server, so the native-only
    // launcher rule admits it. Not in REQUIRED_SERVERS; `mcp doctor` stays green without it.
    name: 'ashlr-md',
    probe: 'mdopener-mcp',
    command: 'mdopener-mcp',
    args: [],
    label: 'Ashlr MD (mdopener-mcp)',
  },
];

/**
 * True when a stored locus entry already has the identity env keys we require.
 * Incomplete (command-only) entries should be upgraded on --write.
 */
function locusEntryHasRequiredEnv(
  entry: { env?: Record<string, string> } | undefined,
): boolean {
  const env = entry?.env;
  if (!env) return false;
  return Boolean(env['LOCUS_HOME']?.trim() && env['LOCUS_CLIENT']?.trim());
}

/**
 * Build the mcpServers entry for an ecosystem server.
 * Locus always goes through locusServerSpec so LOCUS_HOME / LOCUS_CLIENT are set.
 */
export function buildEcosystemMcpEntry(srv: EcosystemMcpEntry): {
  command: string;
  args: string[];
  env?: Record<string, string>;
} {
  if (srv.name === 'locus') {
    const spec = locusServerSpec({
      client: 'ashlr-hub',
      command: srv.command || undefined,
      locusHome: srv.env?.['LOCUS_HOME'],
      sessionId: srv.env?.['LOCUS_SESSION_ID'],
    });
    return {
      command: spec.command,
      args: spec.args ?? [],
      env: spec.env,
    };
  }
  return {
    command: srv.command,
    args: srv.args,
    ...(srv.env && Object.keys(srv.env).length > 0 ? { env: srv.env } : {}),
  };
}

/** Shape of ~/.ashlr/settings.json for MCP purposes. */
interface AshlrSettingsShape {
  mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>;
  [key: string]: unknown;
}

/** Path to the hub settings file that the gateway also scans. */
function ashlrSettingsPath(): string {
  return join(homedir(), '.ashlr', 'settings.json');
}

function settingsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const SETTINGS_REFUSAL = 'Cannot read existing MCP settings in ~/.ashlr/settings.json safely: the file must be a JSON object whose mcpServers entries are objects. '
  + 'No settings were changed. Fix the file, or move it aside with '
  + '`mv ~/.ashlr/settings.json ~/.ashlr/settings.json.bad`, then re-run `phm mcp ecosystem`.';


/** Missing settings permit first setup; unreadable or malformed existing bytes never do. */
function loadAshlrSettings(settingsPath?: string): AshlrSettingsShape {
  const p = settingsPath ?? ashlrSettingsPath();
  try { lstatSync(p); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(SETTINGS_REFUSAL);
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'));
    if (!settingsObject(parsed)) throw new Error(SETTINGS_REFUSAL);
    const servers = parsed['mcpServers'];
    if (servers !== undefined) {
      if (!settingsObject(servers)) throw new Error(SETTINGS_REFUSAL);
      for (const entry of Object.values(servers)) {
        if (!settingsObject(entry)) throw new Error(SETTINGS_REFUSAL);
        const env = entry['env'];
        if (env !== undefined && (!settingsObject(env) || Object.values(env).some(value => typeof value !== 'string'))) {
          throw new Error(SETTINGS_REFUSAL);
        }
      }
    }
    return parsed as AshlrSettingsShape;
  } catch { throw new Error(SETTINGS_REFUSAL); }
}

/**
 * Merge detected ecosystem servers into ~/.ashlr/settings.json.
 * - Never clobbers unrelated keys.
 * - Skips servers already present (by name) — idempotent, except locus
 *   incomplete entries (command-only / missing LOCUS_HOME|LOCUS_CLIENT) which
 *   are upgraded via locusServerSpec.
 * - Creates the file + parent dir if absent.
 * Returns the names of servers actually written or upgraded.
 */
export function mergeEcosystemServers(
  detected: EcosystemMcpEntry[],
  settingsPath: string,
): string[] {
  const existing = loadAshlrSettings(settingsPath);
  const existingServers = existing.mcpServers ?? {};

  const added: string[] = [];
  const mergedServers: AshlrSettingsShape['mcpServers'] = { ...existingServers };

  for (const srv of detected) {
    const entry = buildEcosystemMcpEntry(srv);
    const prev = mergedServers[srv.name];

    if (prev) {
      // Upgrade incomplete locus (command-only) so env is present.
      if (srv.name === 'locus' && !locusEntryHasRequiredEnv(prev)) {
        mergedServers[srv.name] = entry;
        added.push(srv.name);
      }
      continue; // already present with good shape — skip
    }

    mergedServers[srv.name] = entry;
    added.push(srv.name);
  }

  const merged: AshlrSettingsShape = {
    ...existing,
    mcpServers: mergedServers,
  };

  const dir = dirname(settingsPath);
  mkdirSync(dir, { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  return added;
}

/**
 * Why a PATH candidate was not registered, and what to do. Phantom Secrets and
 * Locus ship as native binaries, so only a native executable is the reviewed
 * product: a bootstrap launcher downloads or installs code on first run, and a
 * Node script is not the release binary. Neither is ever run or registered.
 */
function ecosystemRefusalDetail(
  srv: EcosystemServer,
  candidates: string[],
  kind: 'ambiguous' | 'script' | 'bootstrap' | 'unknown',
): string {
  if (kind === 'ambiguous') {
    return `${candidates.length} different ${srv.probe} executables on PATH (${candidates.join(', ')}); ashlr will not guess. Leave exactly one native binary on PATH, then re-run \`ashlr mcp ecosystem\`.`;
  }
  const what = kind === 'bootstrap'
    ? 'is a bootstrap launcher that downloads or installs code on first run, so it is never executed or registered'
    : kind === 'script'
      ? `is a Node script, not the native ${srv.probe} binary; only native executables are registered`
      : 'is not a recognized native executable; only native executables are registered';
  return `${candidates[0]!} ${what}. Install the native ${srv.probe} binary, make it the only ${srv.probe} on PATH, then re-run \`ashlr mcp ecosystem\`.`;
}

async function cmdMcpEcosystem(args: string[]): Promise<number> {
  const writeMode = args.includes('--write');
  const json = args.includes('--json');
  const settingsPath = ashlrSettingsPath();

  if (!json) {
    console.log('');
    console.log(bold('  ashlr mcp ecosystem') + gray('  — unified MCP surface (M66)'));
    console.log('');
  }

  // Detect which ecosystem servers are available in PATH.
  const detected: Array<EcosystemServer & { resolvedBin: string }> = [];
  const missing: EcosystemServer[] = [];
  const refused: Array<{ server: EcosystemServer; reason: 'ambiguous' | 'unsupported-launcher'; detail: string }> = [];
  const directories = (process.env['PATH'] ?? '').split(delimiter).filter(isAbsolute);

  for (const srv of ECOSYSTEM_SERVERS) {
    const candidates = companionExecutableCandidates(srv.probe, directories);
    if (candidates.length === 0) missing.push(srv);
    else if (candidates.length > 1) {
      refused.push({ server: srv, reason: 'ambiguous', detail: ecosystemRefusalDetail(srv, candidates, 'ambiguous') });
    } else {
      const kind = companionExecutableKind(candidates[0]!);
      if (kind !== 'native') {
        refused.push({ server: srv, reason: 'unsupported-launcher', detail: ecosystemRefusalDetail(srv, candidates, kind) });
      } else detected.push({ ...srv, resolvedBin: candidates[0]! });
    }
  }

  // Load current settings to check registration state.
  let currentSettings: AshlrSettingsShape;
  try { currentSettings = loadAshlrSettings(settingsPath); }
  catch {
    if (json) writeEcosystemJson({ ok: false, error: SETTINGS_REFUSAL, settingsPath });
    else console.log(red('  ' + SETTINGS_REFUSAL));
    return 1;
  }
  const currentServers = currentSettings.mcpServers ?? {};

  if (json) {
    return ecosystemJson({ writeMode, settingsPath, detected, missing, refused, currentServers });
  }

  // Print detected servers.
  if (detected.length === 0) {
    console.log('  ' + dim('No ecosystem MCP servers found in PATH.'));
  } else {
    const nameW = Math.max(10, ...detected.map(s => s.label.length));
    console.log(bold('  Available:'));
    console.log('');
    for (const srv of detected) {
      const isRegistered = Boolean(currentServers[srv.name]);
      const regStr = isRegistered ? green('registered') : yellow('not registered');
      const cmdStr = dim([srv.resolvedBin, ...srv.args].join(' '));
      console.log(
        '    ' + cyan(pad(srv.label, nameW)) +
        '  ' + regStr +
        '  ' + gray(srv.resolvedBin) +
        '\n    ' + ' '.repeat(nameW + 4) + cmdStr
      );
      console.log('');
    }
  }

  // Print absent servers.
  if (missing.length > 0) {
    console.log(bold('  Not installed (skipped):'));
    for (const srv of missing) {
      console.log('    ' + dim(srv.label) + gray('  — ' + srv.probe + ' not found in PATH'));
    }
    console.log('');
  }

  if (refused.length > 0) {
    console.log(bold('  Not selected (skipped):'));
    for (const { server, reason, detail } of refused) {
      console.log('    ' + dim(server.label) + gray(` — ${reason}: ${detail}`));
    }
    console.log('');
  }

  if (!writeMode) {
    console.log(
      dim('  Run ') + cyan('ashlr mcp ecosystem --write') +
      dim(' to register available servers into ~/.ashlr/settings.json.')
    );
    console.log(dim('  The gateway then aggregates them automatically on next start.'));
    console.log('');
    return 0;
  }

  // --write: merge detected servers into ~/.ashlr/settings.json.
  if (detected.length === 0) {
    console.log(yellow('  Nothing to register — no ecosystem servers found in PATH.'));
    console.log('');
    return 0;
  }

  let added: string[];
  try {
    added = mergeEcosystemServers(
      detected.map(s => ({ name: s.name, command: s.resolvedBin, args: s.args })),
      settingsPath,
    );
  } catch (error) {
    console.log(red('  ' + (error instanceof Error && error.message === SETTINGS_REFUSAL
      ? SETTINGS_REFUSAL : 'MCP registration failed; inspect the settings file before retrying.')));
    return 1;
  }

  if (added.length === 0) {
    console.log(green('  ✓ All available servers already registered — no changes.'));
  } else {
    console.log(green('  ✓ Registered ' + String(added.length) + ' server(s) into ' + settingsPath));
    for (const name of added) {
      console.log('    ' + cyan('+ ' + name));
    }
    console.log('');
    console.log(
      dim('  Agents pointed at ') + cyan('ashlr mcp') +
      dim(' now get all registered ecosystem tools automatically.')
    );
  }
  console.log('');

  return 0;
}

function writeEcosystemJson(payload: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

/**
 * `ashlr mcp ecosystem --json [--write]`: the same detection + registration
 * facts as the human view, as exactly one JSON object on stdout.
 */
function ecosystemJson(input: {
  writeMode: boolean;
  settingsPath: string;
  detected: Array<EcosystemServer & { resolvedBin: string }>;
  missing: EcosystemServer[];
  refused: Array<{ server: EcosystemServer; reason: 'ambiguous' | 'unsupported-launcher' }>;
  currentServers: NonNullable<AshlrSettingsShape['mcpServers']>;
}): number {
  const { writeMode, settingsPath, detected, missing, refused, currentServers } = input;
  const base = {
    settingsPath,
    write: writeMode,
    available: detected.map((srv) => ({
      name: srv.name,
      label: srv.label,
      probe: srv.probe,
      command: srv.resolvedBin,
      args: srv.args,
      registered: Boolean(currentServers[srv.name]),
    })),
    missing: missing.map((srv) => ({ name: srv.name, label: srv.label, probe: srv.probe })),
    refused: refused.map(({ server, reason }) => ({
      name: server.name,
      label: server.label,
      probe: server.probe,
      reason,
    })),
  };
  if (!writeMode || detected.length === 0) {
    writeEcosystemJson({ ok: true, ...base, added: [] });
    return 0;
  }
  try {
    const added = mergeEcosystemServers(
      detected.map(s => ({ name: s.name, command: s.resolvedBin, args: s.args })),
      settingsPath,
    );
    writeEcosystemJson({ ok: true, ...base, added });
    return 0;
  } catch (error) {
    writeEcosystemJson({
      ok: false,
      ...base,
      error: error instanceof Error && error.message === SETTINGS_REFUSAL
        ? SETTINGS_REFUSAL : 'MCP registration failed; inspect the settings file before retrying.',
    });
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function printHelp(): void {
  console.log('');
  console.log(bold('  ashlr mcp') + dim(' — MCP aggregation gateway'));
  console.log('');
  console.log('  ' + bold('Subcommands:'));
  console.log('');

  const cmds: [string, string][] = [
    ['(default)',                       'Run the aggregation gateway on stdio. Point any agent here.'],
    ['run --lazy',                      'Defer downstream startup, including cold discovery, until a tool call.'],
    ['fleet',                           'Read-only fleet MCP on stdio — the phantom-fleet catalog (agent bus/comms, seats, fleet health); `phm mcp fleet --help` prints every advertised tool; no companion probes.'],
    ['context',                         'Read-only context-pack MCP on stdio (node_context_pack; caller supplies records; unread P0/P1 bus notices for the node join best-effort).'],
    ['docs',                            'Read-only docs MCP on stdio (search, list_pages, get_page over the shipped Markdown docs; no network).'],
    ['list [--json]',                   'Print discovered servers + ecosystem tools summary.'],
    ['doctor [--json]',                 'Check each server; exit 1 if required servers (ashlr-hub/ashlr/phantom-secrets/locus) are down.'],
    ['install <claude|ashlrcode>',      'Idempotently add the ashlr gateway to a target config (backs up first).'],
    ['install <target> --config <path>', 'Install to a specific config path (use in tests to avoid real configs).'],
    ['ecosystem [--json]',               'Detect installed ecosystem MCP servers + show registration status.'],
    ['ecosystem --write [--json]',       'Register detected servers into ~/.ashlr/settings.json (idempotent).'],
  ];

  const cmdW = Math.max(...cmds.map(([c]) => c.length));
  for (const [cmd, desc] of cmds) {
    console.log(`    ${cyan(pad(cmd, cmdW))}  ${desc}`);
  }

  console.log('');
  console.log('  ' + bold('Examples:'));
  console.log('');
  console.log(`    ${dim('# Run as MCP server (stdio)')}`)
  console.log(`    ashlr mcp`);
  console.log('');
  console.log(`    ${dim('# Read-only fleet server for any MCP client: command "phm", args ["mcp", "fleet"]')}`);
  console.log('    phm mcp fleet');
  console.log('');
  console.log(`    ${dim('# Read-only context-pack server for any MCP client: command "phm", args ["mcp", "context"]')}`);
  console.log('    phm mcp context');
  console.log('');
  console.log(`    ${dim('# List what would be aggregated')}`);
  console.log(`    ashlr mcp list`);
  console.log('');
  console.log(`    ${dim('# Health-check all downstream servers')}`);
  console.log(`    ashlr mcp doctor`);
  console.log('');
  console.log(`    ${dim('# Install gateway into Claude config (backs up ~/.claude.json first)')}`);
  console.log(`    ashlr mcp install claude`);
  console.log('');
  console.log(`    ${dim('# Install into a temp file for testing')}`);
  console.log(`    ashlr mcp install claude --config /tmp/test-claude.json`);
  console.log('');
}

// ---------------------------------------------------------------------------
// Main dispatcher
// ---------------------------------------------------------------------------

/**
 * `ashlr mcp` command dispatcher. Subcommands (args[0]):
 *   - (default / "run"): run the aggregation gateway on stdio
 *       (discoverMcpServers -> startGateway).
 *   - "list":   print the registry + per-server tool counts (env values redacted).
 *   - "doctor": per-server health (starts? #tools?) via probeServer.
 *   - "install <claude|ashlrcode> [--config <path>]": idempotently add the ashlr
 *       gateway to a target mcpServers config. BACK UP the file first; merge,
 *       don't clobber. NEVER target the real configs during verify — only a TEMP
 *       path passed via --config.
 * Returns a process exit code (0 = success).
 */
export async function cmdMcp(args: string[]): Promise<number> {
  const sub = args[0];

  // Help shortcircuit
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    return 0;
  }

  // `mcp <verb> --help` prints usage and never runs the verb: `mcp run --help`
  // used to start the stdio gateway, `mcp list --help` scanned the registry,
  // and `mcp ecosystem --write --help` would have merged servers into
  // ~/.ashlr/settings.json.
  if (sub !== 'fleet' && sub !== 'context' && sub !== 'docs' && (args.slice(1).includes('--help') || args.slice(1).includes('-h'))) {
    printHelp();
    return 0;
  }

  if (sub === 'fleet') {
    if (args.length === 2 && (args[1] === '--help' || args[1] === '-h')) {
      try {
        const { listFleetToolNames } = await import('../mcp/fleet-server.js');
        const names = await listFleetToolNames();
        console.log(`Usage: phm mcp fleet\nRead-only stdio MCP (phantom-fleet): ${names.length} tools, all read-only — no companion probes, no caller paths, no writes. tools/list is the authoritative per-tool contract (descriptions and input schemas).\n\nTools: ${names.join(', ')}`);
      } catch {
        console.log('Usage: phm mcp fleet\nRead-only stdio MCP serving the phantom-fleet tool catalog; tools/list over the MCP handshake is the authoritative inventory.');
      }
      return 0;
    }
    if (args.length !== 1) {
      return refuseServerArgs('fleet', args.slice(1));
    }
    try {
      const { startFleetServer } = await import('../mcp/fleet-server.js');
      await startFleetServer();
      return 0;
    } catch (error) {
      return reportServerUnavailable('fleet', error);
    }
  }

  if (sub === 'context') {
    if (args.length === 2 && (args[1] === '--help' || args[1] === '-h')) {
      console.log('Usage: phm mcp context\nRead-only stdio MCP: node_context_pack {node, tasks, outputs, byteBudget}; unread P0/P1 bus notices for the node join best-effort.');
      return 0;
    }
    if (args.length !== 1) {
      return refuseServerArgs('context', args.slice(1));
    }
    try {
      const { startContextServer } = await import('../mcp/context-server.js');
      await startContextServer();
      return 0;
    } catch (error) {
      return reportServerUnavailable('context', error);
    }
  }

  if (sub === 'docs') {
    if (args.length === 2 && (args[1] === '--help' || args[1] === '-h')) {
      console.log('Usage: phm mcp docs\nRead-only stdio MCP over the Markdown docs: search {query, limit?: 1..50}, list_pages {prefix?}, get_page {slug}.');
      return 0;
    }
    if (args.length !== 1) {
      return refuseServerArgs('docs', args.slice(1));
    }
    try {
      const { startDocsServer } = await import('../mcp/docs-server.js');
      await startDocsServer();
      return 0;
    } catch (error) {
      return reportServerUnavailable('docs', error);
    }
  }

  // Default / explicit "run"
  if (!sub || sub === 'run' || sub === '--lazy') {
    const flags = sub === 'run' ? args.slice(1) : args;
    if (flags.some(flag => flag !== '--lazy') || flags.length > 1) {
      const unknown = flags.find(flag => flag !== '--lazy');
      const reason = unknown === undefined ? '--lazy was given more than once' : `${shownToken(unknown)} is not an option of \`phm mcp${sub === 'run' ? ' run' : ''}\``;
      process.stderr.write(
        'Usage: phm mcp [run] [--lazy]\n' +
        `Why: ${reason}; the gateway accepts only one optional --lazy flag.\n` +
        'Fix: start it as `phm mcp` (or `phm mcp --lazy` to load server tools on first use); `phm mcp --help` lists the other subcommands.\n',
      );
      return 2;
    }
    return cmdMcpRun(flags.includes('--lazy'));
  }

  if (sub === 'list') {
    return cmdMcpList(args.slice(1));
  }

  if (sub === 'doctor') {
    return cmdMcpDoctor(args.slice(1));
  }

  if (sub === 'install') {
    return cmdMcpInstall(args.slice(1));
  }

  if (sub === 'ecosystem') {
    return cmdMcpEcosystem(args.slice(1));
  }

  // Unknown subcommand
  console.error(red('error: ') + unknownSubcommandMessage('mcp', sub));
  return 2;
}

/**
 * The stdio server verbs (`fleet`, `context`, `docs`) take no arguments. The
 * bare usage line stays its own write (callers and tests match it); the
 * second names what was refused and how to start the server.
 */
function refuseServerArgs(verb: string, extra: readonly string[]): number {
  process.stderr.write(`Usage: phm mcp ${verb}\n`);
  process.stderr.write(
    `Why: \`phm mcp ${verb}\` takes no arguments, got: ${extra.map(shownToken).join(' ')}.\n` +
    `Fix: start it as \`phm mcp ${verb}\` (editors launch it as a stdio MCP server); \`phm mcp ${verb} --help\` describes what it serves.\n`,
  );
  return 2;
}

/**
 * A stdio server that failed to load or start. The source exception stays out
 * of the default output (it lands in editor logs and can carry private
 * detail); `phm --debug mcp <verb>` prints it with the stack.
 */
function reportServerUnavailable(verb: string, error: unknown): number {
  process.stderr.write(`[phm mcp ${verb}] server unavailable\n`);
  process.stderr.write(
    `Why: the ${verb} MCP server could not load or start, so editors that launch \`phm mcp ${verb}\` get no tools.\n` +
    'Fix: if this install is incomplete or stale, run `phm update` (source checkout: `npm ci && npm run build`), then restart the editor session.\n' +
    `For the cause and a stack trace, rerun with \`phm --debug mcp ${verb}\`.\n`,
  );
  if (isCliDebug()) {
    process.stderr.write(`cause: ${cliErrorMessage(error)}\n`);
    writeDebugStack(error);
  }
  return 1;
}
