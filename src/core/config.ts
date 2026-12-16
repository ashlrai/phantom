/**
 * Config + path constants for ashlr-hub.
 *
 * Handles reading, writing, and defaulting the ~/.ashlr/config.json file.
 * All ~ paths are expanded to the real homedir at module load time.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import type { AshlrConfig, TidyRule } from './types.js';
import { processAshlrHome } from './util/ashlr-home.js';
import { acquireLocalStoreLock, releaseLocalStoreLock } from './fleet/local-store-lock.js';
import { validateGatewayBaseUrl } from './run/gateway-target.js';
import { localInferenceConfigProblems, parseLocalInferenceConfig } from './run/local-inference.js';
import { parseLiveSources } from './usage/resource-live/config.js';
import { ownedByCurrentUser } from './util/stable-file-read.js';

// ---------------------------------------------------------------------------
// Path constants (exported, resolved immediately)
// ---------------------------------------------------------------------------

const HOME = homedir();

/** Absolute path to the hub's config/index home: ~/.ashlr */
export const CONFIG_DIR: string = join(HOME, '.ashlr');

/** Absolute path to the config file: ~/.ashlr/config.json */
export const CONFIG_PATH: string = join(CONFIG_DIR, 'config.json');

/** Absolute path to the index file: ~/.ashlr/index.json */
export const INDEX_PATH: string = join(CONFIG_DIR, 'index.json');

// ---------------------------------------------------------------------------
// Runtime path resolution
// ---------------------------------------------------------------------------
// The exported constants above are resolved once at module load for external
// consumers. The functions below re-resolve from homedir() at call time so a
// changed HOME (e.g. in tests, or a relocated home dir) is always honored.
// This keeps the public constants stable while making load/save correct under
// a moving HOME.

function resolveConfigDir(): string {
  return processAshlrHome();
}

/** Read `config.json` from an explicit directory. Does not create files or follow `$HOME`. */
export function loadConfigAt(configDir: string): AshlrConfig {
  const configPath = join(configDir, 'config.json');
  return existsSync(configPath) ? readConfig(configPath) : firstRunConfig();
}

function resolveConfigPath(): string {
  return join(resolveConfigDir(), 'config.json');
}

/**
 * Absolute path to the M26 self-improvement / meta-learning home:
 * `~/.ashlr/learn`. Re-resolved from `homedir()` at call time so tests that
 * relocate HOME work. This is the ONLY directory `ashlr reflect` writes to for
 * its reports/snapshots — it NEVER writes CONFIG_PATH / router policy / prompts.
 * This function does NOT create the directory; the learn store creates it lazily.
 */
export function learnDir(): string {
  return join(resolveConfigDir(), 'learn');
}

/**
 * Absolute path to the M27 quality / health-review home: `~/.ashlr/quality`.
 * Re-resolved from `homedir()` at call time so tests that relocate HOME work.
 * This is the ONLY directory `ashlr health` writes to for its HealthReport
 * snapshots (trend tracking) — it NEVER writes CONFIG_PATH / router policy /
 * prompts, and NEVER touches a user repo working tree. This function does NOT
 * create the directory; the quality store creates it lazily.
 */
export function qualityDir(): string {
  return join(resolveConfigDir(), 'quality');
}

/**
 * Absolute path to the M28 goal planning/tracking home: `~/.ashlr/goals`.
 * Re-resolved from `homedir()` at call time so tests that relocate HOME work.
 * This is the ONLY directory `ashlr goals` writes its planning/tracking data
 * to — it NEVER writes CONFIG_PATH / router policy / prompts, and NEVER touches
 * a user repo working tree. This function does NOT create the directory; the
 * goals store creates it lazily. Single source of truth for the ~/.ashlr root.
 */
export function goalsDir(): string {
  return join(resolveConfigDir(), 'goals');
}

/**
 * Absolute path to the M29 portfolio-digest home: `~/.ashlr/digests`.
 * Re-resolved from `homedir()` at call time so tests that relocate HOME work.
 * This is the ONLY directory `ashlr digest` writes to (JSON + markdown digest
 * artifacts for day-over-day trend) — it NEVER writes CONFIG_PATH / router
 * policy / prompts, and NEVER touches a user repo working tree. This function
 * does NOT create the directory; the digest store creates it lazily. Single
 * source of truth for the ~/.ashlr root.
 */
export function digestsDir(): string {
  return join(resolveConfigDir(), 'digests');
}

// ---------------------------------------------------------------------------
// Default tidy rules
// ---------------------------------------------------------------------------

/**
 * Conservative, opinionated rules for tidying loose top-level Desktop files.
 * Rules are applied in order — first match wins (enforced by the tidy engine).
 * Only moves clearly-typed files; ambiguous or structurally-important items
 * should be added to `keepers` instead.
 */
