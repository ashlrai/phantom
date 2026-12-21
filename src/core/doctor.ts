/**
 * core/doctor.ts — one-glance health check for the Phantom workbench.
 *
 * `runDoctor` probes all configured integrations and returns a typed
 * DoctorReport. It NEVER throws — a failed probe becomes a 'fail' DoctorCheck.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, delimiter } from 'node:path';
import { execFile } from 'node:child_process';
import type { AshlrConfig, DoctorCheck, DoctorCheckStatus, DoctorReport, McpRegistry, ToolsRegistry } from './types.js';
import { loadConfig } from './config.js';
import { getPhantomStatus } from './phantom.js';
import type { readTempWorktreeStorage } from './inbox/temp-worktree-reaper.js';
import { runPhantomPreflight, type PreflightRunner } from './run/phantom-preflight.js';
import { probeLocalInference, type ProbeFetch } from './run/local-inference-probe.js';
import {
  extractLocusConfigFirm,
  locusAgentReport,
  locusAgentReportAsync,
  locusAvailable,
  locusAvailableAsync,
  resolveLocusEnforceMode,
  type LocusProbeResult,
} from './integrations/locus.js';
import { companionExecutableState } from './companion-inventory.js';
// H7 — 5 NEW read-only probes share the SAME read-only readiness facets that
// `ashlr preflight` uses, from the shared readiness module (single source of
// truth; no drift). See docs/contracts/CONTRACT-H7.md (BUILD ITEM 2). These
// helpers MUTATE NOTHING (the lone write is checkAshlrWriteable's self-cleaning
// sentinel under ~/.ashlr). Imported so doctor + preflight never diverge.
import {
  readEnrollmentState,
  readDaemonHealth,
  readKillState,
  checkAshlrWriteable,
  readSandboxHealth,
  readGitLockHealth,
  SANDBOX_ORPHAN_WARN_THRESHOLD,
} from './readiness.js';
import { checkIngestDrift, INGEST_MISSING, type IngestDriftReport } from './fleet/ingest-drift.js';
import { describeStaleGitLocks } from './sandbox/stale-git-locks.js';
import { evalBudget } from './observability/budget-alert.js';
import { findDoctorExecutable } from '../doctor/executable.js';
import { pathCopiesReady, type PathCopy } from './authority/signer-daemon.js';
import { NODE_RUNTIME_MIN, nodeRuntimeSupported } from './util/node-runtime.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function check(
  id: string,
  label: string,
  status: DoctorCheckStatus,
  detail: string,
  fix?: string,
): DoctorCheck {
  const c: DoctorCheck = { id, label, status, detail };
  if (fix !== undefined) c.fix = fix;
  return c;
}

async function checkCodexResetBank(): Promise<DoctorCheck | null> {
  try {
    const [{ readBankedResets, codexResetBankUpgradeHint }, { defaultResourceLiveRunsDir }] = await Promise.all([
      import('./usage/resource-live/banked-resets.js'), import('./usage/resource-live/feed.js'),
    ]);
    const { unknown_reason } = await readBankedResets(defaultResourceLiveRunsDir(), Date.now());
    return unknown_reason ? check('codex-reset-bank', 'Codex reset bank', 'warn', unknown_reason,
      codexResetBankUpgradeHint(unknown_reason)) : null;
  } catch { return null; }
}

/** Keep process startup off the critical path shared with network probes. */
function runCmd(cmd: string, args: string[]): Promise<string | null> {
  return new Promise(resolve => {
    try {
      const child = execFile(cmd, args, {
        encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
      child.stdin?.end();
    } catch { resolve(null); }
  });
}

// ---------------------------------------------------------------------------
// M33: plugin-layer probe (read-only; manifests + integrity pins only)
// ---------------------------------------------------------------------------

async function checkPlugins(cfg: AshlrConfig): Promise<DoctorCheck> {
  try {
    const enabled = cfg.plugins?.enabled ?? [];
    if (enabled.length === 0) {
      return check('plugins', 'Plugins', 'pass', 'none enabled (default-off)');
    }

    const { discoverPlugins } = await import('./plugins/registry.js');
    const { hashEntry } = await import('./plugins/integrity.js');
    const found = discoverPlugins();
    const problems: string[] = [];
    for (const name of enabled) {
      const p = found.find((f) => f.manifest?.name === name);
      if (!p) {
        problems.push(`${name}: enabled but missing under ~/.ashlr/plugins/`);
        continue;
      }
      if (!p.ok || !p.manifest) {
        problems.push(`${name}: invalid manifest (${p.reason ?? 'unknown'})`);
        continue;
      }
      const pin = cfg.plugins?.integrity?.[name];
      const live = hashEntry(join(p.dir, p.manifest.entry));
      if (!pin) problems.push(`${name}: no integrity pin — re-run \`ashlr plugins enable ${name}\``);
      else if (live !== pin) problems.push(`${name}: entry file changed since enable (integrity mismatch)`);
    }

    if (problems.length > 0) {
      return check(
        'plugins', 'Plugins', 'warn',
        problems.join('; '),
        'Fix or re-enable the listed plugins (`ashlr plugins enable <name>`), or disable them.',
      );
    }
    return check('plugins', 'Plugins', 'pass', `${enabled.length} enabled, all pins verified`);
  } catch {
    return check('plugins', 'Plugins', 'pass', 'plugin layer not built — skipped');
  }
}

// ---------------------------------------------------------------------------
// Dynamic import helpers for M3 modules — gracefully no-ops if not built yet
// ---------------------------------------------------------------------------

/**
 * Attempt to load discoverMcpServers from mcp-registry.
 * Returns null if the module is unavailable (not yet built).
 */
async function tryDiscoverMcpServers(): Promise<McpRegistry | null> {
  try {
    // Dynamic import so doctor.ts compiles and runs even before mcp-registry is built.
    const mod = await import('./mcp-registry.js') as { discoverMcpServers: () => McpRegistry };
    return mod.discoverMcpServers();
  } catch {
    return null;
  }
}

/**
 * Attempt to load getToolsRegistry from tools-registry.
 * Returns null if the module is unavailable (not yet built).
 */
async function tryGetToolsRegistry(): Promise<ToolsRegistry | null> {
  try {
    const mod = await import('./tools-registry.js');
    return await mod.getToolsRegistry({ parallel: true, nativePath: true });
  } catch {
    return null;
  }
}

/**
 * Attempt to run the pool CLI version checks. Returns null when the module is
 * unavailable (not yet built); the resource-pool import graph is heavy enough
 * that it stays out of doctor's static imports like every other optional probe.
 */
async function tryCheckPoolCliVersions(): Promise<DoctorCheck[] | null> {
  try {
    const mod = await import('./resources/pool-cli-doctor.js') as {
      checkPoolCliVersions: () => Promise<DoctorCheck[]>;
    };
    return await mod.checkPoolCliVersions();
  } catch {
    return null;
  }
}

/**
 * Attempt to build a rollup via the M5 observability module for the budget
 * window configured in cfg (default '7d'). Returns null when the module is
 * not yet built or if any error occurs — caller must degrade gracefully.
 */
async function tryGetBudgetAlert(
  cfg: AshlrConfig,
): Promise<import('./types.js').BudgetAlert | null> {
  try {
    const win: '1d' | '7d' | '30d' = cfg.telemetry?.budgetWindow ?? '7d';
    // With no cap, the diagnosis depends only on current config. Avoid
    // scanning usage/history whose totals cannot affect that diagnosis.
    if (cfg.telemetry?.budgetUsd == null && cfg.telemetry?.budgetTokens == null) {
      return evalBudget({ spentUsd: 0, spentTokens: 0 }, cfg, win);
    }
    // Literal specifiers throughout this file: the Bun-compiled binary bundles
    // only what it can see, and a variable specifier always misses there (the
    // section silently came back empty). Every module these load now exists.
    const mod = await import('./observability/rollup.js');
    return (await mod.buildRollupAsync(win, cfg)).budget;
  } catch {
    return null;
  }
}


/**
 * Attempt to call evalGovernance from the M19 governance module.
 * Returns null if the module is unavailable (not yet built) or throws.
 * NEVER returns PAT values — only the GovernanceStatus metadata shape.
 */
async function tryEvalGovernance(
  cfg: AshlrConfig,
): Promise<import('./types.js').GovernanceStatus | null> {
  try {
    if (cfg.telemetry?.budgetUsd == null) {
      return { level: 'ok', spentUsd: 0, capUsd: null,
        window: cfg.telemetry?.budgetWindow ?? '7d', message: 'No spend cap set.' };
    }
    const mod = await import('./observability/governance.js') as {
      evalGovernance: (cfg: AshlrConfig) => import('./types.js').GovernanceStatus;
    };
    return mod.evalGovernance(cfg);
  } catch {
    return null;
  }
}

/**
 * Attempt to load patAvailable from the M19 telemetry-sink module and derive
 * the active sink type. Returns null if the module is unavailable or throws.
 * Boolean flags ONLY — PAT value is never returned, logged, or stored here.
 */
async function tryGetTelemetrySinkInfo(
  cfg: AshlrConfig,
): Promise<{ sinkType: 'local' | 'otlp'; endpointConfigured: boolean; patConfigured: boolean } | null> {
  try {
    const mod = await import('./observability/telemetry-sink.js') as {
      patAvailable: (cfg: AshlrConfig) => boolean;
    };
    const endpointConfigured = Boolean(cfg.telemetry?.pulse);
    const patConfigured = mod.patAvailable(cfg); // boolean only — never logs/returns the value
    // OtlpHttpSink is selected only when BOTH endpoint AND PAT are present.
    const sinkType: 'local' | 'otlp' = endpointConfigured && patConfigured ? 'otlp' : 'local';
    return { sinkType, endpointConfigured, patConfigured };
  } catch {
    return null;
  }
}

/**
 * Attempt to load genomeHealth from the M7 genome store module.
 * Returns null if the module is unavailable (not yet built) or throws.
 */
async function tryGetGenomeHealth(
  cfg: AshlrConfig,
  providers: Promise<import('./types.js').ProviderRegistry | null>,
): Promise<import('./types.js').GenomeHealth | null> {
  try {
    const mod = await import('./genome/store.js') as {
      genomeHealth: typeof import('./genome/store.js').genomeHealth;
    };
    const registry = await providers;
    const ollama = registry?.providers.find(p => p.id === 'ollama');
    // Only reuse the exact configured endpoint. Standalone genomeHealth keeps
    // its existing fallback probe when no matching registry result exists.
    return mod.genomeHealth(cfg, ollama && cfg.models.ollama
      ? { ollamaModels: ollama.models } : undefined);
  } catch {
    return null;
  }
}

/**
 * Attempt to load getIdentity from the M18 identity integration module.
 * Returns null if the module is unavailable (not yet built) or throws.
 * NAMES/status only — NEVER secret values.
 */
async function tryGetIdentity(): Promise<import('./types.js').Identity | null> {
  try {
    const mod = await import('./integrations/identity.js') as {
      getIdentity: () => import('./types.js').Identity;
    };
    return mod.getIdentity();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Individual check implementations — each returns a DoctorCheck, never throws
// ---------------------------------------------------------------------------

/**
 * Check: Spend budget (M5 observability).
 * id: 'budget-spend'
 *
 * Builds a rollup for the configured budget window (default '7d') and
 * inspects the BudgetAlert level:
 *   - 'ok' or no cap configured  → pass
 *   - 'warn' (>= 80 % of cap)    → warn
 *   - 'over' (cap exceeded)      → fail
 *
 * If the rollup module is not yet available or throws, degrades to pass/skip
 * so that doctor never hangs or crashes due to missing M5 modules.
 *
 * @param budget - current budget evaluation (or null on unavailability)
 */
function checkSpendBudget(
  budget: import('./types.js').BudgetAlert | null,
): DoctorCheck {
  // Module not available yet or rollup failed — degrade silently to pass.
  if (budget === null) {
    return check(
      'budget-spend',
      'Spend budget',
      'pass',
      'Observability module not yet available — skipping budget check',
    );
  }

  // No cap configured on either dimension → nothing to alert on.
  if (budget.capUsd === null && budget.capTokens === null) {
    return check(
      'budget-spend',
      'Spend budget',
      'pass',
      `No budget cap configured for ${budget.window} window`,
    );
  }

  if (budget.level === 'over') {
    return check(
      'budget-spend',
      'Spend budget',
      'fail',
      budget.message,
      'review ashlr pulse; raise cap or reduce spend',
    );
  }

  if (budget.level === 'warn') {
    return check(
      'budget-spend',
      'Spend budget',
      'warn',
      budget.message,
      'review ashlr pulse; raise cap or reduce spend',
    );
  }

  // level === 'ok'
  return check('budget-spend', 'Spend budget', 'pass', budget.message);
}

/** Stable Node.js >= the engines floor, matching package.json engines.node
 * (the shared rule lives in util/node-runtime.ts; join enforces it too). */
function checkNodeVersion(): DoctorCheck {
  try {
    const ver = process.version;
    // Unknown/prerelease spellings fail the shared predicate rather than
    // reporting unsupported runtimes as ready.
    if (nodeRuntimeSupported(ver)) {
      return check('node', 'Node.js version', 'pass', `${ver} (>= ${NODE_RUNTIME_MIN} required)`);
    }
    return check(
      'node',
      'Node.js version',
      'fail',
      `${ver} — need stable Node.js >= ${NODE_RUNTIME_MIN}`,
      `Install Node.js ${NODE_RUNTIME_MIN}+ from https://nodejs.org`,
    );
  } catch (err) {
    return check('node', 'Node.js version', 'fail', String(err));
  }
}

/** git present on PATH */
async function checkGit(): Promise<DoctorCheck> {
  const out = await runCmd('git', ['--version']);
  if (out) {
    return check('git', 'git installed', 'pass', out);
  }
  return check(
    'git',
    'git installed',
    'fail',
    'git not found on PATH',
    'Install git: https://git-scm.com',
  );
}

/** ~/.local/bin on PATH */
async function observePathCopies(): Promise<PathCopy[]> {
  if (process.platform === 'win32') return [];
  const names = ['phm', 'ashlr'] as const;
  const listings = await Promise.all(names.map((name) => runCmd('which', ['-a', name])));
  const copies: PathCopy[] = [];
  names.forEach((name, i) => {
    for (const line of (listings[i] ?? '').split('\n')) {
      const path = line.trim();
      if (!path.startsWith('/')) continue;
      let target: string | null = null;
      try {
        target = realpathSync(path);
      } catch {
        target = null;
      }
      copies.push({ name, target });
    }
  });
  return copies;
}

function checkPathReleases(copies: readonly PathCopy[]): DoctorCheck {
  const verdict = pathCopiesReady(copies);
  return check(
    'path-release-unity',
    'One phm release',
    verdict.ready ? 'pass' : 'fail',
    verdict.reason,
    verdict.ready ? undefined : 'Point every phm and ashlr on PATH at the same release.',
  );
}

function checkLocalBin(phm: string | null): DoctorCheck {
  const localBin = join(homedir(), '.local/bin');
  const windows = process.platform === 'win32';
  // Windows paths compare case-insensitively and PATH entries may keep a trailing separator.
  const normalize = (dir: string) => (windows ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir);
  const pathDirs = (process.env['PATH'] ?? '').split(delimiter).map(normalize);
  if (pathDirs.includes(normalize(localBin))) {
    return check('local-bin', '~/.local/bin on PATH', 'pass', `${localBin} is on PATH`);
  }
  // A global npm install already puts phm on PATH; the ~/.local/bin link is then only a spare.
  if (phm) {
    return check('local-bin', '~/.local/bin on PATH', 'pass', `not needed: phm is on PATH at ${phm.split(/\r?\n/)[0]}`);
  }
  return check(
    'local-bin',
    '~/.local/bin on PATH',
    'warn',
    `${localBin} is NOT on PATH`,
    windows
      ? `In PowerShell: [Environment]::SetEnvironmentVariable('Path', "${localBin};" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User'), then open a new terminal`
      : `Add to your shell profile: export PATH="$HOME/.local/bin:$PATH"`,
  );
}

/** Workbench binary present: canonical phm or compatible ashlr. */
async function checkAshlrInstalled(phm: string | null): Promise<DoctorCheck> {
  // `phantom` belongs to Secrets and cannot satisfy this workbench check.
  const out = phm ?? findDoctorExecutable('ashlr');
  if (out) {
    return check('ashlr', 'Phantom CLI installed (phm / ashlr)', 'pass', out);
  }
  return check(
    'ashlr',
    'Phantom CLI installed (phm / ashlr)',
    'fail',
    'phm and compatible ashlr not found on PATH',
    process.platform === 'win32'
      ? 'Run: npm install -g @ashlr/phantom, then reopen PowerShell.'
      : 'Run: npm install -g @ashlr/phantom  (or ensure ~/.local/bin is on PATH)',
  );
}

/** ~/.ashlr/config.json exists and parses */
function checkConfig(): DoctorCheck {
  const configPath = join(homedir(), '.ashlr', 'config.json');
  try {
    if (!existsSync(configPath)) {
      return check(
        'config',
        'Config file exists',
        'fail',
        `${configPath} not found`,
        'Run: ashlr init',
      );
    }
    loadConfig(); // will throw on parse failure
    return check('config', 'Config file exists', 'pass', `${configPath} is valid JSON`);
  } catch (err) {
    return check(
      'config',
      'Config file exists',
      'fail',
      `${configPath} is invalid: ${String(err)}`,
      'Fix JSON syntax errors in ~/.ashlr/config.json',
    );
  }
}

/** ~/.ashlr/index.json present + not stale (> 7 days old = warn) */
function checkIndex(): DoctorCheck {
  const indexPath = join(homedir(), '.ashlr', 'index.json');
  try {
    if (!existsSync(indexPath)) {
      return check(
        'index',
        'Index file present',
        'warn',
        `${indexPath} not found — run ashlr index to build it`,
        'ashlr index',
      );
    }

    const raw = readFileSync(indexPath, 'utf8');
    let generatedAt: Date | null = null;
    try {
      const parsed = JSON.parse(raw) as { generatedAt?: string };
      if (parsed.generatedAt) {
        generatedAt = new Date(parsed.generatedAt);
      }
    } catch {
      // If we can't parse it, fall back to mtime
    }

    const ageMs = generatedAt
      ? Date.now() - generatedAt.getTime()
      : Date.now() - statSync(indexPath).mtimeMs;

    const ageDays = ageMs / (1000 * 60 * 60 * 24);
    const ageLabel = `${ageDays.toFixed(1)} days old`;

    if (ageDays > 7) {
      return check(
        'index',
        'Index file freshness',
        'warn',
        `Index is ${ageLabel} (> 7 days)`,
        'ashlr index',
      );
    }
    return check('index', 'Index file freshness', 'pass', `Index is ${ageLabel}`);
  } catch (err) {
    return check(
      'index',
      'Index file present',
      'warn',
      `Could not read index: ${String(err)}`,
      'ashlr index',
    );
  }
}

/** Values-free Secrets project metadata; configuration is not vault readiness. */
function checkPhantom(status: ReturnType<typeof getPhantomStatus>): DoctorCheck {
  try {
    if (!status.installed) {
      return check(
        'phantom',
        'Phantom Secrets CLI (phantom)',
        'warn',
        'phantom not found on PATH',
        'Install Phantom Secrets (phantom): https://github.com/ashlrai/phantom-secrets#installation',
      );
    }
    const ver = status.version ? ` v${status.version}` : '';
    if (status.error) {
      return check(
        'phantom',
        'Phantom Secrets CLI (phantom)',
        'warn',
        `phantom${ver} installed, project metadata status unverified`,
        status.error === 'status-config-unavailable'
          ? 'Inspect existing project configuration and file access'
          : 'Use a compatible Phantom Secrets CLI: https://github.com/ashlrai/phantom-secrets/blob/main/docs/hub-status-contract.md',
      );
    }
    if (!status.initialized) {
      return check(
        'phantom',
        'Phantom Secrets CLI (phantom)',
        'warn',
        `phantom${ver} installed but project not configured`,
        'phantom init',
      );
    }
    const count = status.secretNames.length;
    return check(
      'phantom',
      'Phantom Secrets CLI (phantom)',
      'pass',
      `phantom${ver} installed, project configured (${count} secret name${count !== 1 ? 's' : ''}; vault readiness unverified)`,
    );
  } catch (err) {
    return check(
      'phantom',
      'Phantom Secrets CLI (phantom)',
      'warn',
      `Could not determine phantom status: ${String(err)}`,
    );
  }
}

/**
 * Local inference (P3): one loopback GET <baseUrl>/models, no key, 3 s timeout.
 * Pass when not configured or when every configured role's model is listed.
 * Never pulls a model; the fix only suggests the pull command.
 */
export async function checkLocalInference(
  cfg: AshlrConfig,
  opts: { fetchImpl?: ProbeFetch; timeoutMs?: number } = {},
): Promise<DoctorCheck> {
  const title = 'Local inference';
  const p = await probeLocalInference((cfg as unknown as Record<string, unknown>)['localInference'], opts);
  switch (p.status) {
    case 'not-configured':
      return check('local-inference', title, 'pass', 'not configured (localInference absent)');
    case 'config-invalid':
      return check('local-inference', title, 'warn', 'localInference block is invalid; openai-compat refuses to run', 'Fix localInference in ~/.ashlr/config.json');
    case 'remote-not-probed':
      return check('local-inference', title, 'warn', `${p.provider}: remote endpoint (allowRemote), not probed`);
    case 'unreachable':
      return check('local-inference', title, 'warn', `${p.provider}: not reachable on loopback`, p.provider === 'ollama' ? 'Start it: ollama serve' : 'Start the local server');
    case 'bad-response':
      return check('local-inference', title, 'warn', `${p.provider}: answered ${p.httpStatus ?? 'without'} status but no model list`);
    case 'reachable': {
      const missing = Object.entries(p.rolesPresent).filter(([, ok]) => !ok).map(([role]) => role);
      const detail = `${p.provider}: reachable, ${p.modelCount} model(s)`;
      if (!missing.length) return check('local-inference', title, 'pass', detail);
      return check('local-inference', title, 'warn', `${detail}; missing model for ${missing.join(', ')}`,
        p.provider === 'ollama' ? 'Pull the configured model: ollama pull <model>' : 'Load the configured model in the local server');
    }
  }
}

/**
 * Phantom strict preflight (`phantom agent doctor --json --strict`), the same
 * gate fleet spawns use with ASHLR_PHANTOM_PREFLIGHT=1. Metadata-only by
 * default; ASHLR_DOCTOR_PHANTOM_VAULT=1 adds `--vault` (opens the vault, which
 * phantom audits). Only the verdict, exit code and kebab-case check ids are shown.
 */
export function checkPhantomPreflight(
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; runner?: PreflightRunner; status?: { installed: boolean; initialized: boolean } } = {},
): DoctorCheck {
  const env = opts.env ?? process.env;
  const title = 'Phantom strict preflight';
  try {
    const status = opts.status ?? getPhantomStatus();
    if (!status.installed || !status.initialized) {
      return check('phantom-preflight', title, 'pass', 'skipped: phantom not installed or project not configured');
    }
    const vault = env['ASHLR_DOCTOR_PHANTOM_VAULT'] === '1';
    const r = runPhantomPreflight(opts.cwd ?? process.cwd(), opts.runner, { vault });
    const scope = vault ? 'with vault probe' : 'metadata only';
    const ids = r.checkIds.length ? ` [${r.checkIds.slice(0, 8).join(', ')}]` : '';
    if (r.verdict === 'ready') return check('phantom-preflight', title, 'pass', `ready (${scope})`);
    if (r.verdict === 'unavailable') {
      return check('phantom-preflight', title, 'warn', `could not evaluate (exit ${r.exit ?? 'none'}, ${scope})`, 'Update Phantom Secrets to a version with `phantom agent doctor --json --strict`');
    }
    return check('phantom-preflight', title, 'warn', `${r.verdict} (exit ${r.exit}, ${scope})${ids}`, 'phantom agent doctor');
  } catch (err) {
    return check('phantom-preflight', title, 'warn', `Could not run the preflight: ${err instanceof Error ? err.name : 'error'}`);
  }
}

/**
 * Newest receipt.v1 verifies (value-free). Pass when there are no receipts;
 * warn when the newest one fails verification, naming only the run id and reason.
 */
export function checkReceiptVerify(
  opts: { status?: () => { receipts: number; latest: { runId: string; verified: boolean; reason: string | null } | null } } = {},
): DoctorCheck {
  const title = 'Run receipts';
  const statusFn = opts.status;
  if (!statusFn) return check('receipt-verify', title, 'warn', 'receipt store unavailable');
  try {
    const s = statusFn();
    if (!s.latest) return check('receipt-verify', title, 'pass', 'no receipts yet');
    if (s.latest.verified) return check('receipt-verify', title, 'pass', `newest of ${s.receipts} verifies`);
    return check('receipt-verify', title, 'warn', `newest receipt ${s.latest.runId} does NOT verify (${s.latest.reason ?? 'unknown'})`, `phm receipt timeline ${s.latest.runId}`);
  } catch (err) {
    return check('receipt-verify', title, 'warn', `Could not read receipts: ${err instanceof Error ? err.name : 'error'}`);
  }
}

/**
 * Host ingest drift. Our drop-job contract copies three things from
 * `~/.ashlr-runs/bin/orch-ingest.py`; this says whether they still match.
 * Detail is exactly `match`, `drift: <field>` or `unknown: <reason>`. A host
 * with no ingest file is simply unknown (pass); a drift or an unrecognised
 * file warns. Read-only.
 */
export function checkIngestDriftDoctor(report: () => IngestDriftReport = checkIngestDrift): DoctorCheck {
  const title = 'Host ingest contract';
  try {
    const { verdict } = report();
    if (verdict === 'match') return check('ingest-drift', title, 'pass', verdict);
    if (verdict.startsWith('drift:')) {
      return check('ingest-drift', title, 'warn', verdict, 'Review the host contract change before updating the accepted drop-job contract');
    }
    return check('ingest-drift', title, verdict === INGEST_MISSING ? 'pass' : 'warn', verdict);
  } catch {
    return check('ingest-drift', title, 'warn', 'unknown: could not compare');
  }
}

/**
 * Locus identity plane (agent report).
 * id: 'locus'
 *
 * Locus is an optional companion: a missing CLI soft-warns, matching
 * `ashlr preflight`, unless LOCUS_ENFORCE=enforce makes it a hard failure.
 * An installed Locus that reports status=unsafe always fails. Soft-warn when
 * protected or unpinned (human must `locus enter` / `locus agent setup`). Pass
 * only when ready + healthy oneline. Names/status only — never secret values.
 */
export function checkLocus(opts: { available?: boolean; probe?: LocusProbeResult } = {}): DoctorCheck {
  try {
    // A bootstrap launcher (the npm locus-cli shim runs `cargo install` on any
    // invocation, even a probe) is never executed: locusAvailable() and
    // locusAgentReport() would both spawn it, so it is refused up front.
    // integrations/locus.ts is owner-lane, so the classifier lives in
    // companion-inventory beside `phm companions`.
    if (companionExecutableState('locus') === 'unsupported-launcher') {
      const enforce = resolveLocusEnforceMode() === 'enforce';
      return check(
        'locus',
        'Locus identity plane',
        enforce ? 'fail' : 'warn',
        enforce
          ? 'locus on PATH is an unsupported bootstrap launcher (not run) (required: LOCUS_ENFORCE=enforce)'
          : 'locus on PATH is an unsupported bootstrap launcher (not run) (optional identity plane)',
        'Install: cargo install --git https://github.com/ashlrai/locus locus-cli --locked  (or brew install ashlrai/tap/locus)',
      );
    }
    if (!(opts.available ?? locusAvailable())) {
      const enforce = resolveLocusEnforceMode() === 'enforce';
      return check(
        'locus',
        'Locus identity plane',
        enforce ? 'fail' : 'warn',
        enforce
          ? 'locus not found on PATH (required: LOCUS_ENFORCE=enforce)'
          : 'locus not found on PATH (optional identity plane)',
        'Install: cargo install --git https://github.com/ashlrai/locus locus-cli --locked  (or brew install ashlrai/tap/locus)',
      );
    }

    const probe = opts.probe ?? locusAgentReport();
    if (!probe.report) {
      return check(
        'locus',
        'Locus identity plane',
        'fail',
        probe.error ?? 'locus agent report failed',
        'locus agent setup --apply --client all',
      );
    }

    const r = probe.report;
    const oneline = r.status_oneline ?? 'unpinned';
    const detail = `status=${r.status} pin=${oneline} ready=${r.ready}`;
    const fix =
      r.next_steps?.[0]
      ?? 'locus enter <alias> && locus agent setup --apply --client all';

    if (r.status === 'unsafe') {
      return check('locus', 'Locus identity plane', 'fail', detail, fix);
    }

    if (r.status === 'ready' && probe.gateOk) {
      return check('locus', 'Locus identity plane', 'pass', detail);
    }

    // protected / unpinned / incomplete setup
    return check('locus', 'Locus identity plane', 'warn', detail, fix);
  } catch (err) {
    return check(
      'locus',
      'Locus identity plane',
      'warn',
      `Could not determine locus status: ${String(err)}`,
    );
  }
}

/**
 * Probe locus off the event loop so its spawns overlap the rest of the doctor
 * wave. A bootstrap launcher is never executed (see {@link checkLocus}): in
 * that case nothing is probed and checkLocus refuses it up front.
 */
async function probeLocusAsync(): Promise<{ available: boolean; probe?: LocusProbeResult }> {
  try {
    if (companionExecutableState('locus') === 'unsupported-launcher') return { available: false };
    const available = await locusAvailableAsync();
    return available ? { available, probe: await locusAgentReportAsync() } : { available };
  } catch {
    return { available: false };
  }
}

/**
 * Production fleet firm profile (opt-in; monorepo default remains off).
 * id: 'locus-firm'
 *
 * Soft-warns when enrolled repos > 0, locus CLI is available, and
 * `config.locus.firm` is not true — recommend firm for production fleets.
 * Never fails (non-blocking). Fresh empty installs and firm=true pass quietly.
 * See docs/LOCUS-FIRM-FLEET.md.
 */
export function checkLocusFirm(cfg: AshlrConfig, opts: { available?: boolean } = {}): DoctorCheck {
  const label = 'Locus firm profile';
  try {
    if (!(opts.available ?? locusAvailable())) {
      return check(
        'locus-firm',
        label,
        'pass',
        'locus not installed — firm profile N/A (monorepo-safe default off)',
      );
    }

    const enrollment = readEnrollmentState();
    if ('degraded' in enrollment) {
      return check(
        'locus-firm',
        label,
        'pass',
        'enrollment registry degraded — firm check skipped',
      );
    }

    if (enrollment.count === 0) {
      return check(
        'locus-firm',
        label,
        'pass',
        'no enrolled repos — firm optional (monorepo-safe default off)',
      );
    }

    if (extractLocusConfigFirm(cfg)) {
      return check(
        'locus-firm',
        label,
        'pass',
        `locus.firm=true (${enrollment.count} enrolled repo(s); production fleet profile)`,
      );
    }

    return check(
      'locus-firm',
      label,
      'warn',
      'consider locus.firm for production',
      'ashlr config set locus.firm true  # then LOCUS_CI_BINDING for CI; env LOCUS_ENFORCE still wins — see docs/LOCUS-FIRM-FLEET.md',
    );
  } catch (err) {
    return check(
      'locus-firm',
      label,
      'pass',
      `Could not evaluate firm profile: ${String(err)}`,
    );
  }
}

/**
 * Detect whether the ashlr MCP server is registered in any of the known
 * Claude Code config locations. Upgraded in M3: also accepts discovery via
 * discoverMcpServers() so it passes if the "ashlr" server is found in any
 * known config file (including ~/.ashlrcode/settings.json, ashlr-workbench, etc.).
 *
 * The mcpRegistry parameter is the pre-fetched result of discoverMcpServers()
 * (or null when the module is not available), passed in from runDoctor to avoid
 * duplicate invocations.
 */
function checkMcpPlugin(mcpRegistry: McpRegistry | null): DoctorCheck {
  // First: check via the M3 mcp-registry if available — covers all known paths
  // including ~/.ashlrcode/settings.json and ashlr-workbench agent settings.
  if (mcpRegistry !== null) {
    const ashlrServer = mcpRegistry.servers.find(
      (s) => s.name === 'ashlr' || s.name.includes('ashlr'),
    );
    if (ashlrServer) {
      return check(
        'mcp-plugin',
        'Phantom MCP plugin registered (ashlr)',
        'pass',
        `Found server "${ashlrServer.name}" in ${ashlrServer.source}`,
      );
    }
  }

  // Fallback: manual scan of the canonical three paths (works even without mcp-registry).
  const candidates = [
    join(homedir(), '.claude/settings.json'),
    join(homedir(), '.mcp.json'),
    join(homedir(), '.claude.json'),
  ];

  for (const filePath of candidates) {
    try {
      if (!existsSync(filePath)) continue;
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      // mcpServers is the standard key in both settings.json and .mcp.json
      const servers = parsed['mcpServers'];
      if (typeof servers === 'object' && servers !== null) {
        const keys = Object.keys(servers as Record<string, unknown>);
        // Look for any key that is exactly "ashlr" or contains "ashlr"
        const found = keys.find((k) => k === 'ashlr' || k.includes('ashlr'));
        if (found) {
          return check(
            'mcp-plugin',
            'Phantom MCP plugin registered (ashlr)',
            'pass',
            `Found server "${found}" in ${filePath}`,
          );
        }
      }
    } catch {
      // Ignore unreadable/unparseable files
    }
  }

  return check(
    'mcp-plugin',
    'Phantom MCP plugin registered (ashlr)',
    'warn',
    'ashlr MCP server not found in ~/.claude/settings.json, ~/.mcp.json, or ~/.claude.json',
    'Register it for Claude Code: phm mcp install claude  (or install the compatible ashlr Claude Code plugin)',
  );
}

/**
 * Check: MCP servers discovered.
 * id: 'mcp-servers-discovered'
 * pass if >=1 server found, warn if 0.
 *
 * The mcpRegistry parameter is the pre-fetched result of discoverMcpServers()
 * (or null when the module is not available).
 */
function checkMcpServersDiscovered(mcpRegistry: McpRegistry | null): DoctorCheck {
  if (mcpRegistry === null) {
    // Module not available (not yet built) — soft warn rather than fail.
    return check(
      'mcp-servers-discovered',
      'MCP servers discovered',
      'warn',
      'MCP registry module not available',
      'Register installed companions: phm mcp ecosystem --write',
    );
  }

  const count = mcpRegistry.servers.length;
  if (count >= 1) {
    return check(
      'mcp-servers-discovered',
      'MCP servers discovered',
      'pass',
      `${count} MCP server${count !== 1 ? 's' : ''} discovered across known configs`,
    );
  }

  return check(
    'mcp-servers-discovered',
    'MCP servers discovered',
    'warn',
    'No MCP servers discovered in known config locations',
    'Register installed companions: phm mcp ecosystem --write  (and phm mcp install claude for the gateway)',
  );
}

/**
 * Build a compact version-aware summary for installed ecosystem tools.
 *
 * Returns a string like:
 *   "phantom 0.6.0, ashlrcode 1.2.3, aw (no version); 3/10 installed"
 *
 * Rules:
 *  - Only installed tools are listed (installed === true).
 *  - Version shown when non-null; "(no version)" appended when null.
 *  - At most MAX_LISTED tool names shown inline; excess collapsed to "+ N more".
 *  - Trailing summary "X/Y installed" always appended.
 *  - Never throws.
 */
function buildVersionDetail(tools: import('./types.js').ToolInfo[], count: number, total: number): string {
  // Max tools to list by name before collapsing — keeps the detail line readable.
  const MAX_LISTED = 6;

  const installed = tools.filter((t) => t.installed);
  const listed = installed.slice(0, MAX_LISTED);
  const overflow = installed.length - listed.length;

  const parts = listed.map((t) =>
    t.version ? `${t.id} ${t.version}` : `${t.id} (no version)`,
  );

  if (overflow > 0) {
    parts.push(`+${overflow} more`);
  }

  const suffix = `${count}/${total} installed`;
  if (parts.length === 0) {
    return suffix;
  }
  return `${parts.join(', ')}; ${suffix}`;
}

/**
 * Check: Ashlr ecosystem tools installed.
 * id: 'ashlr-tools-installed'
 * pass with count, warn if <2 tools installed.
 *
 * The toolsRegistry parameter is the pre-fetched result of getToolsRegistry()
 * (or null when the module is not available).
 *
 * M10: detail now includes per-tool version strings so `ashlr doctor` surfaces
 * lightweight version awareness without any network calls.
 * Example detail: "phantom 0.6.0, ashlrcode 1.2.3, aw (no version); 3/10 installed"
 */
function checkAshlrToolsInstalled(toolsRegistry: ToolsRegistry | null): DoctorCheck {
  if (toolsRegistry === null) {
    // Module not available (not yet built) — soft warn rather than fail.
    return check(
      'ashlr-tools-installed',
      'Phantom tools installed',
      'warn',
      'Tools registry module not available',
      'run ashlr init to set up the ecosystem',
    );
  }

  const count = toolsRegistry.installedCount;
  const total = toolsRegistry.tools.length;
  const detail = buildVersionDetail(toolsRegistry.tools, count, total);

  if (count >= 2) {
    return check(
      'ashlr-tools-installed',
      'Phantom tools installed',
      'pass',
      detail,
    );
  }

  return check(
    'ashlr-tools-installed',
    'Phantom tools installed',
    'warn',
    count === 0 ? `No ecosystem tools installed; ${count}/${total} installed` : detail,
    'See where to install each companion: phm companions',
  );
}


/**
 * Check: Genome memory (M7).
 * id: 'genome-memory'
 *
 * Passes when the aggregated genome has at least one entry; warns when empty
 * so the user knows to seed it. Never throws.
 *
 * @param health - pre-fetched genomeHealth result (or null when module unavailable)
 */
function checkGenomeMemory(
  health: import('./types.js').GenomeHealth | null,
): DoctorCheck {
  // Module not yet built — degrade silently to pass so doctor never breaks.
  if (health === null) {
    return check(
      'genome-memory',
      'Genome memory',
      'pass',
      'Genome module not yet available — skipping memory check',
    );
  }

  if (health.totalEntries > 0) {
    const embLabel = health.embeddingsAvailable ? 'embeddings available' : 'keyword-only';
    return check(
      'genome-memory',
      'Genome memory',
      'pass',
      `${health.totalEntries} entr${health.totalEntries !== 1 ? 'ies' : 'y'} across ${health.projects} project${health.projects !== 1 ? 's' : ''} (${embLabel})`,
    );
  }

  // An empty genome is the normal fresh-install state: it fills as you work.
  // Only a missing ~/.ashlr/genome is worth a warning (`doctor --fix` creates it).
  if (existsSync(join(homedir(), '.ashlr', 'genome'))) {
    return check(
      'genome-memory',
      'Genome memory',
      'pass',
      'Empty so far: it fills as you work (seed it now with phm learn)',
    );
  }

  return check(
    'genome-memory',
    'Genome memory',
    'warn',
    'No genome entries found',
    'run ashlr learn to seed memory, or ensure .ashlrcode/genome exists',
  );
}

// ---------------------------------------------------------------------------
// M18: Identity check
// ---------------------------------------------------------------------------

/**
 * Check: Phantom cloud identity (M18).
 * id: 'identity'
 *
 * Passes when phantom is logged in; warns (not fails) when phantom is not
 * logged in or the module is unavailable — identity is opt-in. NAMES/status
 * only — NEVER secret values. Degrades gracefully.
 *
 * @param identity - pre-fetched Identity result (or null when module unavailable)
 */
function checkIdentity(
  identity: import('./types.js').Identity | null,
): DoctorCheck {
  // Module not yet built — degrade to pass so doctor never breaks.
  if (identity === null) {
    return check(
      'identity',
      'Phantom identity',
      'pass',
      'Identity module not yet available — skipping',
    );
  }

  if (identity.loggedIn) {
    const parts: string[] = [];
    if (identity.user)  parts.push(identity.user);
    if (identity.tier)  parts.push(`tier ${identity.tier}`);
    if (identity.team)  parts.push(`team ${identity.team}`);
    const detail = parts.length > 0 ? parts.join(' · ') : 'logged in';
    return check('identity', 'Phantom identity', 'pass', detail);
  }

  // Phantom cloud is optional: local work, connected Claude Code/Codex accounts
  // and the console all run without it, so signing out is not a warning.
  return check(
    'identity',
    'Phantom identity',
    'pass',
    'Not signed in to Phantom cloud (optional). Sign in for cloud identity: phantom login',
  );
}

// ---------------------------------------------------------------------------
// M19: Spend governance check
// ---------------------------------------------------------------------------

/**
 * Check: Spend governance (M19).
 * id: 'spend-governance'
 *
 * Evaluates the period spend vs. the configured cap via evalGovernance:
 *   - ok or no cap  → pass
 *   - warn (>= 80%) → warn
 *   - over (> cap)  → fail with fix hint
 *
 * Degrades to pass when the governance module is not yet available.
 * Never throws. NEVER exposes PAT, endpoint URL body, or spend detail beyond
 * what GovernanceStatus.message already contains (metadata only).
 *
 * @param governance - pre-fetched GovernanceStatus result (or null when unavailable)
 */
function checkSpendGovernance(
  governance: import('./types.js').GovernanceStatus | null,
): DoctorCheck {
  if (governance === null) {
    return check(
      'spend-governance',
      'Spend governance',
      'pass',
      'Governance module not yet available — skipping',
    );
  }

  if (governance.capUsd === null) {
    return check(
      'spend-governance',
      'Spend governance',
      'pass',
      `No spend cap configured (window: ${governance.window})`,
    );
  }

  if (governance.level === 'over') {
    return check(
      'spend-governance',
      'Spend governance',
      'fail',
      governance.message,
      'Review `ashlr pulse`; raise cfg.telemetry.budgetUsd or reduce spend. Pass --over-budget to proceed when govAction is block.',
    );
  }

  if (governance.level === 'warn') {
    return check(
      'spend-governance',
      'Spend governance',
      'warn',
      governance.message,
      'Review `ashlr pulse`; consider raising cfg.telemetry.budgetUsd or reducing spend.',
    );
  }

  // level === 'ok'
  return check('spend-governance', 'Spend governance', 'pass', governance.message);
}

// ---------------------------------------------------------------------------
// M19: Telemetry sink check
// ---------------------------------------------------------------------------

/**
 * Check: Telemetry sink (M19).
 * id: 'telemetry-sink'
 *
 * Reports the active sink type (local vs otlp) and whether an endpoint + PAT
 * are configured — as booleans only (never values). This is an informational
 * check (info → 'pass'); it warns if the module is unavailable. Never throws.
 * PAT value is NEVER logged, returned, or placed in any detail field.
 *
 * @param sinkInfo - pre-fetched telemetry sink info (or null when unavailable)
 */
function checkTelemetrySink(
  sinkInfo: { sinkType: 'local' | 'otlp'; endpointConfigured: boolean; patConfigured: boolean } | null,
): DoctorCheck {
  if (sinkInfo === null) {
    return check(
      'telemetry-sink',
      'Telemetry sink',
      'pass',
      'Telemetry sink module not yet available — default: local',
    );
  }

  const { sinkType, endpointConfigured, patConfigured } = sinkInfo;
  const endpointLabel = endpointConfigured ? 'endpoint: configured' : 'endpoint: not configured';
  const patLabel = patConfigured ? 'PAT: configured' : 'PAT: not configured';

  if (sinkType === 'otlp') {
    return check(
      'telemetry-sink',
      'Telemetry sink',
      'pass',
      `Active sink: otlp (${endpointLabel}, ${patLabel})`,
    );
  }

  // Local sink — always passes; note if endpoint/PAT partially set so user
  // can diagnose why OTLP is not active without revealing any values.
  const detail = endpointConfigured && !patConfigured
    ? `Active sink: local (${endpointLabel}, ${patLabel} — set ASHLR_PULSE_TOKEN or add via phantom to activate OTLP)`
    : `Active sink: local (${endpointLabel}, ${patLabel})`;

  return check('telemetry-sink', 'Telemetry sink', 'pass', detail);
}

// ---------------------------------------------------------------------------
// H7: 5 NEW read-only probes (enrollment / daemon-state / kill-switch /
// ~/.ashlr writeable / sandbox health). Each returns a DoctorCheck via the
// existing check() helper, reads via the shared readiness facets, and MUTATES
// NOTHING. STUBS — BUILD fills in per docs/contracts/CONTRACT-H7.md (BUILD
// ITEM 2). Status rules: pass/warn/info, except ~/.ashlr-not-writeable ⇒ fail.
// ---------------------------------------------------------------------------

/**
 * Probe: enrollment registry (H7).
 * id: 'enrollment'
 *
 * READ-ONLY via readEnrollmentState() → readEnrollmentRegistry(). A degraded
 * registry fails because it cannot be treated as valid empty authority. A valid
 * empty registry remains the legitimate fresh-install default (DEFAULT EMPTY),
 * so 0 enrolled passes with a "none yet — run `ashlr onboard`" note. Mutates
 * nothing. Never throws.
 */
function checkEnrollment(): DoctorCheck {
  try {
    const enrollment = readEnrollmentState();
    if ('degraded' in enrollment) {
      return check(
        'enrollment',
        'Enrollment registry',
        'fail',
        `Enrollment registry degraded: ${enrollment.reason}`,
        'Repair ~/.ashlr/enrollment.json before running autonomy.',
      );
    }
    if (enrollment.count > 0) {
      return check(
        'enrollment',
        'Enrollment registry',
        'pass',
        `${enrollment.count} repo${enrollment.count !== 1 ? 's' : ''} enrolled`,
      );
    }
    return check(
      'enrollment',
      'Enrollment registry',
      'pass',
      'No repos enrolled yet — a fresh install is fine',
      'Run `ashlr onboard` to safely enroll your first repo',
    );
  } catch (err) {
    // readEnrollmentState never throws, but degrade defensively regardless.
    return check('enrollment', 'Enrollment registry', 'fail', `enrollment unreadable: ${String(err)}`);
  }
}

/**
 * Probe: daemon state (H7).
 * id: 'daemon-state'
 *
 * READ-ONLY via readDaemonHealth() -> loadDaemonStateStrict() (which applies the H5
 * reconcileDaemonState self-heal at the load chokepoint). Reports:
 *  - a live running daemon (running flag + a still-alive pid) as a PASS
 *    (truthful, expected during autonomy);
 *  - a stopped daemon as a PASS — this INCLUDES a stale dead-pid `running:true`
 *    flag, which the H5 reconcile has already flipped to running:false at load,
 *    so the probe truthfully reports "stopped" rather than a phantom-live daemon.
 * A recovery marker fails the probe because autonomy must remain blocked until
 * the state transition is resolved. Ordinary daemon run-state remains
 * observability-only. Mutates nothing. Never throws.
 */
function checkDaemonState(): DoctorCheck {
  try {
    const { running, pid, pidAlive, recoveryBlocked, recoveryReason } = readDaemonHealth();
    if (recoveryBlocked) {
      return check(
        'daemon-state',
        'Daemon state',
        'fail',
        recoveryReason ?? 'Daemon state recovery is pending resolution',
        'Resolve the daemon state recovery before starting the daemon.',
      );
    }
    if (running && pidAlive) {
      return check(
        'daemon-state',
        'Daemon state',
        'pass',
        `Daemon running (pid ${pid ?? '?'})`,
      );
    }
    // running:false OR a running:true flag whose pid the H5 load already
    // self-healed to a truthful stopped state.
    return check('daemon-state', 'Daemon state', 'pass', 'Daemon stopped');
  } catch (err) {
    return check(
      'daemon-state',
      'Daemon state',
      'fail',
      `daemon state unreadable: ${String(err)}`,
      'Repair or quarantine the daemon state before running autonomy.',
    );
  }
}

/**
 * Probe: kill switch (H7).
 * id: 'kill-switch'
 *
 * READ-ONLY via readKillState(). PASS when inactivity is proven; WARN when
 * active; FAIL when the authority source is unknown/degraded. Mutates nothing.
 * Never throws.
 */
function checkKillSwitch(): DoctorCheck {
  try {
    const kill = readKillState();
    if (kill.sourceState === 'degraded') {
      return check(
        'kill-switch',
        'Kill switch',
        'fail',
        `Kill switch source degraded: ${kill.reason}`,
        'Repair the KILL authority path before running autonomy.',
      );
    }
    if (kill.on) {
      return check(
        'kill-switch',
        'Kill switch',
        'warn',
        'Kill switch is ON — autonomy paused (nothing will run)',
        'Clear it when ready: `ashlr enroll kill off` (or remove ~/.ashlr/KILL)',
      );
    }
    return check('kill-switch', 'Kill switch', 'pass', 'Kill switch is OFF');
  } catch (err) {
    return check(
      'kill-switch',
      'Kill switch',
      'fail',
      `Kill switch source unreadable: ${String(err)}`,
      'Repair the KILL authority path before running autonomy.',
    );
  }
}

/**
 * Probe: ~/.ashlr writeable (H7).
 * id: 'ashlr-writeable'
 *
 * The lone WRITE among the 5 — but it writes then IMMEDIATELY UNLINKS a private,
 * self-cleaning sentinel under ~/.ashlr (shared with preflight via
 * checkAshlrWriteable in readiness.ts). PASS when writeable; FAIL when not
 * (nothing can persist — config/enrollment/daemon state all live under ~/.ashlr).
 * Touches no repo, no enrollment, no kill, no daemon state; leaves no artifact.
 * Never throws.
 */
function checkAshlrWriteableProbe(): DoctorCheck {
  try {
    if (checkAshlrWriteable()) {
      return check('ashlr-writeable', '~/.ashlr writeable', 'pass', '~/.ashlr is writeable');
    }
    return check(
      'ashlr-writeable',
      '~/.ashlr writeable',
      'fail',
      '~/.ashlr is NOT writeable — nothing can persist',
      'Fix permissions on ~/.ashlr (chmod u+rwx ~/.ashlr) or free disk space',
    );
  } catch (err) {
    // checkAshlrWriteable never throws, but treat any surprise as a hard fail
    // (we could not prove ~/.ashlr is writeable).
    return check(
      'ashlr-writeable',
      '~/.ashlr writeable',
      'fail',
      `could not verify ~/.ashlr is writeable: ${String(err)}`,
      'Fix permissions on ~/.ashlr (chmod u+rwx ~/.ashlr) or free disk space',
    );
  }
}

/**
 * Probe: sandbox health (H7).
 * id: 'sandbox-health'
 *
 * READ-ONLY via readSandboxHealth() → listSandboxes() (counts only — removes
 * NOTHING), plus the effective sandbox cap and its reason in the detail. PASS
 * when there are zero/low orphans; WARN when the orphan count
 * reaches SANDBOX_ORPHAN_WARN_THRESHOLD, with a `ashlr sandbox gc` fix hint.
 * Mutates nothing. Never throws.
 */
function checkSandboxHealth(): DoctorCheck {
  try {
    const { total, orphans, cap, capReason } = readSandboxHealth();
    const capNote = `; cap ${cap}, ${capReason}`;
    if (orphans >= SANDBOX_ORPHAN_WARN_THRESHOLD) {
      return check(
        'sandbox-health',
        'Sandbox health',
        'warn',
        `${orphans} orphan sandbox${orphans !== 1 ? 'es' : ''} of ${total} on disk${capNote}`,
        'Reclaim them: `ashlr sandbox gc`',
      );
    }
    return check(
      'sandbox-health',
      'Sandbox health',
      'pass',
      `${total} sandbox${total !== 1 ? 'es' : ''} on disk (${orphans} orphan${orphans !== 1 ? 's' : ''})${capNote}`,
    );
  } catch (err) {
    return check('sandbox-health', 'Sandbox health', 'pass', `sandbox health unreadable: ${String(err)}`);
  }
}

/** Logical bytes are an estimate; symlinked shared dependencies are excluded. */
export function checkWorktreeStorage(probe: typeof readTempWorktreeStorage): DoctorCheck {
  try {
    const { bytes, worktrees, complete } = probe();
    return check(
      'worktree-storage', 'Reclaimable worktree storage', complete && bytes === 0 ? 'pass' : 'warn',
      `${(bytes / 1_000_000_000).toFixed(2)} GB reclaimable (logical estimate) in ${worktrees} clean inactive inbox worktrees` +
      (complete ? '; FIXUP allowlist respected' : '; scan incomplete, total unknown'),
    );
  } catch {
    return check('worktree-storage', 'Reclaimable worktree storage', 'warn', 'reclaimable GB unknown; scan unavailable');
  }
}

/**
 * Probe: stale git lock files.
 * id: 'git-locks'
 *
 * READ-ONLY via readGitLockHealth(): WARNs when an enrolled or sandbox source
 * repo holds a git lock file (packed-refs.lock, a ref .lock, HEAD/index/config
 * .lock) older than STALE_GIT_LOCK_MIN_AGE_MS, which blocks every later ref
 * update there. Git records no owner, so the fix hint asks the owner to check
 * for a running git process before removing it. Mutates nothing. Never throws.
 */
function checkGitLocks(): DoctorCheck {
  try {
    const { repos, locks } = readGitLockHealth();
    if (locks.length > 0) {
      return check(
        'git-locks',
        'Git lock files',
        'warn',
        describeStaleGitLocks(locks),
        `If no git process is running in ${locks[0]!.repo}, remove the lock: rm '${locks[0]!.path}'`,
      );
    }
    return check('git-locks', 'Git lock files', 'pass', `no stale git lock files in ${repos} repo${repos !== 1 ? 's' : ''}`);
  } catch (err) {
    return check('git-locks', 'Git lock files', 'pass', `git lock scan unreadable: ${String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// runDoctor
// ---------------------------------------------------------------------------

/**
 * Begin loading the optional probe modules WITHOUT running any probe. The
 * module cache makes runDoctor's own prefetch near-instant afterwards; a
 * first-run caller (e.g. onboard) can fire this before doing its own work so
 * the transforms overlap. Fire-and-forget by design: failures are ignored and
 * runDoctor's probes still handle them.
 */
export function prewarmDoctor(): void {
  void Promise.all([
    import('./mcp-registry.js'),
    import('./tools-registry.js'),
    import('./observability/rollup.js'),
    import('./observability/governance.js'),
    import('./observability/telemetry-sink.js'),
    import('./genome/store.js'),
    import('./integrations/identity.js'),
    import('./providers.js'),
    import('./receipt/receipt-store.js'),
    import('./inbox/temp-worktree-reaper.js'),
    import('./resources/pool-cli-doctor.js'),
    // The pool CLI probe's own deps, warmed directly so the check's load chain
    // is one wave deep instead of three.
    import('./resources/worker-bindings.js'),
    import('./resources/pool-cli-versions.js'),
    import('./run/verify-commands.js'),
    // M33 plugin layer — loaded lazily by checkPlugins when plugins enabled.
    import('./plugins/registry.js'),
    import('./plugins/integrity.js'),
  ]).catch(() => undefined);
}

/**
 * Run all health checks and return a DoctorReport.
 * Never throws — each check is isolated and returns a typed result.
 *
 * New checks added in M3:
 *   - 'mcp-servers-discovered': MCP servers discovered via mcp-registry
 *   - 'ashlr-tools-installed': Ashlr ecosystem tools via tools-registry
 * New checks added in M7:
 *   - 'genome-memory': Genome memory health via genome/store.genomeHealth
 */
export async function runDoctor(cfg: AshlrConfig): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  // One invocation-scoped snapshot: never reuse health across doctor runs.
  const providers = import('./providers.js')
    .then((m) => m.getProviderRegistry(cfg))
    .catch(() => null);
  const git = checkGit();
  // Started with the wave so its two `which -a` spawns overlap it, not trail it.
  const pathCopies = observePathCopies();
  const phmPath = Promise.resolve(findDoctorExecutable('phm'));
  const installed = phmPath.then(checkAshlrInstalled);

  // --- Pre-fetch M3 + M5 + M7 + M19 + M33 + pool-CLI registry results (all async-safe, never throw) ---
  // The receipt-store and worktree-reaper graphs are heavy, so their probe
  // modules load inside this parallel wave too and are injected into the
  // checks; both keep their test seams for direct injected callers. The M33
  // plugin check and the loopback local-inference probe run here too so their
  // imports and bounded waits overlap the rest of the wave instead of sitting
  // in a serial tail; results land at their original position in `checks`.
  const [mcpRegistry, toolsRegistry, budgetRollup, genomeHealth, identity, governance, telemetrySinkInfo, poolCliChecks, receiptMod, reaperMod, pluginsCheck, localInferenceCheck, codexResetBank, locusProbe] = await Promise.all([
    tryDiscoverMcpServers(),
    tryGetToolsRegistry(),
    tryGetBudgetAlert(cfg),
    tryGetGenomeHealth(cfg, providers),
    tryGetIdentity(),
    tryEvalGovernance(cfg),
    tryGetTelemetrySinkInfo(cfg),
    tryCheckPoolCliVersions(),
    import('./receipt/receipt-store.js').catch(() => null),
    import('./inbox/temp-worktree-reaper.js').catch(() => null),
    checkPlugins(cfg),
    checkLocalInference(cfg),
    checkCodexResetBank(),
    probeLocusAsync(),
  ]);

  // --- Synchronous checks ---
  checks.push(checkNodeVersion());
  checks.push(...(poolCliChecks ?? [check(
    'pool-cli', 'Pool CLI versions', 'warn',
    'Pool CLI version checks unavailable — rerun phm doctor',
  )]));
  if (codexResetBank) checks.push(codexResetBank);
  checks.push(await git);
  const phm = await phmPath;
  checks.push(checkLocalBin(phm));
  checks.push(checkPathReleases(await pathCopies));
  checks.push(await installed);
  checks.push(checkConfig());
  checks.push(checkIndex());
  const phantom = getPhantomStatus();
  checks.push(checkPhantom(phantom));
  checks.push(checkPhantomPreflight({ status: phantom }));
  checks.push(checkReceiptVerify({ status: receiptMod?.receiptStatus }));
  // One `which locus` spawn serves both locus checks.
  const locusAvail = locusProbe.available;
  checks.push(checkLocus({ available: locusAvail, probe: locusProbe.probe }));
  checks.push(checkLocusFirm(cfg, { available: locusAvail }));
  // Upgraded: also accepts discovery via discoverMcpServers (mcpRegistry)
  const mcpPlugin = checkMcpPlugin(mcpRegistry);
  checks.push(mcpPlugin);

  // --- M3 checks ---
  // With no MCP server registered anywhere (the usual fresh install), the
  // plugin warning already says so; a second warning would repeat it.
  if (mcpRegistry !== null && mcpRegistry.servers.length === 0 && mcpPlugin.status === 'warn') {
    mcpPlugin.fix = `${mcpPlugin.fix}. Then register installed companions: phm mcp ecosystem --write`;
  } else {
    checks.push(checkMcpServersDiscovered(mcpRegistry));
  }
  checks.push(checkAshlrToolsInstalled(toolsRegistry));

  // --- M5 checks ---
  checks.push(checkSpendBudget(budgetRollup));

  // --- M7 checks ---
  checks.push(checkGenomeMemory(genomeHealth));

  // --- M18 checks ---
  checks.push(checkIdentity(identity));

  // --- M19 checks ---
  checks.push(checkSpendGovernance(governance));
  checks.push(checkTelemetrySink(telemetrySinkInfo));

  // --- H7 checks (5 NEW read-only probes). All read-only; the lone write is
  // checkAshlrWriteable's self-cleaning sentinel under ~/.ashlr (written then
  // immediately unlinked). NONE mutates enrollment / kill / daemon / sandbox /
  // repo state. See docs/contracts/CONTRACT-H7.md §2 (BUILD ITEM 2).
  checks.push(checkEnrollment());
  checks.push(checkDaemonState());
  checks.push(checkKillSwitch());
  checks.push(checkAshlrWriteableProbe());
  checks.push(checkSandboxHealth());
  checks.push(checkWorktreeStorage(reaperMod?.readTempWorktreeStorage ?? (() => {
    throw new Error('worktree storage module unavailable');
  })));
  checks.push(checkGitLocks());
  checks.push(checkIngestDriftDoctor());

  // --- M33: plugin layer (read-only; discovery never executes plugin code) ---
  checks.push(pluginsCheck);
  checks.push(localInferenceCheck);

  // --- Async: provider registry ---
  try {
    const registry = await providers;
    if (!registry) throw new Error('Provider registry unavailable');
    // With every local endpoint down (the usual fresh install), one line says
    // so; a warning per endpoint would repeat the same fact three times.
    const anyLocalUp = registry.providers.some(p => p.up);
    const probed = registry.providers.map(p => `${p.id} ${p.url}`).join(', ');

    for (const provider of anyLocalUp ? registry.providers : []) {
      const id = `provider:${provider.id}`;
      const label = `Local provider: ${provider.id}`;
      if (provider.up) {
        const modelCount = provider.models.length;
        checks.push(
          check(
            id,
            label,
            'pass',
            `${provider.url} is up (${modelCount} model${modelCount !== 1 ? 's' : ''})`,
          ),
        );
      } else {
        const detail = provider.error
          ? `${provider.url} is down — ${provider.error}`
          : `${provider.url} is down`;
        let fixHint: string;
        if (provider.id === 'lmstudio') {
          fixHint = 'Start LM Studio and enable the local server';
        } else if (provider.id === 'ollama') {
          fixHint = 'Start Ollama: ollama serve';
        } else {
          fixHint = `Start the ${provider.id} provider`;
        }
        checks.push(check(id, label, 'warn', detail, fixHint));
      }
    }

    // No reachable local provider only limits local-first runs; connected CLI
    // accounts and the console still work. Warn, matching `ashlr preflight`.
    if (registry.activeProvider === null) {
      checks.push(
        check(
          'provider:active',
          'Active local provider',
          'warn',
          `No local provider is reachable (probed ${probed || 'none'}) — local-first runs need --allow-cloud or a local model`,
          'Start or install Ollama (ollama serve) or LM Studio, or use a connected Claude Code/Codex account',
        ),
      );
    } else {
      // activeProvider may be a local endpoint OR a cloud fallback (e.g.
      // 'anthropic' when its env key is set and locals are down). Label
      // accordingly so the status text is accurate.
      const isLocal = registry.providers.some(
        p => p.id === registry.activeProvider,
      );
      const detail = isLocal
        ? `Active provider: ${registry.activeProvider} (local)`
        : `Active provider: ${registry.activeProvider} (cloud fallback)`;
      checks.push(
        check(
          'provider:active',
          'Active provider',
          'pass',
          detail,
        ),
      );
    }
  } catch (err) {
    // Probe machinery itself failed — record as fail rather than crashing
    checks.push(
      check(
        'provider:registry',
        'Local provider registry',
        'fail',
        `Could not probe providers: ${String(err)}`,
        'Check network access and restart LM Studio / Ollama',
      ),
    );
  }

  // --- Summary ---
  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) {
    summary[c.status]++;
  }

  return {
    generatedAt: new Date().toISOString(),
    checks,
    summary,
  };
}