const DEFAULT_TIDY_RULES: TidyRule[] = [
  // ── Screenshots ──────────────────────────────────────────────────────────
  {
    match: 'Screenshot*',
    matchType: 'glob',
    dest: join(HOME, 'Desktop/Assets/Screenshots'),
    description: 'macOS screenshot files captured to Desktop',
  },
  {
    match: 'Screen Recording*',
    matchType: 'glob',
    dest: join(HOME, 'Desktop/Assets/Screenshots'),
    description: 'macOS screen recordings captured to Desktop',
  },

  // ── Images ────────────────────────────────────────────────────────────────
  {
    match: 'png',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose PNG images',
  },
  {
    match: 'jpg',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose JPEG images',
  },
  {
    match: 'jpeg',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose JPEG images',
  },
  {
    match: 'gif',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose GIF images',
  },
  {
    match: 'webp',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose WebP images',
  },
  {
    match: 'svg',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose SVG files',
  },
  {
    match: 'heic',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose HEIC images (iPhone captures)',
  },

  // ── Documents — PDF ───────────────────────────────────────────────────────
  {
    match: '*Invoice*',
    matchType: 'glob',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Invoice PDFs and documents',
  },
  {
    match: '*Receipt*',
    matchType: 'glob',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Receipt PDFs and documents',
  },
  {
    match: '*Contract*',
    matchType: 'glob',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Contract documents',
  },
  {
    match: 'pdf',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose PDF documents (generic catch-all for PDFs not matched above)',
  },

  // ── Documents — Office / text ─────────────────────────────────────────────
  {
    match: 'docx',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose Word documents',
  },
  {
    match: 'doc',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose Word documents (legacy format)',
  },
  {
    match: 'xlsx',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose Excel spreadsheets',
  },
  {
    match: 'xls',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose Excel spreadsheets (legacy format)',
  },
  {
    match: 'pptx',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose PowerPoint presentations',
  },
  {
    match: 'ppt',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose PowerPoint presentations (legacy format)',
  },
  {
    match: 'numbers',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose Numbers spreadsheets',
  },
  {
    match: 'pages',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose Pages documents',
  },
  {
    match: 'keynote',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Business'),
    description: 'Loose Keynote presentations',
  },

  // ── Notes / Markdown ──────────────────────────────────────────────────────
  {
    match: 'md',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Knowledge'),
    description: 'Loose Markdown notes and documents',
  },
  {
    match: 'txt',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Knowledge'),
    description: 'Loose plain-text notes',
  },
  {
    match: 'rtf',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Knowledge'),
    description: 'Loose RTF notes',
  },

  // ── Archives / downloads ──────────────────────────────────────────────────
  {
    match: 'zip',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/archive'),
    description: 'Loose ZIP archives (downloads, exports)',
  },
  {
    match: 'tar',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/archive'),
    description: 'Loose tar archives',
  },
  {
    match: 'gz',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/archive'),
    description: 'Loose gzip archives',
  },
  {
    match: 'dmg',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/archive'),
    description: 'Loose disk image installers',
  },
  {
    match: 'pkg',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/archive'),
    description: 'Loose macOS package installers',
  },

  // ── Audio / video ─────────────────────────────────────────────────────────
  {
    match: 'mp3',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose audio files',
  },
  {
    match: 'wav',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose WAV audio files',
  },
  {
    match: 'mp4',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose MP4 video files',
  },
  {
    match: 'mov',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose QuickTime video files',
  },
  {
    match: 'mkv',
    matchType: 'ext',
    dest: join(HOME, 'Desktop/Assets'),
    description: 'Loose MKV video files',
  },
];

// ---------------------------------------------------------------------------
// Category map (Desktop doc-folder categories; git-category entries come from
// the github/<category> subdirectory layout and are added dynamically in
// the index engine, but we seed the doc-folder ones here for tidy purposes).
// ---------------------------------------------------------------------------

const DEFAULT_CATEGORIES: Record<string, string> = {
  // Git repo categories (path-based; used by classify.ts to resolve category)
  'dev-tools': join(HOME, 'Desktop/github/dev-tools'),
  'side-projects': join(HOME, 'Desktop/github/side-projects'),
  'professional-tools': join(HOME, 'Desktop/github/professional-tools'),
  forks: join(HOME, 'Desktop/github/forks'),

  // Desktop document folders
  Business: join(HOME, 'Desktop/Business'),
  'Client-Work': join(HOME, 'Desktop/Client-Work'),
  'Product-Docs': join(HOME, 'Desktop/Product-Docs'),
  Knowledge: join(HOME, 'Desktop/Knowledge'),
  Assets: join(HOME, 'Desktop/Assets'),
  archive: join(HOME, 'Desktop/archive'),
};

// ---------------------------------------------------------------------------
// Keeper list
// These basenames / absolute paths must NEVER be moved or deleted by tidy.
// Ships generic only: every install writes this list into its own
// ~/.ashlr/config.json, so personal file or folder names never belong here.
// Add your own keepers in that file.
// ---------------------------------------------------------------------------

const DEFAULT_KEEPERS: string[] = [
  'github',
];

// ---------------------------------------------------------------------------
// defaultConfig()
// ---------------------------------------------------------------------------

/**
 * Produce a sensible default AshlrConfig for a fresh install.
 * All paths are resolved to absolute values (no ~ remaining).
 */
export function defaultConfig(): AshlrConfig {
  return {
    version: 1,
    roots: [
      join(HOME, 'Desktop/github'),
      join(HOME, 'Desktop'),
    ],
    editor: 'cursor',
    staleDays: 30,
    categories: DEFAULT_CATEGORIES,
    tidyRules: DEFAULT_TIDY_RULES,
    keepers: DEFAULT_KEEPERS,
    models: {
      lmstudio: 'http://localhost:1234',
      ollama: 'http://localhost:11434',
      providerChain: ['lmstudio', 'ollama', 'anthropic'],
    },
    telemetry: {},
    tools: {},
    // M33: plugin system defaults — DEFAULT EMPTY (enabled:[] = no plugins load).
    plugins: {
      enabled: [],
      settings: {},
      integrity: {},
    },
    // M109: user identity — absent by default (opt-in per machine).
    // Set cfg.user.id to your email and cfg.user.name to your display name;
    // the cofounder sets theirs on their machine. Fleet work created on this
    // machine is then stamped with this owner and attributed in pulse team views.
    // user: { id: 'you@example.com', name: 'Your Name' },

    // M111: multi-machine work-queue coordination — absent by default (single-machine).
    // trustedCoherentStorage defaults to false. To enable authority on a
    // verified coherent shared filesystem (not iCloud/Dropbox), set e.g.:
    //   fleet: { sharedQueue: { mode: 'filesystem', path: '/path/to/shared/folder', trustedCoherentStorage: true } }
    // This operator attestation is separate from local filesystem probing,
    // which cannot establish cross-host linearizability.
    // machineId defaults to os.hostname() when not explicitly set.
    // fleet: { sharedQueue: { mode: 'off', trustedCoherentStorage: false } },

    // M124: value filter gate — drop items below this value threshold before
    // the fleet selects work. Default 2 drops value-1 trivia. Configurable:
    //
    //   "foundry": { "minItemValue": 3 }   ← raise the bar further
    //   "foundry": { "minItemValue": 1 }   ← disable (allow all values)
    //
    // Goal focus mode is default-on: when 4+ repo-bound active goals already
    // have concrete pending/in-progress milestones, autonomous producers defer
    // new planning/invent expansion until existing goals close. Opt out with:
    //   "foundry": { "goalFocusMode": false }
    //
    // M115: local-coder (Ollama) fleet engine — FREE, unlimited, mid-tier.
    // Activate on any machine running Ollama by adding to ~/.ashlr/config.json:
    //
    //   "foundry": {
    //     "allowedBackends": ["builtin", "local-coder", "claude"],
    //     "models": { "local-coder": "qwen2.5:72b-instruct-q4_K_M" }
    //   }
    //
    // Upgrade coding quality: `ollama pull qwen2.5-coder:32b` then set:
    //   "models": { "local-coder": "qwen2.5-coder:32b" }
    //
    // The router (M115) automatically prefers local-coder for bulk items and
    // reserves frontier (claude/codex) for hard items (effort≥4 or score≥8)
    // and escalation re-tries. local-coder is mid-tier: branch-eligible but
    // NEVER granted merge-to-main authority (frontier-only gate).
  };
}

// ---------------------------------------------------------------------------
// firstRunConfig() — portable defaults for the config file a fresh install writes
// ---------------------------------------------------------------------------

/**
 * Code folders probed (relative to home) when the macOS-style default layout
 * (~/Desktop/github) is absent. Order is the tie-break: every
 * existing folder becomes a root, in this order. `~/github` is deliberately
 * absent: the index treats any root named `github` as a category container
 * (`github/<category>/<repo>`), which would skip the flat `~/github/<repo>`
 * layout people usually have there.
 */
export const FALLBACK_CODE_DIRS: readonly string[] = [
  'code',
  'src',
  'projects',
  'dev',
  'Developer',
  'repos',
];

export interface FirstRunProbe {
  /** Home directory to resolve candidate folders against. Default: homedir(). */
  home?: string;
  /** Directory existence check. Default: fs.existsSync. */
  exists?: (path: string) => boolean;
}

/**
 * Roots for a fresh config, chosen from folders that actually exist so a new
 * Linux/Windows machine does not start with two "missing" roots.
 *
 * - `~/Desktop/github` (category container) first, then `~/Desktop`, exactly
 *   as defaultConfig() lists them, each kept only when it exists. When
 *   `~/Desktop/github` exists that is the whole answer (unchanged behavior).
 * - Otherwise every existing FALLBACK_CODE_DIRS entry follows, in order. They come after
 *   `~/Desktop` on purpose: tidy works on the first non-github root, and that
 *   must stay the Desktop, never a code folder.
 * - Nothing found: no roots. `ashlr status` then says "no roots configured"
 *   and prints the `ashlr config set roots` fix instead of listing phantoms.
 */
export function detectDefaultRoots(probe: FirstRunProbe = {}): string[] {
  const home = probe.home ?? homedir();
  const exists = probe.exists ?? existsSync;
  const desktopGithub = join(home, 'Desktop', 'github');
  const desktop = join(home, 'Desktop');
  const roots: string[] = [];
  if (exists(desktopGithub)) roots.push(desktopGithub);
  if (exists(desktop)) roots.push(desktop);
  // The classic layout is present: keep exactly the classic roots.
  if (roots[0] === desktopGithub) return roots;
  for (const rel of FALLBACK_CODE_DIRS) {
    const candidate = join(home, rel);
    if (exists(candidate)) roots.push(candidate);
  }
  return roots;
}

/**
 * The config a first run writes to ~/.ashlr/config.json: defaultConfig() with
 * roots probed by detectDefaultRoots(), and no tidy rules when there is no
 * ~/Desktop (the default rules only move files into ~/Desktop/* folders).
 * Only used where no config file exists yet; a saved config is never
 * rewritten, and defaultConfig() itself stays filesystem-independent.
 */
export function firstRunConfig(probe: FirstRunProbe = {}): AshlrConfig {
  const home = probe.home ?? homedir();
  const exists = probe.exists ?? existsSync;
  const base = defaultConfig();
  return {
    ...base,
    roots: detectDefaultRoots({ home, exists }),
    tidyRules: exists(join(home, 'Desktop')) ? base.tidyRules : [],
  };
}

// ---------------------------------------------------------------------------
// Deep merge helper
// ---------------------------------------------------------------------------

/**
 * Recursively merge `override` on top of `base`.
 * Arrays from `override` replace those in `base` entirely (no concat) —
 * this lets users fully replace roots/keepers/tidyRules in their config file.
 * Plain objects are merged recursively; all other values override directly.
 */
function deepMerge<T extends object>(base: T, override: Partial<T>): T {
  const result: Record<string, unknown> = { ...base } as Record<string, unknown>;

  for (const key of Object.keys(override) as Array<keyof T>) {
    const baseVal = base[key];
    const overVal = override[key];

    if (
      overVal !== null &&
      overVal !== undefined &&
      typeof overVal === 'object' &&
      !Array.isArray(overVal) &&
      typeof baseVal === 'object' &&
      baseVal !== null &&
      !Array.isArray(baseVal)
    ) {
      // Both sides are plain objects — recurse
      result[key as string] = deepMerge(
        baseVal as object,
        overVal as Partial<object>,
      );
    } else if (overVal !== undefined) {
      // Array, primitive, or null — take override's value
      result[key as string] = overVal;
    }
  }

  return result as T;
}

const EXECUTION_IDENTITY_REF_RE = /^eid_[0-9a-f]{32}$/;
const EXECUTION_LOCATOR_REF_RE = /^erl_[0-9a-f]{32}$/;
const EXECUTION_IDENTITY_ENGINES = new Set([
  'builtin', 'local-coder', 'ashlrcode', 'aw', 'claude', 'codex', 'hermes',
  'kimi', 'nim', 'opencode', 'meta-muse', 'grok',
]);

function sanitizeLiveSourcesConfigBoundary(config: AshlrConfig): AshlrConfig {
  if (config.usage !== undefined) {
    const parsed = parseLiveSources(config.usage?.liveSources);
    config.usage = parsed.success ? { liveSources: parsed.data } : {};
  }
  return config;
}

/**
 * Public config boundary for Execution Identity V1.
 *
 * Persisted config is untrusted JSON and deepMerge intentionally preserves
 * extension keys. This one security-sensitive block is therefore reconstructed
 * from its public allowlist before loadConfig* returns it or saveConfig writes
 * it. Raw locators, env names, account labels, emails, and Phantom references
 * belong only in the separate internal 0600 private store.
 */
function sanitizeExecutionIdentityConfigBoundary(config: AshlrConfig): AshlrConfig {
  const rawFeature = (config.foundry as Record<string, unknown> | undefined)?.['executionIdentityV1'];
  if (rawFeature === undefined) return config;
  const feature = rawFeature !== null && typeof rawFeature === 'object' && !Array.isArray(rawFeature)
    ? rawFeature as Record<string, unknown>
    : {};
  let invalid = rawFeature === null || typeof rawFeature !== 'object' || Array.isArray(rawFeature) ||
    Object.keys(feature).some((key) => !['enabled', 'shadowOnly', 'identities'].includes(key));
  const safeIdentities: NonNullable<NonNullable<AshlrConfig['foundry']>['executionIdentityV1']>['identities'] = [];
  const rawIdentities = feature['identities'];
  if (Array.isArray(rawIdentities)) {
    for (const value of rawIdentities.slice(0, 32)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) { invalid = true; continue; }
      const row = value as Record<string, unknown>;
      if (Object.keys(row).some((key) => !['ref', 'engine', 'privateRuntimeLocatorRef', 'plan'].includes(key))) {
        invalid = true;
        continue;
      }
      const ref = row['ref'];
      const engine = row['engine'];
      const locatorRef = row['privateRuntimeLocatorRef'];
      const rawPlan = row['plan'];
      if (typeof ref !== 'string' || !EXECUTION_IDENTITY_REF_RE.test(ref) ||
          typeof engine !== 'string' || !EXECUTION_IDENTITY_ENGINES.has(engine) ||
          typeof locatorRef !== 'string' || !EXECUTION_LOCATOR_REF_RE.test(locatorRef) ||
          rawPlan === null || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
        invalid = true;
        continue;
      }
      const plan = rawPlan as Record<string, unknown>;
      if (Object.keys(plan).some((key) => !['kind', 'class', 'maxConcurrent'].includes(key))) {
        invalid = true;
        continue;
      }
      const maxConcurrent = plan['maxConcurrent'];
      // A configured preference is not proof of observed execution capacity.
      const validPositiveConcurrent = Number.isSafeInteger(maxConcurrent) && Number(maxConcurrent) >= 1;
      let safePlan: NonNullable<typeof safeIdentities>[number]['plan'] | null = null;
      if (plan['kind'] === 'subscription' &&
          (plan['class'] === 'codex-max' || plan['class'] === 'codex-custom') &&
          validPositiveConcurrent) {
        safePlan = { kind: 'subscription', class: plan['class'], maxConcurrent: Number(maxConcurrent) };
      } else if (plan['kind'] === 'agent-credit' && plan['class'] === 'claude-agent-sdk-credit' &&
          validPositiveConcurrent) {
        safePlan = { kind: 'agent-credit', class: 'claude-agent-sdk-credit', maxConcurrent: Number(maxConcurrent) };
      } else if (plan['kind'] === 'interactive-reserved' && plan['class'] === 'claude-max' && maxConcurrent === 0) {
        safePlan = { kind: 'interactive-reserved', class: 'claude-max', maxConcurrent: 0 };
      } else if (plan['kind'] === 'local' && plan['class'] === 'local-runtime' && validPositiveConcurrent) {
        safePlan = { kind: 'local', class: 'local-runtime', maxConcurrent: Number(maxConcurrent) };
      } else if (plan['kind'] === 'metered' && plan['class'] === 'api-metered' && validPositiveConcurrent) {
        safePlan = { kind: 'metered', class: 'api-metered', maxConcurrent: Number(maxConcurrent) };
      }
      if (!safePlan) { invalid = true; continue; }
      safeIdentities.push({
        ref,
        engine: engine as NonNullable<typeof safeIdentities>[number]['engine'],
        privateRuntimeLocatorRef: locatorRef,
        plan: safePlan,
      });
    }
  } else if (rawIdentities !== undefined) invalid = true;
  if (Array.isArray(rawIdentities) && (rawIdentities.length === 0 || rawIdentities.length > 32)) invalid = true;
  const safeFeature: NonNullable<NonNullable<AshlrConfig['foundry']>['executionIdentityV1']> = {
    ...(feature['enabled'] === true ? { enabled: true } : {}),
    ...(feature['shadowOnly'] === true ? { shadowOnly: true } : {}),
    ...(!invalid && safeIdentities.length > 0 ? { identities: safeIdentities } : {}),
  };
  return {
    ...config,
    foundry: {
      ...config.foundry,
      executionIdentityV1: safeFeature,
    },
  };
}

// ---------------------------------------------------------------------------
// M340b: config-load-time foundry key check
// ---------------------------------------------------------------------------
// schema/config.schema.json declares `foundry` with additionalProperties:true
// (many real foundry keys are read via untyped `(cfg.foundry as
// Record<string, unknown>)?.['x']` casts and are not — or not yet — modeled
// in AshlrConfig['foundry']), so the JSON schema alone cannot catch a typo'd
// key. A separate on-demand check already exists (KNOWN_FOUNDRY_KEYS in
// src/core/effective-config.ts, surfaced via `ashlr config effective` / the
// web API), but it only runs when explicitly invoked — a typo is silent on
// every ordinary `loadConfig()` call otherwise. This mirrors that check at
// actual config-load time so it fires on every CLI invocation, not just the
// on-demand snapshot.
//
// This list is the UNION of AshlrConfig['foundry'] (src/core/types.ts) and
// KNOWN_FOUNDRY_KEYS (src/core/effective-config.ts) as of M340b, plus four
// keys confirmed live-read (productionVelocity, proposalRepair,
// repairHandoffV2Write, repairHandoffV2Activation) that were missing from
// effective-config.ts's list and would otherwise false-positive there. The
// two lists are intentionally NOT unified into one shared export yet — doing
// so touches src/core/effective-config.ts, owned by a different pass at the
// time this list was written. Regenerate this file's list, and reconcile
// against effective-config.ts's KNOWN_FOUNDRY_KEYS, with:
//   grep -rhoE "foundry\??\.[a-zA-Z]+|foundry[^;]{0,60}\[['\"][a-zA-Z]+['\"]\]" src/
const KNOWN_FOUNDRY_KEYS: ReadonlySet<string> = new Set([
  'acePlaybook', 'allowedBackends', 'antiClog', 'ashlrcodeExecutor',
  'askBorderlineReview', 'autoArchiveAfterRejects', 'autoMerge',
  'autonomyControlLoop', 'bestOfN', 'bestOfNCandidates', 'bestOfNMinItemScore',
  'blastRadius', 'browserVerify', 'cascade', 'claude5', 'claudeResource',
  'completenessGate', 'confinement', 'counterfactual', 'counterfactualSampleCap',
  'diffSafety', 'dispatchRetries', 'edvUnverifiedWeight', 'edvVerify',
  'engineFallbackOrder', 'engines', 'eventBus', 'executionIdentityV1', 'fabric', 'feedbackEnabled',
  'fleetMcp', 'generative', 'goalFocusActiveThreshold', 'goalFocusMode', 'goalPreferences', 'leaderPreferences',
  'goalPlanning', 'grok', 'intelligence', 'inventPerCycle', 'judgeAllowedBackends',
  'judgePerPass', 'killSwitch', 'kimi', 'learnedRouting', 'limits', 'local',
  // `localOnly` is the enforced local-only mode (src/core/policy/local-only.ts
  // and types.ts's FoundryConfig). It must appear in BOTH key sets: this one
  // warns on every config load, effective-config.ts's only on an explicit
  // `ashlr config effective`. Registering it in one and not the other is why a
  // correctly-configured local-only fleet printed a typo warning on boot.
  'localContext', 'localModel', 'localOnly', 'localization', 'managerJudgeEngine',
  'managerJudgeModel', 'mergeAuthority', 'minItemValue', 'modelGranularRouting',
  'modelRacing', 'models', 'nim', 'ollamaBaseUrl', 'outcomeWatcher',
  'productionVelocity', 'proposalRepair', 'proposalTtlDays', 'pulseEmit',
  'redTeam', 'regressionSentinel', 'repairHandoffV2Activation',
  'repairHandoffV2Write', 'repoMap', 'resourceAwareDispatch',
  'resourceOverrides', 'routingPolicy', 'runOutputPersistence', 'sandboxExternal',
  'scanDependencyBumps', 'scanDeps', 'scanHygiene', 'scanLint', 'scanTodos',
  'selfHeal', 'selfImprove', 'simpleConductor', 'skillLibrary', 'specContract',
  'stallIdleMs', 'strategistModel', 'subscriptionMaxPercent', 'tasteCritic',
  'testSupplyApply', 'timeoutMs', 'usePhantom', 'verifyToGreen', 'visualGrounding',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Non-fatal typo guard: warn (never throw) when the raw persisted config's
 * `foundry` block has a key this version does not recognize. A silently-off
 * capability (a typo'd flag that just never triggers) is the worst failure
 * mode for a fleet whose whole job is autonomous operation — this makes the
 * typo visible on every load instead of only when `ashlr config effective`
 * is explicitly run.
 */
function warnUnknownFoundryKeys(parsed: Record<string, unknown>, configPath: string): void {
  const foundry = parsed['foundry'];
  if (!isPlainObject(foundry)) return;
  const unknown = Object.keys(foundry).filter((k) => !KNOWN_FOUNDRY_KEYS.has(k)).sort();
  if (unknown.length === 0) return;
  console.warn(
    `[ashlr] Warning: ${configPath} has foundry key(s) not recognized by this Phantom version ` +
    `(typo, removed, or consumed by an external tool?): ${unknown.join(', ')}`,
  );
}

// ---------------------------------------------------------------------------
// loadConfig()
// ---------------------------------------------------------------------------

function configShellPath(path: string): string {
  return process.platform === 'win32'
    ? `'${path.replaceAll("'", "''")}'`
    : `'${path.replaceAll("'", "'\\''")}'`;
}

function editConfigCommand(path: string): string {
  return `${process.platform === 'win32' ? 'notepad' : 'vi'} ${configShellPath(path)}`;
}

function readConfigObject(configPath: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const path = configShellPath(configPath);
    if (code === 'EACCES' || code === 'EPERM') {
      const fix = process.platform === 'win32' ? `Get-Acl -LiteralPath ${path}` : `chmod u+r ${path}`;
      const hint = process.platform === 'win32' ? 'to check which account can read it' : 'if you own the file';
      throw new Error(`Could not read config at ${configPath} because access was denied. Run \`${fix}\` ${hint}.`);
    }
    const inspect = process.platform === 'win32' ? `Get-Item -LiteralPath ${path}` : `ls -ld ${path}`;
    throw new Error(`Could not read config at ${configPath} (${code ?? 'file read failed'}). Run \`${inspect}\` and make sure the path points to a readable file.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Config file at ${configPath} is not valid JSON. Run \`${editConfigCommand(configPath)}\` and correct the JSON syntax.`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Config file at ${configPath} does not contain a JSON object. Run \`${editConfigCommand(configPath)}\` and put the settings inside { }.`);
  }
  return parsed;
}

function readConfig(configPath: string, strict = false): AshlrConfig {
  let parsed: Record<string, unknown>;
  try {
    parsed = readConfigObject(configPath);
  } catch (error) {
    const message = (error as Error).message;
    if (strict) throw new Error(`[ashlr] Refusing autonomous activation. ${message}`, { cause: error });
    console.warn(`[ashlr] Warning: ${message} Using defaults.`);
    return defaultConfig();
  }

  warnUnknownFoundryKeys(parsed, configPath);
  validateConfigBlocks(parsed, configPath, strict);

  // Deep-merge the user's persisted config over the defaults so newly-added
  // fields always have a value even on older config files.
  return sanitizeLiveSourcesConfigBoundary(sanitizeExecutionIdentityConfigBoundary(
    deepMerge(defaultConfig(), parsed as Partial<AshlrConfig>),
  ));
}

/**
 * Read config without creating directories, seeding defaults, or repairing
 * state. A missing config resolves to in-memory defaults only.
 */
export function loadConfigReadOnly(): AshlrConfig {
  const configPath = resolveConfigPath();
  return existsSync(configPath) ? readConfig(configPath) : firstRunConfig();
}

/**
 * Activation-only read. Like loadConfigReadOnly(), it never writes, but any
 * malformed or unreadable existing config is a hard refusal instead of a
 * fallback to synthetic defaults. A genuinely absent config remains the
 * documented default configuration.
 */
export function loadConfigReadOnlyStrict(): AshlrConfig {
  const configPath = resolveConfigPath();
  return existsSync(configPath) ? readConfig(configPath, true) : defaultConfig();
}

/**
 * Load config from CONFIG_PATH.
 * - If CONFIG_DIR does not exist, creates it.
 * - If CONFIG_PATH does not exist, writes firstRunConfig() (defaults with roots
 *   probed from folders that exist) and returns it.
 * - Otherwise, reads the file, JSON-parses it, deep-merges over defaultConfig()
 *   (so new keys added in future versions are always present), and returns.
 * - On parse error, logs a warning and falls back to the default config
 *   (we intentionally do NOT overwrite the user's potentially-fixable file).
 */
export function loadConfig(): AshlrConfig {
  const configDir = resolveConfigDir();
  const configPath = resolveConfigPath();

  // Ensure the config directory exists
  if (!existsSync(configDir)) {
    mkdirSync(configDir, { recursive: true });
  }

  // If the config file does not exist, bootstrap it with defaults
  if (!existsSync(configPath)) {
    const defaults = firstRunConfig();
    saveConfig(defaults);
    return defaults;
  }

  return readConfig(configPath);
}

// ---------------------------------------------------------------------------
// saveConfig()
// ---------------------------------------------------------------------------

type FileStat = Stats;

function sameFile(left: FileStat, right: FileStat): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}


function privateMode(stat: FileStat): boolean {
  return process.platform === 'win32' || (Number(stat.mode) & 0o077) === 0;
}

function migratableMode(stat: FileStat): boolean {
  return process.platform === 'win32' || (Number(stat.mode) & 0o022) === 0;
}

/**
 * Refusal for a config path that fails the ownership/link/mode checks. Says
 * what the check requires and the command to inspect or repair it; chmod is
 * only offered where the mode check applies (not on Windows).
 */
function unsafeConfigPathError(kind: 'directory' | 'file', verb: 'use' | 'replace', path: string): Error {
  const quoted = configShellPath(path);
  const inspect = process.platform === 'win32' ? `Get-Item -LiteralPath ${quoted}` : `ls -ld ${quoted}`;
  const repair = process.platform === 'win32' ? '' : `; if it is yours, run \`chmod ${kind === 'directory' ? '700' : '600'} ${quoted}\``;
  const shape = kind === 'directory' ? 'a real directory' : 'a regular file with one link';
  return new Error(
    `[ashlr] Refusing to ${verb} unsafe config ${kind}: ${path}. It must be ${shape}, owned by you, not a symlink, ` +
    `and not writable by group or others. Inspect it with \`${inspect}\`${repair}; ` +
    'if it is not yours, move it aside and re-run so Phantom recreates it.',
  );
}

/**
 * Refusal for a save that saw the config path change underneath it (another
 * program replaced or relinked it). Nothing was written, so retrying is safe.
 */
function configChangedError(what: string, path: string): Error {
  return new Error(
    `[ashlr] ${what}: ${path}. Another program changed it mid-save, so nothing was written. ` +
    `Re-run the command; if it repeats, check for symlinks or another tool writing there with \`ls -la ${configShellPath(path)}\`.`,
  );
}

function directoryOpenFlags(): number {
  return fsConstants.O_RDONLY |
    (process.platform === 'win32' ? 0 : fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
}

function secureConfigDirectory(configDir: string): { fd?: number; stat: FileStat } {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const before = lstatSync(configDir);
  if (
    before.isSymbolicLink() ||
    !before.isDirectory() ||
    !ownedByCurrentUser(before.uid) ||
    !migratableMode(before)
  ) {
    throw unsafeConfigPathError('directory', 'use', configDir);
  }

  // Node cannot open directories as file descriptors on every supported
  // Windows filesystem. Atomic replacement still applies there; the POSIX
  // descriptor binding and directory fsync are additional guarantees.
  if (process.platform === 'win32') return { stat: before };

  const fd = openSync(configDir, directoryOpenFlags());
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || !sameFile(before, opened)) {
      throw configChangedError('Config directory changed while opening it', configDir);
    }
    fchmodSync(fd, 0o700);
    const after = fstatSync(fd);
    const namedAfter = lstatSync(configDir);
    if (
      !sameFile(before, after) ||
      !sameFile(after, namedAfter) ||
      !after.isDirectory() ||
      !ownedByCurrentUser(after.uid) ||
      !privateMode(after)
    ) {
      throw configChangedError('Config directory changed while securing it', configDir);
    }
    return { fd, stat: after };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

function secureExistingConfig(configPath: string): FileStat | undefined {
  let before: FileStat;
  try {
    before = lstatSync(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }

  if (
    before.isSymbolicLink() ||
    !before.isFile() ||
    Number(before.nlink) !== 1 ||
    !ownedByCurrentUser(before.uid) ||
    !migratableMode(before)
  ) {
    throw unsafeConfigPathError('file', 'replace', configPath);
  }

  if (process.platform === 'win32') return before;

  const fd = openSync(configPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || !sameFile(before, opened)) {
      throw configChangedError('Config file changed while opening it', configPath);
    }
    const after = fstatSync(fd);
    const namedAfter = lstatSync(configPath);
    if (
      !sameFile(before, after) ||
      !sameFile(after, namedAfter) ||
      !after.isFile() ||
      Number(after.nlink) !== 1 ||
      !ownedByCurrentUser(after.uid) ||
      !migratableMode(after)
    ) {
      throw configChangedError('Config file changed while securing it', configPath);
    }
    return after;
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) {
      throw new Error('[ashlr] Config write made no progress, so the existing config was kept. The disk may be full: check free space with `df -h`, then re-run.');
    }
    offset += written;
  }
}

function currentConfigMatches(configPath: string, expected: FileStat | undefined): boolean {
  try {
    const current = lstatSync(configPath);
    return expected !== undefined &&
      !current.isSymbolicLink() &&
      current.isFile() &&
      Number(current.nlink) === 1 &&
      ownedByCurrentUser(current.uid) &&
      migratableMode(current) &&
      sameFile(expected, current);
  } catch (err) {
    return expected === undefined && (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

// ---------------------------------------------------------------------------
// foundry.subscriptionMaxPercent — ONE clamp, used by every reader
// ---------------------------------------------------------------------------

/**
 * Default subscription-window throttle percentage when none is configured.
 * A subscription engine is skipped once a KNOWN window reading reaches this.
 */
export const SUBSCRIPTION_MAX_PERCENT_DEFAULT = 90;

/**
 * Resolve `cfg.foundry.subscriptionMaxPercent` to an effective percentage.
 *
 * Clamped to [1, 100] because both ends are footguns: 0 or negative would
 * disable the throttle entirely (everything is "under 0%") and anything above
 * 100 could never fire. A missing or non-finite value falls back to
 * {@link SUBSCRIPTION_MAX_PERCENT_DEFAULT}.
 *
 * This is the SINGLE definition of that rule. Before V2 the same expression
 * was inlined behind an untyped cast in `daemon/loop.ts`, `fleet/router.ts`,
 * and `fabric/gateway.ts`; those readers now call this instead so the throttle
 * cannot mean different things in different code paths.
 *
 * @param source the config (or just its `foundry` block) to read, or a raw
 *   candidate value — a per-call override, e.g. the fabric gateway's `ctx`.
 */
export function resolveSubscriptionMaxPercent(
  source: { foundry?: { subscriptionMaxPercent?: number } } | number | null | undefined,
  fallback: number = SUBSCRIPTION_MAX_PERCENT_DEFAULT,
): number {
  const raw = typeof source === 'number'
    ? source
    : source?.foundry?.subscriptionMaxPercent;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(100, Math.max(1, raw));
}

/**
 * Persist `c` to CONFIG_PATH as pretty-printed JSON.
 * Creates CONFIG_DIR if needed, then durably replaces the config through a
 * private, same-directory temporary file. Existing owner-controlled installs
 * with legacy read permissions are tightened in place before migration.
 */
export function saveConfig(c: AshlrConfig): void {
  const configDir = resolveConfigDir();
  const configPath = resolveConfigPath();
  const bytes = Buffer.from(
    JSON.stringify(sanitizeLiveSourcesConfigBoundary(sanitizeExecutionIdentityConfigBoundary(c)), null, 2) + '\n',
    'utf8',
  );
  const securedDirectory = secureConfigDirectory(configDir);
  const directory = securedDirectory.stat;
  const directoryFd = securedDirectory.fd;
  const lock = acquireLocalStoreLock(join(configDir, '.config-write.lock'));
  if (!lock) {
    if (directoryFd !== undefined) closeSync(directoryFd);
    throw new Error(
      '[ashlr] Config is being updated by another process, so this change was not saved. ' +
      'Wait for the other phm command to finish, then re-run this one.',
    );
  }
  let tempFd: number | undefined;
  let tempPath: string | undefined;

  try {
    const existingConfig = secureExistingConfig(configPath);

    tempPath = join(configDir, `.config.json.${process.pid}.${randomUUID()}.tmp`);
    tempFd = openSync(
      tempPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    if (process.platform !== 'win32') fchmodSync(tempFd, 0o600);
    const openedTemp = fstatSync(tempFd);
    if (!openedTemp.isFile() || Number(openedTemp.nlink) !== 1 || !ownedByCurrentUser(openedTemp.uid) || !privateMode(openedTemp)) {
      throw new Error('[ashlr] Refusing to write unsafe config temporary file');
    }

    writeAll(tempFd, bytes);
    fsyncSync(tempFd);
    const writtenTemp = fstatSync(tempFd);
    const namedTemp = lstatSync(tempPath);
    const currentDirectory = lstatSync(configDir);
    if (
      writtenTemp.size !== bytes.length ||
      !sameFile(openedTemp, writtenTemp) ||
      Number(writtenTemp.nlink) !== 1 ||
      !ownedByCurrentUser(writtenTemp.uid) ||
      !privateMode(writtenTemp) ||
      namedTemp.isSymbolicLink() ||
      !namedTemp.isFile() ||
      !sameFile(writtenTemp, namedTemp) ||
      !sameFile(directory, currentDirectory) ||
      !privateMode(currentDirectory) ||
      !currentConfigMatches(configPath, existingConfig)
    ) {
      throw configChangedError('Config paths changed during save', configDir);
    }

    closeSync(tempFd);
    tempFd = undefined;
    renameSync(tempPath, configPath);
    const installed = lstatSync(configPath);
    const directoryAfterRename = lstatSync(configDir);
    if (
      installed.isSymbolicLink() ||
      !installed.isFile() ||
      Number(installed.nlink) !== 1 ||
      !ownedByCurrentUser(installed.uid) ||
      !sameFile(writtenTemp, installed) ||
      !privateMode(installed) ||
      !sameFile(directory, directoryAfterRename)
    ) {
      // The rename already happened, so unlike the earlier checks this one
      // cannot promise nothing was written.
      throw new Error(
        `[ashlr] Config installation identity check failed: ${configPath}. The new config was moved into place, ` +
        'but the installed file is not the one just written, so another program may have replaced it. ' +
        `Inspect it with \`ls -la ${configShellPath(configPath)}\`, then re-run the command.`,
      );
    }
    tempPath = undefined;

    // Directory fsync is not supported by Windows; the atomic replacement is.
    if (directoryFd !== undefined) fsyncSync(directoryFd);
  } finally {
    if (tempFd !== undefined) {
      try { closeSync(tempFd); } catch { /* preserve the persistence error */ }
    }
    if (tempPath !== undefined) {
      try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
    }
    releaseLocalStoreLock(lock);
    if (directoryFd !== undefined) {
      try { closeSync(directoryFd); } catch { /* all durable work is already complete */ }
    }
  }
}

// ---------------------------------------------------------------------------
// gateways: opt-in governed-client gateway targets (type only, not wired)
// ---------------------------------------------------------------------------
//
// Top-level `gateways` block in ~/.ashlr/config.json. Absent by default:
// defaultConfig() and firstRunConfig() never emit it, so every governed client
// keeps its first-party endpoint. Validation lives in
// src/core/run/gateway-target.ts. No client reads this block yet, and no
// environment variable (ANTHROPIC_BASE_URL, OPENAI_BASE_URL) ever selects a
// gateway. Custom CA and extra headers are deliberately not part of the shape.

/** Governed clients that may later opt in to a gateway. */
export const GATEWAY_CLIENT_IDS = ['anthropic', 'openaiAgents'] as const;
export type GatewayClientId = (typeof GATEWAY_CLIENT_IDS)[number];

/** One client's gateway opt-in. */
export interface GatewayEntryConfig {
  /** Must be literally `true` to opt in; anything else keeps first-party. */
  enabled?: boolean;
  /** Origin plus optional path prefix, for example `https://gw.example.com/anthropic`. */
  baseUrl?: string;
  /**
   * Exact `host:port` entries, for example `gw.example.com:443`. Required for
   * any non-loopback target. No wildcards, no suffix matching.
   */
  allowedHosts?: readonly string[];
}

/** Top-level `gateways` block. Absent means first-party for every client. */
export type GatewaysConfig = Partial<Record<GatewayClientId, GatewayEntryConfig>>;

/** AshlrConfig as read from disk, with the optional `gateways` block. */
export type AshlrConfigWithGateways = AshlrConfig & { gateways?: GatewaysConfig };

// ---------------------------------------------------------------------------
// gateways: load-time validation (clear, value-free errors)
// ---------------------------------------------------------------------------

const GATEWAY_ENTRY_KEYS: ReadonlySet<string> = new Set(['enabled', 'baseUrl', 'allowedHosts']);

/**
 * Validate a raw top-level `gateways` value as read from disk. Absent (or
 * null) is a no-op and returns []. Each problem names only the fixed client
 * id or field and a closed reason code; config values (URLs, hosts, unknown
 * key names) are never echoed, because a mistaken URL can carry userinfo or a
 * key. Disabled entries are checked too, so a typo surfaces before opt-in.
 */
export function gatewaysConfigProblems(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return ['gateways: must be an object'];
  const problems: string[] = [];
  const block = value as Record<string, unknown>;
  const unknownClients = Object.keys(block).filter((k) => !(GATEWAY_CLIENT_IDS as readonly string[]).includes(k)).length;
  if (unknownClients) {
    problems.push(`gateways: ${unknownClients} unrecognized client key(s); supported: ${GATEWAY_CLIENT_IDS.join(', ')}`);
  }
  for (const client of GATEWAY_CLIENT_IDS) {
    if (!Object.prototype.hasOwnProperty.call(block, client)) continue;
    const entry = block[client];
    const label = `gateways.${client}`;
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== 'object' || Array.isArray(entry)) { problems.push(`${label}: must be an object`); continue; }
    const fields = entry as Record<string, unknown>;
    const unknownKeys = Object.keys(fields).filter((k) => !GATEWAY_ENTRY_KEYS.has(k)).length;
    if (unknownKeys) {
      problems.push(`${label}: ${unknownKeys} unrecognized key(s); supported: enabled, baseUrl, allowedHosts (custom CA and extra headers are not supported)`);
    }
    if (fields['enabled'] !== undefined && typeof fields['enabled'] !== 'boolean') {
      problems.push(`${label}.enabled: must be true or false`);
    }
    if (fields['enabled'] === true && fields['baseUrl'] === undefined) {
      problems.push(`${label}.baseUrl: required when enabled`);
      continue;
    }
    if (fields['baseUrl'] !== undefined || fields['allowedHosts'] !== undefined) {
      const checked = validateGatewayBaseUrl(client, fields['baseUrl'], fields['allowedHosts']);
      if (!checked.ok) problems.push(`${label}: ${checked.reason}`);
    }
  }
  return problems;
}

function validateConfigBlocks(parsed: Record<string, unknown>, configPath: string, strict: boolean): void {
  const report = (block: string, problems: string[], consequence: string): void => {
    if (!problems.length) return;
    const message = `${configPath} has an invalid ${block} block (${problems.join(', ')}). Run \`${editConfigCommand(configPath)}\` and correct the listed fields.`;
    if (strict) throw new Error(`[ashlr] Refusing autonomous activation. ${message}`);
    console.warn(`[ashlr] Warning: ${consequence} ${message}`);
  };

  report('gateways', gatewaysConfigProblems(parsed['gateways']), 'Invalid gateway entries are disabled.');
  const inferenceProblems = localInferenceConfigProblems(parsed['localInference']);
  report('localInference', inferenceProblems, 'openai-compat cannot start.');
  if (strict || inferenceProblems.length) return;
  const r = parseLocalInferenceConfig(parsed['localInference']);
  if (r.ok && r.config?.warning) {
    console.warn(`[ashlr] Warning: ${configPath} localInference uses a non-loopback endpoint (allowRemote: true). Prompts leave this machine.`);
  }
}
