#!/usr/bin/env node
/**
 * ashlr CLI — main entry point.
 *
 * Commands:
 *   index [--refresh]          Rebuild the desktop index; print counts by category.
 *   go [query] [--open|--cd]   Find an item; open in editor, cd, or just print.
 *   status                     Attention board: dirty/stale repos, aligned table.
 *   ls [category]              List all indexed items, optionally filtered.
 *   open [query]               Open best match in editor; no query → picker.
 *   tidy [--apply] [--json]    Plan (dry-run) or apply tidy moves; --json emits machine output.
 *   config [get|set|path]      Read/write config values.
 *   doctor                     One-glance health check (config, phantom, providers).
 *   init [--yes]               Idempotent onboarding; NON-TTY safe with --yes.
 *   mcp [list|doctor|install]  MCP aggregation gateway and registry management.
 *   radar [list|run|diff]      Observe public documentation and package changes.
 *   observe [--json]           Human observe snapshot: roster, sensors, pulls, bottlenecks.
 *   growth [--json]            Growth chart series. Missing sources stay no-data-source.
 *   world [--json]             Versioned world model for the scheduler and leaders.
 *   drafts [list|show|approve|reject]  Outbound drafts waiting for your approval.
 *   run "<goal>" [opts]        Local-first agent orchestrator; decompose & execute a goal.
 *   run show <id>              Print a past run in detail.
 *   runs [--json]              List past runs.
 *   signals [--json]          Real repository adoption signals; missing sources stay explicit.
 *   ci-metrics [--json]          Per-repo daily turn-time (red→green) metrics; writes ~/.ashlr/ci-metrics.json.
 *   failures scan|library|verify|propose  Recurring failure patterns from job logs and CI, each with a regression check.
 *   main blame --good <sha> --check "<cmd>"  First merge that turned the default branch red (read-only bisect).
 *   friction [--json]         Dispatch→merge friction ledger: 7d counts, evidence, scores, before/after.
 *   pulse [--json] [--window]  Local observability dashboard: tokens, cost, activity.
 *   skills list [--json]       List skills learned from merged PRs (read-only).
 *   skills audit <path>        Quarantine-audit an external skill pack (read-only).
 *   new <name> [opts]          Scaffold a new project and register it in the index.
 *   ship [path] [opts]         Run pre-ship gate (lint/test/build/deps) + optional deploy.
 *   recall "<query>"           Search shared genome memory; return top relevant entries.
 *   learn "<text>" [opts]      Append a note to shared genome memory.
 *   genome                     Genome status/health: entry count, projects, staleness.
 *   update [--check] [--json]  Safe self-update: git pull --ff-only + rebuild; --check reports only.
 *   runtime <install|status|rollback|run>  Pinned local candidate installation and foreground Universe commands.
 *   local capacity [--json]    How many local-model workers fit in free memory (plain words; --json local.capacity.v1).
 *   local-runtime <start|stop|status|restart|install>  Supervised llama-server: the parallel local fleet.
 *   authority <status|switch|stop|grant|revoke|ledger|setup|…>  Standing authority (Touch ID grants, Stop, ledger).
 *   leader <show|run|tick|veto|oversight-plist>  The Leader (Visionary): latest memo, run now, apply due
 *                              actions, veto; print (never install) the nightly oversight plist.
 *   mirror <list|add|sync|path|remove|reconcile>  The fleet's own mirror clones (~/.ashlr/fleet/mirrors).
 *   cloud <launch|list|refresh|improve|budget|backlog>  Claude Code cloud sessions that deliver draft PRs (3.11).
 *   openai-agents <sessions|inspect|turns>  Read managed OpenAI Agents API metadata; no execution.
 *   benchmark run|--compare-reports  Local-agent trials or offline receipt comparison.
 *   daily-fix <validate|filter|dispatch|parse-fixup>  Daily CI re-run: validate inputs, show filter, generate dispatch.
 *   devin <connect|status|launch|list|refresh|message|budget>  Devin sessions that deliver PRs through the gates (3.15).
 *   automations <list|templates|add|enable|disable|remove|fire>  Issues, red builds, schedules and webhooks become work (3.15).
 *   jev <status|test>          Jev typed decisions: status by kind, and one live test decision (3.15).
 *   spec new "<goal>" [opts]   Author a versioned end-state spec artifact.
 *   spec list/show/refine      Manage spec artifacts.
 *   swarm "<goal>"|<specId>    Decompose a spec into a contracts-first agent swarm and run it.
 *   swarms [--json]            List past swarm runs.
 *   tui [--once]               Interactive terminal dashboard (alias: dash).
 *   serve [--port N] [--open]  Local web dashboard + JSON API on 127.0.0.1 (default port 7777).
 *   console [--port N] [--no-open]  Phantom console (serve with dispatch on) at /app/. `verse` is the same command.
 *   verse [--port N] [--no-open]  Alias of `console`; opens /verse/.
 *   pages publish <file> [opts]  Publish a Markdown/JSON report into the local dashboard (/pages/<slug>).
 *   pages list [--json]          List published report pages.
 *   issues [--retry] [--json]  Group failed queue jobs by error; --retry queues READY retries.
 *   gh <pr|issue|ci>           Read GitHub PRs / issues / CI status (read-only via gh CLI).
 *   gh pr create               Create a PR (explicit + confirm-gated mutation).
 *   vercel <ls|logs>           Read Vercel deployments / latest logs (read-only via vercel CLI).
 *   wire [claude|codex|cursor|gemini|all]  Wire ashlr MCP gateway into editor config(s).
 *   notify test                Send a test ping to the configured webhook (no-op if unconfigured).
 *   estates [--json] [--repo <repo-id>]  Per-repo estate cards: health, CI, security.
 *   help                       Show this help.
 *
 * Exit codes: 0 success, 1 error/not-found, 2 bad usage.
 */

import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import type { EffectiveConfigSnapshot, EffectiveConfigValue } from '../core/effective-config.js';
import { PROBE_HELPER_FLAGS } from '../core/resources/probe-helper-invocation.js';
import { CLAUDE_TOOL_WORKER_FLAG } from '../core/sandbox/claude-broker-tool-invocation.js';
import { ANTHROPIC_PROXY_HOST_FLAG } from '../core/local-runtime/llama/proxy-invocation.js';
import { DEVIN_CHAT_TURN_FLAG } from '../core/devin/chat-turn-invocation.js';
import { VERSE_MCP_STDIO_COMMAND } from '../core/verse/verse-mcp-stdio-invocation.js';
import { USAGE_PING_SEND_FLAG } from '../core/metrics/usage-ping.js';
import type { IndexedRepoItem } from './status.js';
import { pad, makeColors } from './ui.js';
import { cliErrorMessage, reportCliError, unknownOptionError } from './errors.js';
import { authoritySetupPlatformRefusal } from './first-run-guidance.js';
import type { AshlrConfig, AshlrIndex, IndexedItem, ToolsRegistry, McpRegistry } from '../core/types.js';

// iMessage ack status reply: literal import (bundled into the compiled sidecar), loaded on first
// use. The Tier-1 bridge reads this key instead of importing the composer (see imessage-inbox-bridge.ts).
Reflect.set(
  globalThis,
  Symbol.for('ashlr.imessage.statusReplyLoader'),
  async () => (await import('../core/agents/owner-status-reply.js')).ownerStatusReply(),
);

// ─── Lazy command loaders ───────────────────────────────────────────
//
// Each command module is imported on demand so one command whose module fails to
// load (missing file, wrong dependency version) does not break the rest of the
// CLI. Cache the handler or a fallback that reports the scrubbed import error.

type Cmd = (args: string[]) => Promise<number>;
// Probe invokers may return the registry or a promise of it; `await` unwraps
// either so status stays agnostic about which variant the module offered.
type GetToolsRegistryFn = () => Promise<ToolsRegistry> | ToolsRegistry;
type DiscoverMcpServersFn = () => Promise<McpRegistry> | McpRegistry;

/**
 * Build a lazy loader for a CLI command export.
 * @param importer  dynamic import of the command module
 * @param pick      selects the command function from the loaded module
 * @param label     human command name + source path for the fallback message
 *                  (e.g. "mcp command requires src/cli/mcp.ts.")
 */
function lazyCmd<M>(
  importer: () => Promise<M>,
  pick: (mod: M) => Cmd,
  label: string,
): () => Promise<Cmd> {
  let cached: Cmd | undefined;
  return async (): Promise<Cmd> => {
    if (cached === undefined) {
      try {
        cached = pick(await importer());
      } catch (err) {
        const [cause] = cliErrorMessage(err).split(/[\r\n]/, 1);
        cached = async () => {
          console.error(red('error: ') + label + (cause ? `\n  cause: ${cause}` : ''));
          return 1;
        };
      }
    }
    return cached;
  };
}

const loadMcpCmd = lazyCmd(
  () => import('./mcp.js'),
  (m) => m.cmdMcp,
  'mcp command requires src/cli/mcp.ts.',
);

const loadCompanionsCmd = lazyCmd(
  () => import('./companions.js'),
  (m) => m.cmdCompanions,
  'companions command requires src/cli/companions.ts.',
);

// Cache slots — undefined = not yet attempted; null = attempted & failed
let _getToolsRegistry: GetToolsRegistryFn | null | undefined = undefined;
let _discoverMcpServers: DiscoverMcpServersFn | null | undefined = undefined;

async function tryGetToolsRegistry(): Promise<GetToolsRegistryFn | null> {
  if (_getToolsRegistry === undefined) {
    try {
      const mod = await import('../core/tools-registry.js');
      // The parallel variant overlaps every tool's --version probe, and
      // nativePath finds binaries with an in-process PATH walk instead of one
      // `which` child per binary, the same lookup `phm doctor` uses, so the
      // two commands agree on what is installed.
      _getToolsRegistry = () => mod.getToolsRegistry({ parallel: true, nativePath: true });
    } catch {
      _getToolsRegistry = null;
    }
  }
  return _getToolsRegistry ?? null;
}

async function tryDiscoverMcpServers(): Promise<DiscoverMcpServersFn | null> {
  if (_discoverMcpServers === undefined) {
    try {
      const mod = await import('../core/mcp-registry.js');
      _discoverMcpServers = () => mod.discoverMcpServersAsync();
    } catch {
      _discoverMcpServers = null;
    }
  }
  return _discoverMcpServers ?? null;
}

// ─── M4 command loaders ────────────────────────────────────────────

const loadRunCmd = lazyCmd(
  () => import('./run.js'),
  (m) => m.cmdRun,
  'run command requires src/cli/run.ts.',
);

const loadRunsCmd = lazyCmd(
  () => import('./run.js'),
  (m) => m.cmdRuns,
  'runs command requires src/cli/run.ts.',
);

// ─── M44 local-agent eval harness ─────────────────────────────────────────────

const loadEvalCmd = lazyCmd(
  () => import('./eval.js'),
  (m) => m.cmdEval,
  'eval command requires src/cli/eval.ts.',
);

const loadBenchmarkCmd = lazyCmd(
  () => import('./benchmark.js'),
  (m) => m.runBenchmarkCli,
  'benchmark command requires a current build of src/cli/benchmark.ts.',
);


const loadDailyFixCmd = lazyCmd(
  () => import('./daily-fix.js'),
  (m) => m.cmdDailyFix,
  'daily-fix command requires a current build of src/cli/daily-fix.ts.',
);
const loadSkillsCmd = lazyCmd(
  () => import('./skills.js'),
  (m) => m.cmdSkills,
  'skills command requires src/cli/skills.ts.',
);

const loadSkillsAuditWorkerCmd = lazyCmd(
  () => import('./skills.js'),
  (m) => m.cmdSkillsAuditWorker,
  'skills audit worker requires src/cli/skills.ts.',
);

// ─── M49 fleet control plane + observability ──────────────────────────────────

const loadFleetCmd = lazyCmd(
  () => import('./fleet-entry.js'),
  (m) => m.cmdFleet,
  'fleet command requires src/cli/fleet.ts.',
);

const loadRecoveryCmd = lazyCmd(
  () => import('./recovery.js'),
  (m) => m.cmdRecovery,
  'recovery command requires src/cli/recovery.ts.',
);

// ─── M55 the conductor: `ashlr goal` + `ashlr loop` ──────────────────────────

const loadGoalCmd = lazyCmd(
  () => import('./goal.js'),
  (m) => m.cmdGoal,
  'goal command requires src/cli/goal.ts.',
);

const loadLoopCmd = lazyCmd(
  () => import('./loop.js'),
  (m) => m.cmdLoop,
  'loop command requires src/cli/loop.ts.',
);

const loadConductorPermitCmd = lazyCmd(
  () => import('./conductor-permit.js'),
  (m) => m.cmdConductorPermit,
  'conductor-permit command requires src/cli/conductor-permit.ts.',
);

// ─── M86 the Goal Loop roadmap runner: `ashlr roadmap` ────────────────────────

const loadRoadmapCmd = lazyCmd(
  () => import('./roadmap.js'),
  (m) => m.cmdRoadmap,
  'roadmap command requires src/cli/roadmap.ts.',
);

// ─── M120 fleet manager / CEO agent ──────────────────────────────────────────

const loadManagerCmd = lazyCmd(
  () => import('./manager.js'),
  (m) => m.cmdManager,
  'manager command requires src/cli/manager.ts.',
);

// ─── M121: vision / strategist — north-star spec + Elon agent ────────────────
const loadVisionCmd = lazyCmd(
  () => import('./vision.js'),
  (m) => m.cmdVision,
  'vision command requires src/cli/vision.ts.',
);

// ─── M73: surface the ecosystem `stack` tool from the hub ──────────────────
const loadStackCmd = lazyCmd(
  () => import('./stack.js'),
  (m) => m.cmdStack,
  'stack command requires src/cli/stack.ts.',
);

const loadEcosystemCmd = lazyCmd(
  () => import('./ecosystem.js'),
  (m) => m.cmdEcosystem,
  'ecosystem command requires src/cli/ecosystem.ts.',
);

// ─── M5 lazy imports ─────────────────────────────────────────────────────────

const loadPulseCmd = lazyCmd(
  () => import('./pulse.js'),
  (m) => m.cmdPulse,
  'pulse command requires src/cli/pulse.ts.',
);

const loadPulseTestCmd = lazyCmd(
  () => import('./pulse.js'),
  (m) => m.cmdPulseTest,
  'pulse-test command requires src/cli/pulse.ts.',
);

// ─── M6 command loaders ────────────────────────────────────────────

const loadNewCmd = lazyCmd(
  () => import('./new.js'),
  (m) => m.cmdNew,
  'new command requires src/cli/new.ts.',
);

const loadShipCmd = lazyCmd(
  () => import('./ship.js'),
  (m) => m.cmdShip,
  'ship command requires src/cli/ship.ts.',
);

// ─── M7 command loaders ────────────────────────────────────────────

const loadRecallCmd = lazyCmd(
  () => import('./genome.js'),
  (m) => m.cmdRecall,
  'recall command requires src/cli/genome.ts.',
);

const loadLearnCmd = lazyCmd(
  () => import('./genome.js'),
  (m) => m.cmdLearn,
  'learn command requires src/cli/genome.ts.',
);

const loadGenomeCmd = lazyCmd(
  () => import('./genome.js'),
  (m) => m.cmdGenome,
  'genome command requires src/cli/genome.ts.',
);

// ─── M9 command loader ───────────────────────────────────────────

const loadDesktopCmd = lazyCmd(
  () => import('./desktop.js'), (m) => m.cmdDesktop,
  'desktop command requires the installed compiled consumer installer.',
);

const loadAppsCmd = lazyCmd(
  () => import('./apps-control.js'), (m) => m.cmdApps,
  'apps command requires src/cli/apps-control.ts.',
);

const loadBrowserCmd = lazyCmd(
  () => import('./browser.js'), (m) => m.cmdBrowser,
  'browser command requires src/cli/browser.ts.',
);

const loadDesktopctlCmd = lazyCmd(
  () => import('./desktopctl.js'), (m) => m.cmdDesktopctl,
  'desktopctl command requires src/cli/desktopctl.ts.',
);

const loadDesktopUpdateCmd = lazyCmd(
  () => import('./desktop-update.js'), (m) => m.cmdDesktopUpdate,
  'desktop-update command requires the installed compiled update consumer.',
);

const loadUpdateCmd = lazyCmd(
  () => import('./update.js'),
  (m) => m.cmdUpdate,
  'update command requires src/cli/update.ts.',
);

// ─── M12 command loaders ────────────────────────────────────────────

const loadSpecCmd = lazyCmd(
  () => import('./spec.js'),
  (m) => m.cmdSpec,
  'spec command requires src/cli/spec.ts.',
);

const loadSwarmCmd = lazyCmd(
  () => import('./swarm.js'),
  (m) => m.cmdSwarm,
  'swarm command requires src/cli/swarm.ts.',
);

const loadSwarmsCmd = lazyCmd(
  () => import('./swarm.js'),
  (m) => m.cmdSwarms,
  'swarms command requires src/cli/swarm.ts.',
);

// ─── M13 command loader ────────────────────────────────────────────

const loadTuiCmd = lazyCmd(
  () => import('./tui.js'),
  (m) => m.cmdTui,
  'tui command requires src/cli/tui.ts.',
);

// ─── M253 resources command loader ───────────────────────────────────────────

const loadResourcesCmd = lazyCmd(
  () => import('./resources.js'),
  (m) => m.cmdResources,
  'resources command requires src/cli/resources.ts.',
);

// ─── M194 frontier-usage command loader ──────────────────────────────────────

const loadUsageCmd = lazyCmd(
  () => import('./usage.js'),
  (m) => m.cmdUsage,
  'usage command requires src/cli/usage.ts.',
);

// ─── CI metrics command loader ──────────────────────────────────────────

const loadCiMetricsCmd = lazyCmd(
  () => import('./ci-metrics.js'),
  (m) => m.cmdCiMetrics,
  "ci-metrics command requires src/cli/ci-metrics.ts.",
);

// ─── M211 dashboard command loader ──────────────────────────────────────────

const loadDashboardCmd = lazyCmd(
  () => import('./dashboard.js'),
  (m) => m.cmdDashboard,
  'dashboard command requires src/cli/dashboard.ts.',
);

// ─── COS report pages command loader ────────────────────────────────

const loadPagesCmd = lazyCmd(
  () => import('./pages.js'),
  (m) => m.cmdPages,
  'pages command requires src/cli/pages.ts.',
);

const loadPublishCmd = lazyCmd(
  () => import('./publish.js'),
  (m) => m.cmdPublish,
  'publish command requires src/cli/publish.ts.',
);

// ─── M14 command loader ────────────────────────────────────────────

const loadServeCmd = lazyCmd(
  () => import('./serve.js'),
  (m) => m.cmdServe,
  'serve command requires src/cli/serve.ts.',
);

// ─── Verse command loader (serve with dispatch on, opens /verse/) ────────────

const loadVerseCmd = lazyCmd(
  () => import('./verse.js'),
  (m) => m.cmdVerse,
  'verse command requires src/cli/verse.ts.',
);

const loadConsoleCmd = lazyCmd(
  () => import('./verse.js'),
  (m) => m.cmdConsole,
  'console command requires src/cli/verse.ts.',
);

const loadModelsCmd = lazyCmd(
  () => import('./models.js'),
  (m) => m.cmdModels,
  'models command requires src/cli/models.ts.',
);

// ─── M18 command loaders ───────────────────────────────────────────

const loadGhCmd = lazyCmd(
  () => import('./gh.js'),
  (m) => m.cmdGh,
  'gh command requires src/cli/gh.ts.',
);

const loadVercelCmd = lazyCmd(
  () => import('./vercel.js'),
  (m) => m.cmdVercel,
  'vercel command requires src/cli/vercel.ts.',
);

const loadWireCmd = lazyCmd(
  () => import('./wire.js'),
  (m) => m.cmdWire,
  'wire command requires src/cli/wire.ts.',
);

const loadNotifyCmd = lazyCmd(
  () => import('./notify.js'),
  (m) => m.cmdNotify,
  'notify command requires src/cli/notify.ts.',
);

// ─── M19 command loader ────────────────────────────────────────────

const loadTelemetryCmd = lazyCmd(
  () => import('./telemetry.js'),
  (m) => m.cmdTelemetry,
  'telemetry command requires src/cli/telemetry.ts.',
);


// ─── M21 command loaders ────────────────────────────────────────────

const loadNodeCmd = lazyCmd(
  () => import('./node.js'),
  (m) => m['cmdNode'],
  'node command requires src/cli/node.ts.',
);

const loadSandboxCmd = lazyCmd(
  () => import('./sandbox.js'),
  (m) => m.cmdSandbox,
  'sandbox command requires src/cli/sandbox.ts.',
);

// H6 (PART A): the `ashlr audit` viewer moved to its own ./audit.ts module
// (read-only; adds --action/--result/--since filters). Re-pointed here from the
// old sandbox.ts#cmdAudit, matching the reflect/health/seams/verify-safety
// loaders — see docs/contracts/CONTRACT-H6.md §A.3.
const loadAuditCmd = lazyCmd(
  () => import('./audit.js'),
  (m) => m.cmdAudit as Cmd,
  'audit command requires src/cli/audit.ts.',
);

const loadEnrollCmd = lazyCmd(
  () => import('./sandbox.js'),
  (m) => m.cmdEnroll,
  'enroll command requires src/cli/sandbox.ts.',
);

// ─── M22 command loaders ────────────────────────────────────────────

const loadBacklogCmd = lazyCmd(
  () => import('./backlog.js'),
  (m) => m.cmdBacklog,
  'backlog command requires src/cli/backlog.ts.',
);

// ─── M23 command loaders ────────────────────────────────────────────

const loadInboxCmd = lazyCmd(
  () => import('./inbox.js'),
  (m) => m.cmdInbox,
  'inbox command requires src/cli/inbox.ts.',
);

// ─── M24 command loaders ────────────────────────────────────────────

const loadDaemonCmd = lazyCmd(
  () => import('./daemon.js'),
  (m) => m.cmdDaemon,
  'daemon command requires src/cli/daemon.ts.',
);

const loadDriveCmd = lazyCmd(
  () => import('./drive.js'),
  (m) => m.cmdDrive,
  'drive command requires src/cli/drive.ts.',
);

// ─── M25 command loaders ────────────────────────────────────────────

const loadAskCmd = lazyCmd(
  () => import('./ask.js'),
  (m) => m.cmdAsk,
  'ask command requires src/cli/ask.ts.',
);

const loadKnowledgeCmd = lazyCmd(
  () => import('./knowledge.js'),
  (m) => m.cmdKnowledge,
  'knowledge command requires src/cli/knowledge.ts.',
);

const loadWikiCmd = lazyCmd(
  () => import('./wiki.js'),
  (m) => m.cmdWiki,
  'wiki command requires src/cli/wiki.ts.',
);

// ─── M26 command loaders ────────────────────────────────────────────

const loadReflectCmd = lazyCmd(
  () => import('./reflect.js'),
  (m) => m.cmdReflect,
  'reflect command requires src/cli/reflect.ts.',
);

// ─── M27 command loaders ────────────────────────────────────────────

const loadHealthCmd = lazyCmd(
  () => import('./health.js'),
  (m) => m.cmdHealth,
  'health command requires src/cli/health.ts.',
);

// ─── M28 command loaders ────────────────────────────────────────────

const loadGoalsCmd = lazyCmd(
  () => import('./goals.js'),
  (m) => m.cmdGoals,
  'goals command requires src/cli/goals.ts.',
);

// ─── M29 command loaders ────────────────────────────────────────────

const loadDigestCmd = lazyCmd(
  () => import('./digest.js'),
  (m) => m.cmdDigest,
  'digest command requires src/cli/digest.ts.',
);

// ─── M30 command loaders ────────────────────────────────────────────

const loadSeamsCmd = lazyCmd(
  () => import('./seams.js'),
  (m) => m.cmdSeams,
  'seams command requires src/cli/seams.ts.',
);

// ─── M31 command loaders ──────────────────────────────────────────────────────────────

const loadOrientCmd = lazyCmd(
  () => import('./orient.js'),
  (m) => m.cmdOrient,
  'orient command requires src/cli/orient.ts.',
);

const loadDocsCmd = lazyCmd(
  () => import('./help.js'),
  (m) => m.cmdDocs,
  'docs command requires src/cli/help.ts.',
);

const loadCompletionsCmd = lazyCmd(
  () => import('./completions.js'),
  (m) => m.cmdCompletions,
  'completions command requires src/cli/completions.ts.',
);

// ─── M33 command loaders ──────────────────────────────────────────────────────────────

const loadPluginsCmd = lazyCmd(
  () => import('./plugins.js'),
  (m) => m.cmdPlugins,
  'plugins command requires src/cli/plugins.ts.',
);

const loadXCmd = lazyCmd(
  () => import('./plugins.js'),
  (m) => m.cmdX,
  'x command requires src/cli/plugins.ts.',
);

// ─── H4 command loaders ─────────────────────────────────────────────

const loadVerifySafetyCmd = lazyCmd(
  () => import('./verify-safety.js'),
  (m) => m.cmdVerifySafety,
  'verify-safety command requires src/cli/verify-safety.ts.',
);

const loadMaintainerVerifyCmd = lazyCmd(
  () => import('./maintainer-verify.js'),
  (m) => m.cmdMaintainerVerify,
  'verify-pr requires the host-owned maintainer verifier.',
);

const loadReleaseArticlesCmd = lazyCmd(
  () => import('./release-articles.js'),
  (m) => m.cmdReleaseArticles,
  'release-articles requires the release-backed content maintenance module.',
);

const loadReleaseCmd = lazyCmd(
  () => import('./release.js'),
  (m) => m.cmdRelease,
  'release status requires the release train module.',
);

// ─── H7 command loaders ─────────────────────────────────────────────
// preflight + onboard, matching the reflect/health/seams/verify-safety/audit
// loaders — see docs/contracts/CONTRACT-H7.md.

const loadPreflightCmd = lazyCmd(
  () => import('./preflight.js'),
  (m) => m.cmdPreflight,
  'preflight command requires src/cli/preflight.ts.',
);

const loadOnboardCmd = lazyCmd(
  () => import('./onboard.js'),
  (m) => m.cmdOnboard,
  'onboard command requires src/cli/onboard.ts.',
);

// ─── H8 command loader ──────────────────────────────────────────────
// `ashlr demo` — a watchable, reproducible run of the FULL autonomous chain on a
// DISPOSABLE repo in an ISOLATED tmp context; proposal-only; auto-cleans. The
// ONE new runtime surface in v2.1 (see docs/contracts/CONTRACT-H8.md).

const loadDemoCmd = lazyCmd(
  () => import('./demo.js'),
  (m) => m.cmdDemo,
  'demo command requires src/cli/demo.ts.',
);

// ─── M112 command loader ────────────────────────────────────────────
// `ashlr worker setup` / `ashlr worker status`
// One-command spare-Mac provisioning with caffeinate keep-awake daemon.

const loadWorkerCmd = lazyCmd(
  () => import('./worker.js'),
  (m) => m.cmdWorker,
  'worker command requires src/cli/worker.ts.',
);

// ─── M137 command loader ────────────────────────────────────────────

const loadCommsCmd = lazyCmd(
  () => import('./comms.js'),
  (m) => m.cmdComms,
  'comms command requires src/cli/comms.ts.',
);

const loadChannelsCmd = lazyCmd(
  () => import('./channels.js'),
  (m) => m.cmdChannels,
  'channels command requires src/cli/channels.ts.',
);

// ─── M257 director command loader ────────────────────────────────────────────

const loadDirectorCmd = lazyCmd(
  () => import('./director.js'),
  (m) => m.cmdDirector,
  'director command requires src/cli/director.ts.',
);

// ─── M142 command loader ────────────────────────────────────────────

const loadBestOfNCmd = lazyCmd(
  () => import('./best-of-n.js'),
  (m) => m.cmdBestOfN,
  'best-of-n command requires src/cli/best-of-n.ts.',
);

// ─── M181 command loaders ─────────────────────────────────────────────────────

const loadInventCmd = lazyCmd(
  () => import('./invent.js'),
  (m) => m.cmdInvent,
  'invent command requires src/cli/invent.ts (M181 generative engine).',
);

const loadUniverseCmd = lazyCmd(
  () => import('./universe.js'),
  (m) => m.cmdUniverse,
  'universe command requires a current build of src/cli/universe.ts.',
);
const loadRuntimeCmd = lazyCmd(
  () => import('./runtime.js'),
  (m) => m.cmdRuntime,
  'runtime command requires a current build of src/cli/runtime.ts.',
);

// The supervised llama-server serving runtime — the parallel local fleet's
// engine. See docs/LOCAL-FLEET.md for why it is a separate runtime from Ollama.
const loadLocalRuntimeCmd = lazyCmd(
  () => import('./local-runtime.js'),
  (m) => m.cmdLocalRuntime,
  'local-runtime command requires a current build of src/cli/local-runtime.ts.',
);

// ─── V3.10 Track B: standing authority, the Leader, fleet mirrors ────────
const loadWebsiteCmd = lazyCmd(
  () => import('./website.js'),
  (m) => m.cmdWebsite,
  'website publication requires the current Phantom host publisher.',
);
const loadAuthorityCmd = lazyCmd(
  () => import('./authority.js'),
  (m) => m.runAuthorityCli,
  'authority command requires a current build of src/cli/authority.ts (3.10 Track B unit B-U1).',
);
const loadLeaderCmd = lazyCmd(
  () => import('./leader.js'),
  (m) => m.runLeaderCli,
  'leader command requires a current build of src/cli/leader.ts (3.10 Track B unit U8).',
);
const loadMirrorCmd = lazyCmd(
  () => import('./mirror.js'),
  (m) => m.runMirrorCli,
  'mirror command requires a current build of src/cli/mirror.ts (3.10 Track B unit U6).',
);

// ─── 3.15 playbooks ─────────────────────────────────────────────────
const loadPlaybookCmd = lazyCmd(
  () => import('./playbook.js'),
  (m) => m.runPlaybookCli,
  'playbook command requires a current build of src/cli/playbook.ts (3.15 playbooks).',
);

// ─── code mode: compiled, replayable job scripts ───────────────────
const loadCodemodeCmd = lazyCmd(
  () => import('./codemode.js'),
  (m) => m.runCodemodeCli,
  'codemode command requires a current build of src/cli/codemode.ts (code mode).',
);

// ─── 3.11 cloud lane ────────────────────────────────────────────────
const loadCloudCmd = lazyCmd(
  () => import('./cloud.js'),
  (m) => m.runCloudCli,
  'cloud command requires a current build of src/cli/cloud.ts (3.11 cloud lane unit C2).',
);

// ─── 3.15 Jev decision layer ────────────────────────────────────────
const loadJevCmd = lazyCmd(
  () => import('./jev.js'),
  (m) => m.runJevCli,
  'jev command requires a current build of src/cli/jev.ts (3.15 Jev decision layer).',
);

// ─── 3.15 Devin lane ────────────────────────────────────────────────
const loadDevinCmd = lazyCmd(
  () => import('./devin.js'),
  (m) => m.runDevinCli,
  'devin command requires a current build of src/cli/devin.ts (3.15 Devin lane).',
);

const loadOpenaiAgentsCmd = lazyCmd(
  () => import('./openai-agents.js'),
  (m) => m.runOpenaiAgentsCli,
  'openai-agents command requires a current build of src/cli/openai-agents.ts.',
);

const loadAgentsCmd = lazyCmd(
  () => import('./agents-bus-contract.js'),
  (m) => m.runAgentsCli,
  'agents command requires a current build of src/cli/agents-bus-contract.ts.',
);

const loadAgentsRosterCmd = lazyCmd(
  () => import('./agents-roster.js'),
  (m) => m.runAgentsRosterCli,
  'agents roster command requires a current build of src/cli/agents-roster.ts.',
);

// ─── 3.15 Automations ───────────────────────────────────────────────
const loadAutomationsCmd = lazyCmd(
  () => import('./automations.js'),
  (m) => m.runAutomationsCli,
  'automations command requires a current build of src/cli/automations.ts (3.15 automations).',
);

// ─── M18 integration reads (best-effort, never throw, used in cmdStatus) ──────

import type { GithubStatus, VercelStatus, Identity } from '../core/types.js';

type GithubStatusFn = (cwd: string) => Promise<GithubStatus>;
type VercelStatusFn = (cwd: string) => Promise<VercelStatus>;
type GetIdentityFn  = () => Identity;

let _githubStatus: GithubStatusFn | null | undefined = undefined;
let _vercelStatus: VercelStatusFn | null | undefined = undefined;
let _getIdentity:  GetIdentityFn  | null | undefined = undefined;

async function tryGithubStatus(): Promise<GithubStatusFn | null> {
  if (_githubStatus === undefined) {
    try {
      const mod = await import('../core/integrations/github.js');
      _githubStatus = mod.githubStatusAsync;
    } catch {
      _githubStatus = null;
    }
  }
  return _githubStatus ?? null;
}

async function tryVercelStatus(): Promise<VercelStatusFn | null> {
  if (_vercelStatus === undefined) {
    try {
      const mod = await import('../core/integrations/vercel.js');
      _vercelStatus = mod.vercelStatusAsync;
    } catch {
      _vercelStatus = null;
    }
  }
  return _vercelStatus ?? null;
}

async function tryGetIdentity(): Promise<GetIdentityFn | null> {
  if (_getIdentity === undefined) {
    try {
      const mod = await import('../core/integrations/identity.js');
      _getIdentity = mod.getIdentity;
    } catch {
      _getIdentity = null;
    }
  }
  return _getIdentity ?? null;
}

// ─── ANSI helpers ──────────────────────────────────────────────────────────────

// index.ts colorizes regardless of TTY, so we bind the shared colorizers with
// tty=true; NO_COLOR still turns them off (makeColors honors it).
const { bold, dim, red, green, yellow, cyan, gray, magenta } = makeColors(true);

// ─── Utility ──────────────────────────────────────────────────────────────────

/**
 * `phm go` / `phm open` found nothing. The index is a snapshot, so a folder
 * added since the last build is the usual cause; say so and name the rebuild.
 */
function noIndexMatchMessage(query: string): string {
  return `No items match "${query}". The index may predate that folder, or the name is spelled differently. ` +
    'Rebuild it with `phm index --refresh`, or browse everything with `phm ls`.';
}

const CONFIG_SET_USAGE = 'Usage: ashlr config set <key> <value>';

function die(msg: string, code = 1): never {
  console.error(red('error: ') + msg);
  process.exit(code);
}

/**
 * True when `--help` or `-h` appears in argv. The core commands below honor it
 * by printing usage and exiting 0 before any index/config/side-effect work -
 * `phm status --help` used to build the index and `phm ls -h` treated -h as a
 * category filter. Guarded end-to-end by test/cli-help-no-side-effects.test.ts.
 */
function wantsHelp(args: string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

/** Render a core command's usage block: a `phm <cmd>` title line plus usage rows. */
function printCoreUsage(cmd: string, desc: string, rows: readonly (readonly [string, string])[]): void {
  console.log('');
  console.log(bold(`  phm ${cmd}`) + dim(` - ${desc}`));
  console.log('');
  console.log('  ' + bold('Usage:'));
  console.log('');
  const w = Math.max(...rows.map(([r]) => r.length));
  for (const [usage, detail] of rows) {
    console.log(`    ${cyan(pad(usage, w))}${detail ? `  ${dim(detail)}` : ''}`);
  }
  console.log('');
}

// ─── Desktop-index command dependencies (loaded on demand) ─────────────────
//
// Only the legacy desktop-index commands (index, go, status, ls, open, tidy,
// config) use the config store, the index engine and the picker. Importing
// them statically put their module graph (config.js alone pulls the local
// store lock, private storage and secret scrubbing) on every invocation,
// including `--version`, MCP gateway spawns and internal re-entry helpers.
// loadDesktopDeps() binds them before any of those commands runs; the
// bindings are undefined until then, so call it first in each switch case.
let loadConfig: typeof import('../core/config.js').loadConfig;
let saveConfig: typeof import('../core/config.js').saveConfig;
let CONFIG_PATH: string;
let buildIndexAsync: typeof import('../core/index-engine.js').buildIndexAsync;
let loadIndex: typeof import('../core/index-engine.js').loadIndex;
let writeIndex: typeof import('../core/index-engine.js').writeIndex;
let planTidy: typeof import('../core/tidy.js').planTidy;
let applyTidy: typeof import('../core/tidy.js').applyTidy;
let openInEditor: typeof import('./open.js').openInEditor;
let pick: typeof import('./picker.js').pick;
let selectionFailure: typeof import('./picker.js').selectionFailure;
let classifyRepos: typeof import('./status.js').classifyRepos;

async function loadDesktopDeps(): Promise<void> {
  const [config, indexEngine, tidy, open, picker, status] = await Promise.all([
    import('../core/config.js'),
    import('../core/index-engine.js'),
    import('../core/tidy.js'),
    import('./open.js'),
    import('./picker.js'),
    import('./status.js'),
  ]);
  ({ loadConfig, saveConfig, CONFIG_PATH } = config);
  ({ buildIndexAsync, loadIndex, writeIndex } = indexEngine);
  ({ planTidy, applyTidy } = tidy);
  ({ openInEditor } = open);
  ({ pick, selectionFailure } = picker);
  ({ classifyRepos } = status);
}

/** Ensure the index exists; auto-build if missing. Returns the index. */
async function requireIndex(cfg: AshlrConfig): Promise<AshlrIndex> {
  let idx = loadIndex();
  if (!idx) {
    // Informational chatter goes to stderr so stdout stays clean for capture
    // (e.g. `cd $(ashlr go foo --cd)`).
    console.error(dim('No index found — building now…'));
    idx = await buildIndexAsync(cfg);
    writeIndex(idx);
  }
  return idx;
}

/** Score an item against a query string (higher = better match). */
function scoreItem(item: IndexedItem, query: string): number {
  const q = query.toLowerCase();
  const name = item.name.toLowerCase();
  const cat = (item.category ?? '').toLowerCase();
  const desc = (item.description ?? '').toLowerCase();
  // Exact name match
  if (name === q) return 100;
  // Name starts with query
  if (name.startsWith(q)) return 80;
  // Name contains query
  if (name.includes(q)) return 60;
  // Category + name
  if (cat.includes(q)) return 40;
  // Description
  if (desc.includes(q)) return 20;
  return 0;
}

/** Filter and rank items by query. Returns sorted descending by score. */
function filterItems(items: IndexedItem[], query: string): IndexedItem[] {
  if (!query.trim()) return items;
  return items
    .map(item => ({ item, score: scoreItem(item, query) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => item);
}

/** Days since a date string. */
function daysSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / (1000 * 60 * 60 * 24);
}

/** Format a short relative time. */
function relativeTime(iso: string | null): string {
  if (!iso) return gray('—');
  const days = daysSince(iso);
  if (days < 1) return green('today');
  if (days < 2) return green('yesterday');
  if (days < 7) return green(`${Math.floor(days)}d ago`);
  if (days < 30) return yellow(`${Math.floor(days)}d ago`);
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return red(`${Math.floor(days / 365)}y ago`);
}

/**
 * Config key segments that would let `config set` walk into an object's
 * prototype chain (prototype pollution). Any dot-path containing one of these
 * is rejected before we walk/assign, since the result is persisted to
 * ~/.ashlr/config.json and re-applied via deepMerge on the next load.
 */
const DANGEROUS_KEY_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

/** Reject a config dot-path whose any segment is a prototype-polluting prop. */
function assertSafeConfigKey(key: string): void {
  for (const segment of key.split('.')) {
    if (DANGEROUS_KEY_SEGMENTS.has(segment)) {
      die(`Illegal config key segment "${segment}". Phantom reserves it for JavaScript internals. Run \`phm config set --help\` and use a regular setting name.`, 2);
    }
  }
}

/** Get a nested config value by dot-path key. */
function getConfigValue(cfg: AshlrConfig, key: string): unknown {
  const parts = key.split('.');
  let val: unknown = cfg;
  for (const part of parts) {
    if (val === null || typeof val !== 'object') return undefined;
    val = Reflect.get(val, part);
  }
  return val;
}

/**
 * True when a config dot-path leaf looks sensitive (token/key/secret/etc).
 * Used to redact values in `config get`/`config set` output so a manually
 * stashed credential never lands in terminal scrollback or shell history.
 */
const SENSITIVE_KEY_RE = /token|key|secret|password|passwd|auth|credential|api[_-]?key/i;
function isSensitiveKey(key: string): boolean {
  const leaf = key.split('.').pop() ?? key;
  return SENSITIVE_KEY_RE.test(leaf);
}

/**
 * Assign `value` to a dot-path leaf in `cfg`, creating intermediate objects as
 * needed. Caller MUST run assertSafeConfigKey(key) first (prototype-pollution
 * guard) — setByPath itself does not re-check.
 */
function setByPath(cfg: AshlrConfig, key: string, value: unknown): void {
  const parts = key.split('.');
  let obj: object = cfg;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!;
    const hasOwn = Object.prototype.hasOwnProperty.call(obj, part);
    const next: unknown = hasOwn ? Reflect.get(obj, part) : undefined;
    if (!hasOwn || next === null || typeof next !== 'object') {
      const created: Record<string, unknown> = {};
      Reflect.set(obj, part, created);
      obj = created;
    } else {
      obj = next;
    }
  }
  Reflect.set(obj, parts[parts.length - 1]!, value);
}

/** Set a nested config value by dot-path key (mutates cfg). */
function setConfigValue(cfg: AshlrConfig, key: string, rawValue: string): void {
  assertSafeConfigKey(key);
  // Coerce to number or boolean when applicable
  let value: unknown = rawValue;
  if (rawValue === 'true') value = true;
  else if (rawValue === 'false') value = false;
  else {
    const num = Number(rawValue);
    if (!isNaN(num) && rawValue.trim() !== '') value = num;
  }
  setByPath(cfg, key, value);
}

function persistConfigSet(
  cfg: AshlrConfig,
  repairHandoffV2WasEnabled: boolean,
  previousActivation: { id: string; activatedAt: string } | undefined,
  key: string,
): void {
  if (!repairHandoffV2WasEnabled && cfg.foundry?.repairHandoffV2Write === true) {
    cfg.foundry.repairHandoffV2Activation = {
      id: randomUUID(),
      activatedAt: new Date().toISOString(),
    };
  } else if (repairHandoffV2WasEnabled && cfg.foundry?.repairHandoffV2Write === true) {
    if (previousActivation) cfg.foundry.repairHandoffV2Activation = previousActivation;
    else if (
      key === 'foundry' ||
      key === 'foundry.repairHandoffV2Write' ||
      key === 'foundry.repairHandoffV2Activation'
    ) {
      cfg.foundry.repairHandoffV2Activation = {
        id: randomUUID(),
        activatedAt: new Date().toISOString(),
      };
    }
  }
  saveConfig(cfg);
}

// ─── Command: index ───────────────────────────────────────────────────────────

async function cmdIndex(args: string[]): Promise<void> {
  if (wantsHelp(args)) {
    printCoreUsage('index', 'Rebuild the desktop index; print counts by category.', [
      ['phm index [--refresh]', 'build (or force-rebuild) the index, then show counts by category'],
    ]);
    return;
  }
  const refresh = args.includes('--refresh');
  const cfg = loadConfig();

  let idx = loadIndex();
  if (!idx || refresh) {
    if (refresh && idx) {
      console.error(dim('Refreshing index…'));
    } else {
      console.error(dim('Building index…'));
    }
    idx = await buildIndexAsync(cfg);
    writeIndex(idx);
  }

  const { items } = idx;

  // Count by category
  const byCat = new Map<string, number>();
  for (const item of items) {
    const cat = item.category ?? '(uncategorized)';
    byCat.set(cat, (byCat.get(cat) ?? 0) + 1);
  }

  const sortedCats = [...byCat.entries()].sort((a, b) => b[1] - a[1]);
  const maxCat = Math.max(...sortedCats.map(([c]) => c.length), 12);

  console.log('');
  console.log(bold('  ashlr index') + gray(` — ${items.length} items, built ${new Date(idx.generatedAt).toLocaleString()}`));
  console.log('');
  console.log(`  ${bold(pad('Category', maxCat))}  ${bold(pad('Items', 6, 'right'))}`);
  console.log(`  ${'─'.repeat(maxCat)}  ${'─'.repeat(6)}`);

  for (const [cat, count] of sortedCats) {
    console.log(`  ${cyan(pad(cat, maxCat))}  ${pad(String(count), 6, 'right')}`);
  }

  console.log('');
  console.log(`  ${bold('Total:')} ${items.length} items across ${byCat.size} categories`);

  const repos = items.filter(i => i.kind === 'repo');
  const active = repos.filter(i => i.active);
  console.log(`  ${dim(`${repos.length} repos (${active.length} active)`)}`);
  console.log('');

  // No repos found → roots are almost certainly misconfigured. Point the user
  // at the full setup guidance (printed in detail by `ashlr status`).
  if (repos.length === 0) {
    printNoReposHelp(cfg);
  }
}

// ─── Command: go ─────────────────────────────────────────────────────────────

async function cmdGo(args: string[]): Promise<void> {
  if (wantsHelp(args)) {
    printCoreUsage('go', 'Find an item; open in editor, print its path for cd, or show a summary.', [
      ['phm go [query]', 'best match wins; ambiguous matches open the picker'],
      ['phm go <query> --open', 'open the match in your editor'],
      ['phm go <query> --cd', 'print the match path only - for `cd $(phm go <query> --cd)`'],
    ]);
    return;
  }
  const openFlag = args.includes('--open');
  const cdFlag   = args.includes('--cd');
  const queryArgs = args.filter(a => !a.startsWith('--'));
  const query = queryArgs.join(' ');

  const cfg = loadConfig();
  const idx = await requireIndex(cfg);

  const candidates = filterItems(idx.items, query);

  let chosen: IndexedItem | null = null;

  if (candidates.length === 0 && query) {
    die(noIndexMatchMessage(query));
  } else if (candidates.length === 1) {
    chosen = candidates[0];
  } else {
    // Let user pick (fzf or readline)
    chosen = await pick(candidates.length > 0 ? candidates : idx.items);
  }

  if (!chosen) {
    const pool = candidates.length > 0 ? candidates : idx.items;
    const failure = selectionFailure('go', {
      headless: process.stdin.isTTY !== true || process.stdout.isTTY !== true,
      query,
      itemCount: pool.length,
    });
    die(failure.message, failure.code);
  }

  if (openFlag) {
    openInEditor(chosen.path, cfg);
    console.log(green('opened: ') + chosen.path);
  } else if (cdFlag) {
    // Print path only — caller shell function can eval $(ashlr go ... --cd)
    process.stdout.write(chosen.path + '\n');
  } else {
    // Print a summary
    printItemSummary(chosen);
  }
}

function printItemSummary(item: IndexedItem): void {
  console.log('');
  console.log(`  ${bold(item.name)}  ${dim(item.kind)}  ${item.category ? cyan(item.category) : ''}`);
  console.log(`  ${gray(item.path)}`);
  if (item.description) {
    console.log(`  ${item.description}`);
  }
  if (item.git) {
    const g = item.git;
    const dirtyStr = g.dirty > 0 ? red(`${g.dirty} dirty`) : green('clean');
    const syncStr  = g.ahead > 0 || g.behind > 0
      ? yellow(`↑${g.ahead} ↓${g.behind}`)
      : green('in sync');
    console.log(`  git: ${cyan(g.branch)}  ${dirtyStr}  ${syncStr}  last commit: ${relativeTime(g.lastCommit)}`);
  }
  if (item.linkTarget) {
    console.log(`  ${dim('→')} ${item.linkTarget}`);
  }
  console.log(`  last modified: ${relativeTime(item.lastModified)}`);
  console.log('');
}

// ─── Command: status ─────────────────────────────────────────────────────────

/**
 * Printed when the index contains zero git repos. The overwhelmingly common
 * cause is that `roots` doesn't point at where the user's code lives — e.g. a
 * default config carried over from another machine (the defaults assume
 * ~/Desktop/github). Rather than a bare "0 repos tracked", show which roots
 * were scanned, whether each one exists, and the exact commands to fix it.
 */
function printNoReposHelp(cfg: AshlrConfig): void {
  console.log(yellow('  No git repos are being tracked yet.'));
  console.log('');
  console.log(`  phm scanned these ${bold('roots')} ${dim('— folders expected to CONTAIN your repos:')}`);
  console.log('');
  if (cfg.roots.length === 0) {
    console.log(`    ${red('✗')} ${dim('(no roots configured)')}`);
  } else {
    for (const root of cfg.roots) {
      const exists = existsSync(root);
      const mark = exists ? yellow('•') : red('✗');
      const tag  = exists ? gray('exists, no repos found inside') : red('missing');
      console.log(`    ${mark} ${root}  ${dim('—')} ${tag}`);
    }
  }
  console.log('');
  console.log(`  ${bold('Fix it')} ${dim('— point phm at the folder that holds your repos')}`);
  console.log(`  ${dim('(repos must be direct children, e.g.')} ${cyan('<root>/my-app/.git')}${dim('):')}`);
  console.log('');
  console.log(`    ${cyan('1.')} Set your roots:`);
  // Only this platform's quoting: a Linux user should not have to skip past PowerShell.
  if (process.platform === 'win32') {
    console.log(`       ${dim('Windows PowerShell — note the doubled')} ${bold('""')} ${dim('quotes:')}`);
    console.log(`       ${cyan('phm config set roots --json \'[""C:/Users/you/code""]\'')}`);
  } else {
    console.log(`       ${cyan(`phm config set roots --json '${JSON.stringify([`${homedir()}/code`])}'`)}`);
  }
  console.log(`       ${dim('…or edit')} ${cyan(CONFIG_PATH)} ${dim('directly.')}`);
  console.log('');
  console.log(`    ${cyan('2.')} Rebuild the index:  ${cyan('phm index --refresh')}`);
  console.log('');
  console.log(`  ${dim('Then re-run')} ${cyan('phm status')}${dim('.')}`);
  console.log('');
}

async function cmdStatus(args: string[]): Promise<void> {
  if (wantsHelp(args)) {
    printCoreUsage('status', 'Attention board: dirty, off-sync and stale repos; ecosystem summary.', [
      ['phm status', 'human attention board'],
      ['phm status --json', 'running, merged (24h), blocked and pool usage'],
      ['phm status --brief [--json]', 'four numbers: merged, time to merge, main green, plan runway'],
    ]);
    return;
  }
  if (args.includes('--brief')) {
    const { readFleetBrief, briefText } = await import('../core/fleet/status-brief.js');
    const brief = await readFleetBrief();
    console.log(args.includes('--json') ? JSON.stringify(brief, null, 2) : briefText(brief).join('\n'));
    return;
  }
  if (args.includes('--json')) {
    const { buildFleetLiveSnapshot } = await import('../core/verse/fleet-live-api.js');
    const { readResourceView } = await import('../core/fabric/resource-view-store.js');
    const { projectLiveStatus } = await import('../core/fleet/live-status.js');
    const [live, resources] = await Promise.all([buildFleetLiveSnapshot(), readResourceView()]);
    console.log(JSON.stringify(projectLiveStatus(live.snapshot, resources), null, 2));
    return;
  }
  const cfg = loadConfig();
  const idx = await requireIndex(cfg);

  const { repos, dirty, offSync, stale } = classifyRepos(idx, cfg.staleDays);

  // Zero repos → the index is empty or roots are misconfigured. Show actionable
  // setup guidance instead of an empty attention board, then stop.
  if (repos.length === 0) {
    console.log('');
    console.log(bold('  ashlr status') + gray(' — 0 repos tracked'));
    console.log('');
    printNoReposHelp(cfg);
    return;
  }

  const nameW  = 30;
  const branchW = 18;
  const gitW   = 16;
  const timeW  = 14;

  function printRepoTable(items: IndexedRepoItem[]): void {
    if (items.length === 0) {
      console.log(`  ${dim('(none)')}`);
      return;
    }
    console.log(
      `  ${bold(pad('Repo', nameW))}  ` +
      `${bold(pad('Branch', branchW))}  ` +
      `${bold(pad('Git', gitW))}  ` +
      `${bold(pad('Last commit', timeW))}`
    );
    console.log(
      `  ${'─'.repeat(nameW)}  ${'─'.repeat(branchW)}  ${'─'.repeat(gitW)}  ${'─'.repeat(timeW)}`
    );
    for (const item of items) {
      const g = item.git;
      const dirtyStr = g.dirty > 0
        ? red(`${g.dirty}`)
        : '';
      const syncStr  = g.ahead > 0 || g.behind > 0
        ? yellow(`↑${g.ahead} ↓${g.behind}`)
        : '';
      const gitCol = [dirtyStr, syncStr].filter(Boolean).join('  ') || green('ok');
      console.log(
        `  ${pad(cyan(item.name), nameW)}  ` +
        `${pad(g.branch, branchW)}  ` +
        `${pad(gitCol, gitW)}  ` +
        `${relativeTime(g.lastCommit)}`
      );
    }
  }

  console.log('');
  console.log(bold('  ashlr status') + gray(` — ${repos.length} repos tracked`));
  console.log('');

  if (dirty.length > 0) {
    console.log(bold(red(`  Dirty (${dirty.length})`)));
    printRepoTable(dirty);
    console.log('');
  }

  if (offSync.length > 0) {
    console.log(bold(yellow(`  Off-sync (${offSync.length})`)));
    printRepoTable(offSync);
    console.log('');
  }

  if (stale.length > 0) {
    console.log(bold(gray(`  Stale — >  ${cfg.staleDays}d (${stale.length})`)));
    printRepoTable(stale);
    console.log('');
  }

  const cleanActive = repos.filter(i =>
    !dirty.includes(i) && !offSync.includes(i) && !stale.includes(i)
  );

  console.log(
    `  ${green(`${cleanActive.length} clean`)}  ` +
    `${red(`${dirty.length} dirty`)}  ` +
    `${yellow(`${offSync.length} off-sync`)}  ` +
    `${gray(`${stale.length} stale`)}`
  );
  console.log('');

  // Launch every best-effort probe and lazy import up front so module
  // compilation and spawned children overlap the serial sections below.
  // Printed order is unchanged — each promise is awaited at its own section
  // and every failure resolves to null (status never breaks on a probe).
  const toolsRegP = (async () => {
    const fn = await tryGetToolsRegistry();
    return fn ? await fn() : null;
  })().catch(() => null);
  const mcpRegP = (async () => {
    const fn = await tryDiscoverMcpServers();
    return fn ? await fn() : null;
  })().catch(() => null);
  // The async rollup runs its per-repo `git log` spawns concurrently (bounded)
  // instead of one blocking execFileSync per tracked repo, and starting it here
  // overlaps them with the tool and MCP probes above.
  const rollupP = import('../core/observability/rollup.js')
    .then((m) => m.buildRollupAsync('7d', cfg))
    .catch(() => null);
  const genomeModP = import('../core/genome/store.js').catch(() => null);
  const cwd = process.cwd();
  // Async variants keep the event loop free — the gh/vercel calls overlap the
  // serial sections instead of blocking inside them (was 4 serial `gh` spawns).
  const ghStatusP = tryGithubStatus()
    .then((fn) => (fn ? fn(cwd) : null))
    .catch(() => null);
  const vcStatusP = tryVercelStatus()
    .then((fn) => (fn ? fn(cwd) : null))
    .catch(() => null);
  const identityFnP = tryGetIdentity();
  const custodyP = import('./status-custody.js').catch(() => null);
  const preflightP = import('./status-preflight.js').catch(() => null);
  const resourcesP = import('./resources.js')
    .then((m) => m.resourceStatusLine(cfg))
    .catch(() => null);

  // ── M3 Ecosystem summary (degrades gracefully when a registry fails to load) ──
  const [toolsReg, mcpReg] = await Promise.all([toolsRegP, mcpRegP]);

  const ecosystemParts: string[] = [];

  if (toolsReg) {
    try {
      const installedNames = toolsReg.tools
        .filter(t => t.installed)
        .map(t => t.id)
        .slice(0, 5); // show up to 5 names; remainder implied by count
      const moreCount = toolsReg.installedCount - installedNames.length;
      const nameList = installedNames.join(', ') + (moreCount > 0 ? `, +${moreCount}` : '');
      ecosystemParts.push(
        `${bold('Tools:')} ${cyan(`${toolsReg.installedCount}/${toolsReg.tools.length} installed`)}` +
        (installedNames.length > 0 ? ` ${dim('—')} ${gray(nameList)}` : '')
      );
    } catch {
      // silently skip on error
    }
  }

  if (mcpReg) {
    ecosystemParts.push(
      `${bold('MCP servers:')} ${cyan(`${mcpReg.servers.length} discovered`)}`
    );
  }

  if (ecosystemParts.length > 0) {
    console.log(`  ${ecosystemParts.join(`  ${dim('·')}  `)}`);
    console.log('');
  }

  // ── M5 Activity summary (best-effort; silently skipped on error) ──────────
  try {
    const rollup = await rollupP;
    if (rollup) {
      const t = rollup.totals;
      const tokK = ((t.tokensIn + t.tokensOut) / 1000).toFixed(1);
      const cost = t.estCostUsd.toFixed(2);
      const BUDGET_SUFFIX: Record<string, string> = {
        over: `  ${red('● over budget')}`,
        warn: `  ${yellow('● near cap')}`,
      };
      const budgetSuffix = BUDGET_SUFFIX[rollup.budget.level] ?? '';
      console.log(
        `  ${bold('Activity (7d):')} ${cyan(`${t.sessions} sessions`)}  ${dim('·')}  ` +
        `${cyan(`${tokK}k tokens`)}  ${dim('·')}  ` +
        `${cyan(`$${cost}`)}  ${dim('·')}  ` +
        `${cyan(`${t.commits} commits`)}` +
        budgetSuffix
      );
      console.log('');
    }
  } catch {
    // silently omit — never break status
  }

  // ── M7 Genome summary (best-effort; silently omitted on error) ────────────
  try {
    const genomeMod = await genomeModP;
    const health = genomeMod?.genomeHealth(cfg);
    if (health) {
      console.log(
        `  ${bold('Memory:')} ${cyan(`${health.totalEntries} genome entries`)} across ` +
        `${cyan(`${health.projects} project${health.projects !== 1 ? 's' : ''}`)}` +
        (health.embeddingsAvailable ? `  ${dim('·')}  ${gray('embeddings available')}` : '')
      );
      console.log('');
    }
  } catch {
    // silently omit — genome may not be built yet; never break status
  }

  // ── M18 GitHub / Vercel / Identity one-liners (best-effort; never break status) ──
  // All reads are bounded (reuse installed CLIs; they own auth) and silently
  // omitted when not applicable (not a gh repo, no vercel link, not logged in).

  // GitHub: only surface when cwd is a gh repo
  try {
    const gs = await ghStatusP;
    if (gs) {
      if (gs.isRepo) {
        const ciStr = gs.ci === 'passing'
          ? green('CI passing')
          : gs.ci === 'failing'
            ? red('CI failing')
            : gs.ci === 'pending'
              ? yellow('CI pending')
              : dim('no CI');
        const repoLabel = gs.repo ? gray(` (${gs.repo})`) : '';
        console.log(
          `  ${bold('GitHub:')} ${cyan(`${gs.openPrs} open PR${gs.openPrs !== 1 ? 's' : ''}`)}` +
          `  ${dim('·')}  ${cyan(`${gs.openIssues} open issue${gs.openIssues !== 1 ? 's' : ''}`)}` +
          `  ${dim('·')}  ${ciStr}${repoLabel}`
        );
        if (gs.repo) {
          const { collectMergeEtas, formatMergeEta } = await import('../core/merge-eta.js');
          for (const eta of collectMergeEtas(cwd, gs.repo)) console.log(`    ${formatMergeEta(eta)}`);
        }
        console.log('');
      }
    }
  } catch {
    // silently omit — never break status
  }

  // Vercel: only surface when a project is linked
  try {
    const vs = await vcStatusP;
    if (vs) {
      if (vs.linked) {
        const stateStr = vs.latestState
          ? (vs.latestState === 'READY' ? green(vs.latestState) : yellow(vs.latestState))
          : dim('unknown');
        const urlStr = vs.url ? `  ${dim('·')}  ${cyan(vs.url)}` : '';
        console.log(`  ${bold('Vercel:')} ${stateStr}${urlStr}`);
        console.log('');
      }
    }
  } catch {
    // silently omit — never break status
  }

  // Identity: only surface when phantom is logged in
  try {
    const identityFn = await identityFnP;
    if (identityFn) {
      const id = identityFn();
      if (id.loggedIn && id.user) {
        const tierStr = id.tier ? `  ${dim('·')}  tier ${cyan(id.tier)}` : '';
        const teamStr = id.team ? `  ${dim('·')}  team ${cyan(id.team)}` : '';
        console.log(`  ${bold('You:')} ${cyan(id.user)}${tierStr}${teamStr}`);
        console.log('');
      }
    }
  } catch {
    // silently omit — never break status
  }

  // Custody: receipt.v1 and spawn custody counts (value-free; quiet when unused)
  try {
    const custodyMod = await custodyP;
    const custody = custodyMod?.gatherCustodyStatus();
    if (custodyMod && custody) {
      console.log(`  ${bold('Custody:')} ${custodyMod.formatCustodyStatusLine(custody)}`);
      console.log('');
    }
  } catch {
    // silently omit; never break status
  }

  // Phantom strict preflight: only when the spawn gate is on (value-free)
  try {
    const preMod = await preflightP;
    const pre = preMod?.gatherPreflightStatus();
    if (preMod && pre) {
      console.log(`  ${bold('Preflight:')} ${preMod.formatPreflightStatusLine(pre)}`);
      console.log('');
    }
  } catch {
    // silently omit; never break status
  }

  // ── M253 Resource Control Plane summary (best-effort; never break status) ──
  const line = await resourcesP;
  if (line) {
    console.log(`  ${line}`);
    console.log('');
  }
}

// ─── Command: ls ─────────────────────────────────────────────────────────────

async function cmdLs(args: string[]): Promise<void> {
  if (wantsHelp(args)) {
    printCoreUsage('ls', 'List all indexed items, optionally filtered by category.', [
      ['phm ls [category]', 'exact category match first, then partial match fallback'],
    ]);
    return;
  }
  const catFilter = args.filter(a => !a.startsWith('--'))[0] ?? null;
  const cfg = loadConfig();
  const idx = await requireIndex(cfg);

  let items = idx.items;
  if (catFilter) {
    const q = catFilter.toLowerCase();
    items = items.filter(i => (i.category ?? '').toLowerCase() === q);
    if (items.length === 0) {
      // Partial match fallback
      items = idx.items.filter(i => (i.category ?? '').toLowerCase().includes(q));
    }
    if (items.length === 0) {
      const known = [...new Set(idx.items.map(i => i.category).filter((c): c is string => Boolean(c)))].sort();
      die(`No items found in category "${catFilter}". ${known.length ? `Known categories: ${known.join(', ')}. ` : ''}` +
        'Run `phm ls` to list everything, or `phm index --refresh` if the folder was added since the last index.');
    }
  }

  const nameW = Math.min(40, Math.max(10, ...items.map(i => i.name.length)));
  const kindW = 10;
  const catW  = 16;

  console.log('');
  console.log(`  ${bold(pad('Name', nameW))}  ${bold(pad('Kind', kindW))}  ${bold(pad('Category', catW))}  ${bold('Description')}`);
  console.log(`  ${'─'.repeat(nameW)}  ${'─'.repeat(kindW)}  ${'─'.repeat(catW)}  ${'─'.repeat(30)}`);

  // Sort: repos first, then by category, then by name
  const sorted = [...items].sort((a, b) => {
    if (a.kind === 'repo' && b.kind !== 'repo') return -1;
    if (a.kind !== 'repo' && b.kind === 'repo') return 1;
    const catCmp = (a.category ?? '').localeCompare(b.category ?? '');
    if (catCmp !== 0) return catCmp;
    return a.name.localeCompare(b.name);
  });

  for (const item of sorted) {
    const kindColor = item.kind === 'repo' ? cyan : item.kind === 'symlink' ? magenta : gray;
    const activeMarker = item.kind === 'repo' && item.active ? green('●') : dim('○');
    const desc = item.description ? dim(item.description.slice(0, 50)) : '';
    console.log(
      `  ${activeMarker} ${pad(item.name, nameW - 2)}  ` +
      `${pad(kindColor(item.kind), kindW)}  ` +
      `${pad(item.category ?? dim('—'), catW)}  ` +
      desc
    );
  }

  console.log('');
  console.log(`  ${dim(`${sorted.length} items${catFilter ? ` in "${catFilter}"` : ''}`)}`);
  console.log('');
}

// ─── Command: open ────────────────────────────────────────────────────────────

async function cmdOpen(args: string[]): Promise<void> {
  if (wantsHelp(args)) {
    printCoreUsage('open', 'Open the best match in your editor; no query opens the picker.', [
      ['phm open [query]', 'top match opens directly; no query opens the interactive picker'],
    ]);
    return;
  }
  const query = args.filter(a => !a.startsWith('--')).join(' ');
  const cfg = loadConfig();
  const idx = await requireIndex(cfg);

  let chosen: IndexedItem | null = null;

  if (query) {
    const candidates = filterItems(idx.items, query);
    if (candidates.length === 0) {
      die(noIndexMatchMessage(query));
    }
    // Take top match directly if score is unambiguous, else pick
    chosen = candidates[0];
  } else {
    chosen = await pick(idx.items);
  }

  if (!chosen) {
    const failure = selectionFailure('open', {
      headless: process.stdin.isTTY !== true || process.stdout.isTTY !== true,
      query,
      itemCount: idx.items.length,
    });
    die(failure.message, failure.code);
  }

  openInEditor(chosen.path, cfg);
  console.log(green('opened: ') + chosen.path);
}

// ─── Command: tidy ────────────────────────────────────────────────────────────

function cmdTidy(args: string[]): void {
  if (wantsHelp(args)) {
    printCoreUsage('tidy', 'Show (or apply) tidy moves for loose Desktop files.', [
      ['phm tidy', 'dry-run: print the planned moves'],
      ['phm tidy --apply', 'apply the moves'],
      ['phm tidy --json', 'emit the TidyPlan as JSON (with --apply, the post-apply plan)'],
    ]);
    return;
  }
  const apply = args.includes('--apply');
  const json  = args.includes('--json');
  const cfg = loadConfig();
  const plan = planTidy(cfg);

  // ── Machine output ──────────────────────────────────────────────────────
  // With --json, emit ONLY the TidyPlan as JSON on stdout with zero color or
  // log noise. The Raycast "Tidy Desktop" command relies on this contract.
  // Supports `--json --apply` to apply first, then emit the post-apply plan.
  if (json) {
    if (apply) {
      applyTidy(plan);
      // Recompute so the emitted plan reflects the new (tidied) state.
      const after = planTidy(cfg);
      process.stdout.write(JSON.stringify(after));
    } else {
      process.stdout.write(JSON.stringify(plan));
    }
    return;
  }

  const fromW = 50;
  const toW   = 50;

  if (plan.moves.length === 0 && plan.skipped.length === 0) {
    console.log('');
    console.log(`  ${green('Nothing to tidy.')} Desktop is already organized.`);
    console.log('');
    return;
  }

  if (plan.moves.length > 0) {
    console.log('');
    console.log(bold(apply ? '  Applying tidy moves:' : '  Tidy dry-run (use --apply to execute):'));
    console.log('');
    console.log(`  ${bold(pad('From', fromW))}  ${bold(pad('To', toW))}  ${bold('Rule')}`);
    console.log(`  ${'─'.repeat(fromW)}  ${'─'.repeat(toW)}  ${'─'.repeat(20)}`);

    for (const move of plan.moves) {
      // Show relative-ish paths
      const fromShort = move.from.replace(process.env['HOME'] ?? '', '~');
      const toShort   = move.to.replace(process.env['HOME'] ?? '', '~');
      console.log(
        `  ${pad(fromShort, fromW)}  ${cyan(pad(toShort, toW))}  ${dim(move.rule)}`
      );
    }
    console.log('');
  }

  if (plan.skipped.length > 0) {
    console.log(`  ${dim(`Skipped ${plan.skipped.length} path(s):`)}`);
    for (const s of plan.skipped) {
      const shortPath = s.path.replace(process.env['HOME'] ?? '', '~');
      console.log(`  ${dim(pad(shortPath, fromW))}  ${gray(s.reason)}`);
    }
    console.log('');
  }

  if (apply) {
    applyTidy(plan);
    console.log(green(`  Applied ${plan.moves.length} move(s).`));
    console.log('');
  } else if (plan.moves.length > 0) {
    console.log(`  ${yellow(`${plan.moves.length} move(s) planned.`)} Run with ${bold('--apply')} to execute.`);
    console.log('');
  }
}

// ─── Command: config ─────────────────────────────────────────────────────────

function formatEffectiveValue<T>(entry: EffectiveConfigValue<T>): string {
  return `${String(entry.value)} ${dim(`(${entry.source})`)}`;
}

function formatEffectiveConfigSnapshot(snapshot: EffectiveConfigSnapshot): string {
  const lines: string[] = [];
  lines.push('Effective config');
  lines.push(`  file:       ${snapshot.configPath}`);
  lines.push(`  parsed:     ${snapshot.configFile.exists ? (snapshot.configFile.parsed ? 'yes' : 'no') : 'missing'}`);
  lines.push('');
  lines.push('Autonomy');
  lines.push(`  control:    ${formatEffectiveValue(snapshot.autonomy.controlMode)}`);
  lines.push(`  loop:       ${formatEffectiveValue(snapshot.autonomy.controlLoop)}`);
  lines.push(`  routing:    ${formatEffectiveValue(snapshot.autonomy.routingPolicy)}`);
  lines.push(`  learned:    ${formatEffectiveValue(snapshot.autonomy.learnedRouting)}`);
  lines.push(`  resources:  ${formatEffectiveValue(snapshot.autonomy.resourceAwareDispatch)}`);
  lines.push(`  kill flag:  ${formatEffectiveValue(snapshot.autonomy.killSwitch)}`);
  lines.push('');
  lines.push('Daemon');
  lines.push(`  budget:     $${snapshot.daemon.dailyBudgetUsd.value.toFixed(2)} ${dim(`(${snapshot.daemon.dailyBudgetUsd.source})`)}`);
  lines.push(`  per tick:   ${formatEffectiveValue(snapshot.daemon.perTickItems)}`);
  lines.push(`  parallel:   ${formatEffectiveValue(snapshot.daemon.parallel)}`);
  lines.push(`  interval:   ${formatEffectiveValue(snapshot.daemon.intervalMs)}ms`);
  lines.push(`  mode:       ${formatEffectiveValue(snapshot.daemon.mode)}`);
  lines.push(`  max conc:   ${formatEffectiveValue(snapshot.daemon.maxConcurrent)}`);
  lines.push(`  tiers:      local=${snapshot.daemon.concurrency.local.value}, cloud=${snapshot.daemon.concurrency.cloud.value}, total=${snapshot.daemon.concurrency.total.value}`);
  lines.push('');
  lines.push('Foundry');
  lines.push(`  enabled:    ${formatEffectiveValue(snapshot.foundry.enabled)}`);
  lines.push(`  backends:   ${snapshot.foundry.allowedBackends.value.join(', ')} ${dim(`(${snapshot.foundry.allowedBackends.source})`)}`);
  lines.push(`  sandbox:    ${formatEffectiveValue(snapshot.foundry.sandboxExternal)}`);
  lines.push(`  gate:       ${formatEffectiveValue(snapshot.foundry.completenessGate)}`);
  lines.push(`  min value:  ${formatEffectiveValue(snapshot.foundry.minItemValue)}`);
  lines.push(`  automerge:  ${snapshot.foundry.autoMerge.enabled.value ? 'on' : 'off'} ${dim(`(${snapshot.foundry.autoMerge.enabled.source})`)}, trust=${snapshot.foundry.autoMerge.trustBasis.value}, maxRisk=${snapshot.foundry.autoMerge.maxRisk.value}`);
  lines.push(`  fabric:     gateway=${snapshot.foundry.fabric.gateway.value}, resourceAware=${snapshot.foundry.fabric.resourceAware.value}, concurrent=${snapshot.foundry.fabric.concurrentDispatch.value}`);
  lines.push('');
  lines.push('Backends');
  for (const backend of snapshot.backends) {
    const model = backend.model.value ?? '—';
    const api = backend.apiKeyEnvName ? ` apiKeyEnv=${backend.apiKeyEnvName}` : '';
    lines.push(`  ${backend.backend}: ${backend.kind}/${backend.tier} model=${model} ${dim(`(${backend.model.source})`)}${api}`);
  }
  if (snapshot.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings');
    for (const warning of snapshot.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join('\n');
}

async function cmdConfig(args: string[]): Promise<void> {
  const subCmd = args[0];
  const CONFIG_USAGE =
    'Usage: ashlr config [path|list|get <key>|set <key> <value>|set <key> --json <value>|effective [--json]]';

  // `config set <key> --help` (or `set --help <value>`) used to store "--help"
  // as the value or the key. If the flag is the first operand (no key given),
  // print usage to stdout and exit 0; otherwise refuse with exit 2.
  if (subCmd === 'set' && (args.includes('--help') || args.includes('-h'))) {
    if (args[1] === '--help' || args[1] === '-h') {
      console.log(CONFIG_SET_USAGE);
      return;
    }
    die(CONFIG_SET_USAGE, 2);
  }

  if (wantsHelp(args) || subCmd === 'help') {
    console.log(CONFIG_USAGE);
    console.log('  (no args) or path  print the config file path');
    console.log('  list               print a summary of the config');
    return;
  }

  if (subCmd === 'effective') {
    const jsonMode = args.includes('--json');
    const { loadEffectiveConfigSnapshot } = await import('../core/effective-config.js');
    const snapshot = loadEffectiveConfigSnapshot();
    if (jsonMode) {
      console.log(JSON.stringify(snapshot, null, 2));
      return;
    }
    console.log('');
    console.log(bold('  ashlr config effective') + gray(' — read-only operator settings'));
    console.log('');
    for (const line of formatEffectiveConfigSnapshot(snapshot).split('\n')) {
      console.log('  ' + line);
    }
    console.log('');
    return;
  }

  // A typo such as `config gt roots` used to print the summary and exit 0.
  if (subCmd && !['path', 'list', 'show', 'get', 'set'].includes(subCmd)) {
    die(`Unknown config subcommand: ${subCmd}\n${CONFIG_USAGE}`, 2);
  }

  const cfg = loadConfig();

  if (!subCmd || subCmd === 'path') {
    console.log(CONFIG_PATH);
    return;
  }

  if (subCmd === 'get') {
    const key = args[1];
    if (!key) die('Usage: ashlr config get <key>. Missing the setting name: run `phm config list` to see settings, then e.g. `phm config get editor`.', 2);
    const val = getConfigValue(cfg, key);
    if (val === undefined) {
      die('Setting not found in config. Run `phm config list` to see the main settings and check the spelling.');
    }
    if (isSensitiveKey(key)) {
      console.log('<redacted>');
    } else {
      console.log(typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val));
    }
    return;
  }

  if (subCmd === 'set') {
    const key         = args[1];
    // --json flag: the token immediately after --json is the JSON value
    const jsonFlagIdx = args.indexOf('--json');
    const hasJsonFlag = jsonFlagIdx !== -1;
    const jsonValue   = hasJsonFlag ? args[jsonFlagIdx + 1] : undefined;
    // Plain scalar value: args[2] when --json is not present
    const rawValue    = hasJsonFlag ? undefined : args[2];

    if (!key) die(`${CONFIG_SET_USAGE}. Missing the setting name: run \`phm config list\` to see settings, then e.g. \`phm config set editor code\`.`, 2);
    assertSafeConfigKey(key);
    const repairHandoffV2WasEnabled = cfg.foundry?.repairHandoffV2Write === true;
    const previousRepairHandoffV2Activation = cfg.foundry?.repairHandoffV2Activation
      ? { ...cfg.foundry.repairHandoffV2Activation }
      : undefined;

    const topKey = key.split('.')[0];
    // Keys that must never be overwritten with a coerced scalar string.
    const STRUCTURED_KEYS = new Set([
      'keepers', 'tidyRules', 'roots', 'categories', 'models', 'telemetry', 'tools', 'phantom',
    ]);
    const existing    = getConfigValue(cfg, key);
    const isStructured =
      Array.isArray(existing) || (existing !== null && typeof existing === 'object');

    const jsonHelp = 'Run `phm config --help` and pass one quoted JSON value after --json.';
    if (hasJsonFlag && jsonValue === undefined) {
      die(`The setting was not updated because --json has no value. ${jsonHelp}`, 2);
    }
    if (!hasJsonFlag && STRUCTURED_KEYS.has(topKey) && isStructured) {
      die(`This setting holds an ${Array.isArray(existing) ? 'array' : 'object'} and requires --json. ${jsonHelp}`, 2);
    }

    // Scalar path: --json is allowed but not required
    if (hasJsonFlag && jsonValue !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonValue);
      } catch {
        die(`The setting was not updated because --json received invalid JSON. ${jsonHelp}`, 2);
      }
      setByPath(cfg, key, parsed);
      persistConfigSet(cfg, repairHandoffV2WasEnabled, previousRepairHandoffV2Activation, key);
      const persisted = getConfigValue(cfg, key);
      const shown = isSensitiveKey(key) ? '<redacted>' : JSON.stringify(persisted);
      console.log(`${green('set')} ${key} = ${shown}`);
      return;
    }
    if (rawValue === undefined) die(`${CONFIG_SET_USAGE}. Missing the value for "${key}": run \`phm config get ${key}\` to see the current one, then \`phm config set ${key} <value>\`.`, 2);
    setConfigValue(cfg, key, rawValue);
    persistConfigSet(cfg, repairHandoffV2WasEnabled, previousRepairHandoffV2Activation, key);
    const shown = isSensitiveKey(key) ? '<redacted>' : rawValue;
    console.log(`${green('set')} ${key} = ${shown}`);
    return;
  }

  // `config list` (or `show`): print a formatted summary
  console.log('');
  console.log(bold('  ashlr config') + gray(` — ${CONFIG_PATH}`));
  console.log('');
  console.log(`  ${bold(pad('editor', 20))}  ${cyan(cfg.editor)}`);
  console.log(`  ${bold(pad('staleDays', 20))}  ${cfg.staleDays}`);
  console.log(`  ${bold(pad('roots', 20))}  ${cfg.roots.map(r => r.replace(process.env['HOME'] ?? '', '~')).join(', ')}`);
  console.log(`  ${bold(pad('categories', 20))}  ${Object.keys(cfg.categories).join(', ')}`);
  console.log(`  ${bold(pad('keepers', 20))}  ${cfg.keepers.length} entries`);
  console.log(`  ${bold(pad('tidyRules', 20))}  ${cfg.tidyRules.length} rules`);
  console.log('');
}

// ─── Command: help ────────────────────────────────────────────────────────────

/**
 * M32: help moved to src/cli/help.ts (topic-grouped, searchable, --all).
 * This thin wrapper keeps `ashlr help` working even if the module is missing.
 */
async function cmdHelp(rest: string[] = []): Promise<number> {
  try {
    const mod = await import('./help.js');
    return await mod.cmdHelp(rest);
  } catch {
    console.log('Phantom — local-first command center. Run `phm help` or see the README (ashlr remains compatible).');
    return 0;
  }
}

// ─── Top-level dispatch ───────────────────────────────────────────────────────

async function main(): Promise<void> {
  const argv = process.argv.slice(process.argv[2] === '--debug' ? 3 : 2);

  // ── Internal account-probe helper re-entry ──────────────────────────────
  // Fixed effectful probe helpers; never an arbitrary entrypoint. Inside a
  // Bun single-file binary the helpers have no on-disk path to spawn (every
  // bundled module's import.meta.url lives in the virtual /$bunfs root), so
  // the probe re-executes this binary instead. Each flag is operand-free,
  // must be the entire argv, and maps to exactly one hard-coded import — argv
  // selects a known package-owned helper and nothing else. It is
  // matched before any parsing and is absent from help and completions.
  if (argv.length === 1) {
    if (argv[0] === CLAUDE_TOOL_WORKER_FLAG) {
      const { runClaudeBrokerToolWorker } = await import('../core/sandbox/claude-broker-tool-worker.js');
      await runClaudeBrokerToolWorker();
      return;
    }
    if (argv[0] === PROBE_HELPER_FLAGS.codex) {
      await import('../core/resources/codex-account-probe-process.js');
      return;
    }
    if (argv[0] === PROBE_HELPER_FLAGS.grok) {
      await import('../core/resources/grok-account-probe-process.js');
      return;
    }
    // Same contract, same reason: inside a single-file binary the Anthropic
    // proxy host has no sibling .js to spawn by path, so the binary re-enters
    // itself on this flag. Operand-free like the probes — the port, host and
    // upstream reach the child through the environment, because `node --eval`
    // rejects a trailing operand tail and the three runtimes disagree about
    // argv offsets. See `anthropicProxyHostEnvironment`.
    if (argv[0] === ANTHROPIC_PROXY_HOST_FLAG) {
      await import('../core/local-runtime/llama/anthropic-proxy-process.js');
      return;
    }
    // 3.15: the Devin chat turn process (core/devin/chat-turn-invocation.ts).
    // Same contract: operand-free, the request arrives on stdin.
    // The flag is the invocation module's constant, so the child argv and this
    // dispatch cannot drift apart (a mismatch would drop every Devin chat turn
    // in the Bun binary into the ordinary CLI parser).
    if (argv[0] === DEVIN_CHAT_TURN_FLAG) {
      await import('../core/devin/chat-turn-process.js');
      return;
    }
    // 3.15 agent tools: `ashlr verse-mcp-stdio`, the stdio bridge a seat
    // loads to reach Verse's MCP server (core/verse/verse-mcp-stdio.ts). Same
    // contract: operand-free, the credential comes through the environment
    // (a token FILE path, or the parent-process lookup), never argv.
    if (argv[0] === VERSE_MCP_STDIO_COMMAND) {
      await import('../core/verse/verse-mcp-stdio-process.js');
      return;
    }
    // Detached usage-ping sender: same contract — operand-free, the payload and
    // state path arrive through the environment, never argv (usage-ping.ts).
    if (argv[0] === USAGE_PING_SEND_FLAG) {
      await import('../core/metrics/usage-ping-send-process.js');
      return;
    }
  }

  if (argv[0] === '--_cutoff-checkpoint-supervisor') {
    const { runCutoffCheckpointSupervisor } = await import('../core/daemon/cutoff-checkpoint-child.js');
    process.exitCode = await runCutoffCheckpointSupervisor(argv[1], argv[2]);
    return;
  }
  if (argv[0] === '--_cutoff-checkpoint-worker') {
    const { runCutoffCheckpointWorker } = await import('../core/daemon/cutoff-checkpoint-worker.js');
    process.exitCode = runCutoffCheckpointWorker(argv[1], argv[2]);
    return;
  }

  // ── Internal background-worker entry point ──────────────────────────────
  // When `cmdSwarm --background` spawns a detached worker it re-invokes the
  // CLI as: `ashlr --_worker swarm --resume <id> [...]`
  // Strip the flag and route as if the user typed `ashlr swarm --resume <id>`.
  const workerFlagIdx = argv.indexOf('--_worker');
  if (workerFlagIdx !== -1) {
    argv.splice(workerFlagIdx, 1); // remove --_worker in-place
  }

  const cmd  = argv[0] ?? 'help';
  const rest = argv.slice(1);

  // Reject malformed legacy invocations before they load configuration or the index.
  // Help remains handled by each command so its detailed usage is preserved.
  const legacyUsage: Record<string, { usage: string; flags: string[]; maxOperands?: number }> = {
    index: { usage: 'phm index [--refresh]', flags: ['--refresh'], maxOperands: 0 },
    go: { usage: 'phm go [query] [--open] [--cd]', flags: ['--open', '--cd'] },
    status: { usage: 'phm status [--json]', flags: ['--json'], maxOperands: 0 },
    ls: { usage: 'phm ls [category]', flags: [], maxOperands: 1 },
    open: { usage: 'phm open [query]', flags: [] },
    tidy: { usage: 'phm tidy [--apply] [--json]', flags: ['--apply', '--json'], maxOperands: 0 },
  };
  const legacy = Object.hasOwn(legacyUsage, cmd) ? legacyUsage[cmd] : undefined;
  if (legacy && !wantsHelp(rest)) {
    const operands = rest.filter((arg) => !arg.startsWith('-'));
    const badFlag = rest.find((arg) => arg.startsWith('-') && !legacy.flags.includes(arg));
    if (badFlag || (legacy.maxOperands !== undefined && operands.length > legacy.maxOperands)) {
      // Name what was wrong, not only the usage line.
      const reason = badFlag
        ? (unknownOptionError(cmd, [badFlag], { flags: legacy.flags }) ?? `unknown option: ${badFlag}`)
        : `too many arguments (got ${operands.map((o) => `"${o}"`).join(' ')}). Run \`phm ${cmd} --help\` for usage.`;
      reportCliError(reason);
      console.error(`Usage: ${legacy.usage}`);
      process.exitCode = 2;
      return;
    }
  }

  // Anonymous install / weekly-active ping (docs/TELEMETRY.md). The decision is
  // local and cheap; the send itself runs in a detached child so the command
  // never waits on the network to exit. A help request prints usage and does
  // nothing else, so it records no ping.
  if (cmd !== '--ashlr-handshake' && cmd !== 'help' && !wantsHelp(argv)) {
    void (async () => {
      const version = await resolvePackageVersion();
      const { maybeSendUsagePing } = await import('../core/metrics/usage-ping.js');
      await maybeSendUsagePing('phantom', version);
    })().catch(() => undefined);
  }

  try {
    switch (cmd) {
      case 'check': {
        if (wantsHelp(rest)) {
          printCoreUsage('check', 'Run development checks in a Phantom checkout.', [
            ['phm check [--base <ref>] [--json]', 'Run incremental typechecks, cached lint and affected tests'],
          ]);
          process.exitCode = 0;
          break;
        }
        const script = resolve(process.cwd(), 'scripts/gate.mjs');
        if (!existsSync(script)) {
          console.error('phm check: run from the Phantom repository root (scripts/gate.mjs missing)');
          process.exitCode = 2;
          break;
        }
        const result = spawnSync(process.execPath, [script, '--check', ...rest], { stdio: 'inherit' });
        if (result.error) {
          reportCliError(
            `Could not run the gate script (${cliErrorMessage(result.error)}). ` +
            'Run `node scripts/gate.mjs --check` from the Phantom repository root (`phm --debug check` for a stack trace).',
            result.error,
          );
        }
        process.exitCode = result.status ?? 1;
        break;
      }
      case 'chain': {
        if (wantsHelp(rest)) {
          printCoreUsage('chain', 'Synthetic chain checks.', [
            ['phm chain verify [--json]', 'Run the in-memory chain checks'],
          ]);
          process.exitCode = 0;
          break;
        }
        const { cmdChain } = await import('./chain.js');
        process.exitCode = await cmdChain(rest);
        break;
      }
      case 'route': {
        const { cmdRoute } = await import('./route.js');
        process.exitCode = await cmdRoute(rest);
        break;
      }
      case 'role': {
        const { cmdRole } = await import('./role.js');
        process.exitCode = await cmdRole(rest);
        break;
      }
      case 'pools': {
        const { cmdPools } = await import('./pools.js');
        process.exitCode = await cmdPools(rest);
        break;
      }
      case 'quota': {
        const { cmdQuota } = await import('../core/resources/quota-stale-reconcile.js');
        process.exitCode = await cmdQuota(rest);
        break;
      }
      case 'inventory': {
        const { cmdInventory } = await import('./inventory.js');
        process.exitCode = await cmdInventory(rest);
        break;
      }
      case 'tools': {
        const { cmdTools } = await import('./tools.js');
        process.exitCode = await cmdTools(rest);
        break;
      }

      case 'messages': {
        const { cmdMessages } = await import('./messages.js');
        process.exitCode = await cmdMessages(rest);
        break;
      }
      case 'map': {
        const { cmdMap } = await import('./map.js');
        process.exitCode = await cmdMap(rest);
        break;
      }
      case 'router': {
        const { cmdRouter } = await import('./router.js');
        process.exitCode = await cmdRouter(rest);
        break;
      }
      case 'context': {
        if (rest.includes('--for-agent')) {
          process.exitCode = await (await import('./work-visibility.js')).cmdAgentContext(rest);
          break;
        }
        if (rest[0] === 'pack') {
          process.exitCode = (await import('./context-pack.js')).cmdContextPack(rest.slice(1));
          break;
        }
        const { cmdCompanyContext } = await import('./company-context.js');
        cmdCompanyContext(rest);
        break;
      }
      case 'claim': {
        process.exitCode = await (await import('./work-visibility.js')).cmdWorkClaim(rest);
        break;
      }
      case 'router-calibration': {
        const { cmdRouterCalibration } = await import('./router-calibration.js');
        process.exitCode = await cmdRouterCalibration(rest);
        break;
      }

      case 'index':
        await loadDesktopDeps();
        await cmdIndex(rest);
        break;

      case 'go':
        await loadDesktopDeps();
        await cmdGo(rest);
        break;

      case 'status':
        await loadDesktopDeps();
        await cmdStatus(rest);
        break;

      case 'ls':
        await loadDesktopDeps();
        await cmdLs(rest);
        break;

      case 'open':
        await loadDesktopDeps();
        await cmdOpen(rest);
        break;

      case 'tidy':
        await loadDesktopDeps();
        cmdTidy(rest);
        break;

      case 'config':
        await loadDesktopDeps();
        await cmdConfig(rest);
        break;

      case 'doctor': {
        // Keep onboarding and its provider/service graph off unrelated CLI startup.
        const { cmdDoctor } = await import('./doctor-init.js');
        process.exitCode = await cmdDoctor(rest);
        break;
      }

      case 'autopilot': {
        const { cmdAutopilot } = await import('./autopilot.js');
        process.exitCode = await cmdAutopilot(rest);
        break;
      }

      case 'empties': {
        const { cmdEmpties } = await import('./empties.js');
        process.exitCode = await cmdEmpties(rest);
        break;
      }

      case 'shipped': {
        const { cmdShipped } = await import('./shipped.js');
        process.exitCode = await cmdShipped(rest);
        break;
      }

      case 'mobile': {
        const { cmdMobile } = await import('./mobile.js');
        process.exitCode = await cmdMobile(rest);
        break;
      }

      case 'subagent': {
        const { cmdSubagent } = await import('./subagent.js');
        process.exitCode = await cmdSubagent(rest);
        break;
      }

      case 'needs-you': {
        const { cmdNeedsYou } = await import('./needs-you.js');
        process.exitCode = await cmdNeedsYou(rest);
        break;
      }

      case 'asks': {
        const { cmdAsks } = await import('./asks.js');
        process.exitCode = await cmdAsks(rest);
        break;
      }

      case 'outbox': {
        const { cmdOutbox } = await import('./outbox.js');
        process.exitCode = await cmdOutbox(rest);
        break;
      }

      case 'home': {
        const { cmdHome } = await import('./home.js');
        process.exitCode = await cmdHome(rest);
        break;
      }

      case 'today': {
        const { cmdToday } = await import('./today.js');
        process.exitCode = await cmdToday(rest);
        break;
      }

      case 'throughput': {
        const { cmdThroughput } = await import('./throughput.js');
        process.exitCode = await cmdThroughput(rest);
        break;
      }

      case 'merges': {
        const { cmdMerges } = await import('./merges.js');
        process.exitCode = await cmdMerges(rest);
        break;
      }

      case 'jobs': {
        const { cmdJobs } = await import('./jobs-empty.js');
        process.exitCode = await cmdJobs(rest);
        break;
      }

      case 'self': {
        const { cmdSelf } = await import('./self.js');
        process.exitCode = await cmdSelf(rest);
        break;
      }

      case 'recut': {
        const { cmdRecut } = await import('./recut-check.js');
        process.exitCode = await cmdRecut(rest);
        break;
      }

      case 'land': {
        const { cmdLand } = await import('./land.js');
        process.exitCode = await cmdLand(rest);
        break;
      }

      case 'metrics': {
        const templates = rest[0] === 'templates' || (rest[0] === '--json' && rest[1] === 'templates');
        if (wantsHelp(rest) && !templates) {
          printCoreUsage('metrics', 'Local metrics reports.', [
            ['phm metrics [--hours N] [--json]', 'How well the loop is running, in one glance'],
            ['phm metrics templates [--stdin] [--json]', 'Rank router template outcomes from a snapshot'],
            ['phm metrics idle --status <snapshot.json> --jobs <jobs.jsonl> [--json]', 'Estimate idle slot-minutes'],
            ['phm metrics loop [--dry-run] [--json]', 'Self-awareness loop: throughput, loop times, cost, capacity per node'],
            ['phm metrics rate [--rate N] [--limit N] [--json]', 'Grade unjudged merged PRs into pr.rated telemetry rows'],
            ['phm metrics prod [--repo OWNER/REPO ...] [--lane NAME] [--bridge-label LABEL] [--json]', 'Read bridge PR publication evidence'],
          ]);
          process.exitCode = 0;
          break;
        }
        const { cmdMetrics } = await import('./metrics.js');
        process.exitCode = await cmdMetrics(rest);
        break;
      }

      case 'improve': {
        const { cmdImprove } = await import('./improve.js');
        process.exitCode = await cmdImprove(rest);
        break;
      }

      case 'steward': {
        const { cmdSteward } = await import('./steward.js');
        process.exitCode = await cmdSteward(rest);
        break;
      }

      case 'lanes': {
        const { cmdLanes } = await import('./lanes.js');
        process.exitCode = await cmdLanes(rest);
        break;
      }

      case 'tune': {
        process.exitCode = await (await import('./tune.js')).cmdTune(rest);
        break;
      }
      case 'org': {
        const { cmdOrg } = await import('./org.js');
        process.exitCode = await cmdOrg(rest);
        break;
      }
      case 'approvals': {
        const { cmdApprovals } = await import('./approvals.js');
        process.exitCode = await cmdApprovals(rest);
        break;
      }
      case 'decisions': {
        const { cmdDecisions } = await import('./approvals.js');
        process.exitCode = await cmdDecisions(rest);
        break;
      }
      case 'team': {
        const { cmdTeam } = await import('./team.js');
        process.exitCode = await cmdTeam(rest);
        break;
      }

      case 'companions': {
        const cmdCompanions = await loadCompanionsCmd();
        process.exitCode = await cmdCompanions(rest);
        break;
      }

      case 'graph': {
        const { cmdGraph } = await import('./graph.js');
        process.exitCode = await cmdGraph(rest);
        break;
      }

      case 'init': {
        const { cmdInit } = await import('./doctor-init.js');
        process.exitCode = await cmdInit(rest);
        break;
      }

      case 'setup': {
        const { cmdSetup } = await import('./setup.js');
        process.exitCode = await cmdSetup(rest);
        break;
      }

      case 'install': {
        const { cmdInstall } = await import('./install.js');
        process.exitCode = await cmdInstall(rest);
        break;
      }

      case 'mcp': {
        const cmdMcp = await loadMcpCmd();
        process.exitCode = await cmdMcp(rest);
        break;
      }

      case 'checkpoint': {
        if (wantsHelp(rest)) {
          printCoreUsage('checkpoint', 'Resume a saved checkpoint.', [
            ['phm checkpoint resume', 'Resume the saved checkpoint'],
          ]);
          process.exitCode = 0;
          break;
        }
        const { cmdCheckpoint } = await import('./checkpoint.js');
        process.exitCode = await cmdCheckpoint(rest);
        break;
      }
      case 'trail': {
        if (wantsHelp(rest)) {
          printCoreUsage('trail', 'Stigmergic file markers.', [
            ['phm trail claim|beat|release|save|list|show|resume|sweep', 'File markers for stalled work'],
          ]);
          process.exitCode = 0;
          break;
        }
        const { cmdTrail } = await import('./trail.js');
        process.exitCode = await cmdTrail(rest);
        break;
      }
      case 'sessions': {
        const { cmdSessions } = await import('./sessions.js');
        process.exitCode = await cmdSessions(rest);
        break;
      }

      case 'run': {
        // --no-memory is passed through to cmdRun as-is; run.ts parses it
        // into RunOptions.noMemory for the orchestrator's genome injection gate.
        const cmdRun = await loadRunCmd();
        process.exitCode = await cmdRun(rest);
        break;
      }

      case 'runs': {
        const cmdRuns = await loadRunsCmd();
        process.exitCode = await cmdRuns(rest);
        break;
      }

      case 'eval': {
        // M44: local-agent eval harness — runs fixtures with adaptive
        // prompts OFF vs ON and reports steps/done/tokens.
        const cmdEval = await loadEvalCmd();
        process.exitCode = await cmdEval(rest);
        break;
      }

      case 'queue': {
        process.exitCode = await (await import('./queue.js')).cmdQueue(rest);
        break;
      }

      case 'issues': {
        process.exitCode = await (await import('./issues.js')).cmdIssues(rest);
        break;
      }

      case 'incident': {
        process.exitCode = await (await import('./incident.js')).cmdIncident(rest);
        break;
      }

      case 'select': {
        process.exitCode = await (await import('./select.js')).cmdSelect(rest);
        break;
      }

      case 'job': {
        process.exitCode = await (await import('./job.js')).cmdJob(rest);
        break;
      }

      case 'pool': {
        process.exitCode = await (await import('./pool.js')).cmdPool(rest);
        break;
      }

      case 'admission': {
        process.exitCode = await (await import('./admission.js')).cmdAdmission(rest);
        break;
      }

      case 'daily-fix': {
        const cmdDailyFix = await loadDailyFixCmd();
        process.exitCode = await cmdDailyFix(rest);
        break;
      }
      case 'benchmark': {
        process.exitCode = await (await loadBenchmarkCmd())(rest);
        break;
      }

      case 'skills': {
        const cmdSkills = await loadSkillsCmd();
        process.exitCode = await cmdSkills(rest);
        break;
      }

      case '__skills-audit-worker': {
        const cmdSkillsAuditWorker = await loadSkillsAuditWorkerCmd();
        process.exitCode = await cmdSkillsAuditWorker(rest);
        break;
      }

      case 'pulse': {
        const cmdPulse = await loadPulseCmd();
        process.exitCode = await cmdPulse(rest);
        break;
      }

      case 'pulse-export': {
        // M89: fleet→pulse OTLP backfill/manual export
        const cmdPulse = await loadPulseCmd();
        process.exitCode = await cmdPulse(['export', ...rest]);
        break;
      }

      case 'pulse-test': {
        // M91: fleet→pulse connectivity + auth probe
        const cmdPulseTest = await loadPulseTestCmd();
        process.exitCode = await cmdPulseTest(rest);
        break;
      }

      case 'new': {
        const cmdNew = await loadNewCmd();
        process.exitCode = await cmdNew(rest);
        break;
      }

      case 'ship': {
        const cmdShip = await loadShipCmd();
        process.exitCode = await cmdShip(rest);
        break;
      }

      case 'recall': {
        const cmdRecall = await loadRecallCmd();
        process.exitCode = await cmdRecall(rest);
        break;
      }

      case 'learn': {
        const cmdLearn = await loadLearnCmd();
        process.exitCode = await cmdLearn(rest);
        break;
      }

      case 'genome': {
        const cmdGenome = await loadGenomeCmd();
        process.exitCode = await cmdGenome(rest);
        break;
      }

      case 'app': {
        process.exitCode = await (await import('./app.js')).cmdApp(rest);
        break;
      }
      case 'desktop': {
        process.exitCode = await (await loadDesktopCmd())(rest);
        break;
      }
      case 'apps': {
        process.exitCode = await (await loadAppsCmd())(rest);
        break;
      }
      case 'browser': {
        process.exitCode = await (await loadBrowserCmd())(rest);
        break;
      }
      case 'desktopctl': {
        process.exitCode = await (await loadDesktopctlCmd())(rest);
        break;
      }
      case 'desktop-update': {
        process.exitCode = await (await loadDesktopUpdateCmd())(rest);
        break;
      }
      case 'self-update': {
        const { cmdSelfUpdate } = await import('./self-update.js');
        process.exitCode = await cmdSelfUpdate(rest);
        break;
      }
      case 'self-swap': {
        const { cmdSelfSwap } = await import('./self-swap.js');
        process.exitCode = await cmdSelfSwap(rest);
        break;
      }
      // People try `phm upgrade` first; it used to be an unknown command.
      case 'update':
      case 'upgrade': {
        const cmdUpdate = await loadUpdateCmd();
        process.exitCode = await cmdUpdate(rest);
        break;
      }

      case 'caps': {
        const { cmdCaps } = await import('./caps.js');
        process.exitCode = await cmdCaps(rest);
        break;
      }

      case 'constitution': {
        const { cmdConstitution } = await import('./constitution.js');
        process.exitCode = await cmdConstitution(rest);
        break;
      }
      case 'spec': {
        const cmdSpec = await loadSpecCmd();
        process.exitCode = await cmdSpec(rest);
        break;
      }

      case 'swarm': {
        // Internal --_worker flag: a detached background process spawned by
        // cmdSwarm --background re-invokes the CLI with this flag to resume
        // and drive the swarm without a TTY. Route directly to cmdSwarm which
        // handles the --resume path (the worker argv is passed through as-is).
        const cmdSwarm = await loadSwarmCmd();
        process.exitCode = await cmdSwarm(rest);
        break;
      }

      case 'swarms': {
        const cmdSwarms = await loadSwarmsCmd();
        process.exitCode = await cmdSwarms(rest);
        break;
      }

      case 'top': {
        const { cmdTop } = await import('./top.js');
        process.exitCode = await cmdTop(rest);
        break;
      }

      case 'tui':
      case 'dash': {
        const cmdTui = await loadTuiCmd();
        process.exitCode = await cmdTui(rest);
        break;
      }

      case 'dashboard': {
        // M211: persistent fleet dashboard — installs launchd LaunchAgent +
        // opens browser. `--stop` / `--status` subcommands also supported.
        const cmdDashboard = await loadDashboardCmd();
        process.exitCode = await cmdDashboard(rest);
        break;
      }

      case 'pages': {
        // COS report pages: publish a .md/.json report into the loopback
        // dashboard at /pages/<slug>, or list published pages.
        const cmdPages = await loadPagesCmd();
        process.exitCode = await cmdPages(rest);
        break;
      }

      case 'publish': {
        // Finish a half-done publish: open the PR for a pushed fork branch.
        const cmdPublish = await loadPublishCmd();
        process.exitCode = await cmdPublish(rest);
        break;
      }

      case 'serve': {
        const cmdServe = await loadServeCmd();
        process.exitCode = await cmdServe(rest);
        break;
      }

      case 'verse': {
        // Ashlr Verse: serve with dispatch forced on, opens /verse/.
        const cmdVerse = await loadVerseCmd();
        process.exitCode = await cmdVerse(rest);
        break;
      }

      case 'console': {
        // The Phantom name for `verse`: same flags, opens /app/.
        const cmdConsole = await loadConsoleCmd();
        process.exitCode = await cmdConsole(rest);
        break;
      }

      case 'models': {
        const cmdModels = await loadModelsCmd();
        process.exitCode = await cmdModels(rest);
        break;
      }

      case 'gh': {
        const cmdGh = await loadGhCmd();
        process.exitCode = await cmdGh(rest);
        break;
      }

      case 'vercel': {
        const cmdVercel = await loadVercelCmd();
        process.exitCode = await cmdVercel(rest);
        break;
      }

      case 'wire': {
        const cmdWire = await loadWireCmd();
        process.exitCode = await cmdWire(rest);
        break;
      }

      case 'notify': {
        const cmdNotify = await loadNotifyCmd();
        process.exitCode = await cmdNotify(rest);
        break;
      }

      case 'telemetry': {
        const cmdTelemetry = await loadTelemetryCmd();
        process.exitCode = await cmdTelemetry(rest);
        break;
      }

      case 'worktrees': {
        if (rest[0] === 'prune') {
          const { cmdWorktreesPrune } = await import('./worktrees-prune.js');
          process.exitCode = await cmdWorktreesPrune(rest.slice(1));
        } else {
          const { cmdWorktrees } = await import('./worktrees.js');
          process.exitCode = await cmdWorktrees(rest);
        }
        break;
      }

      case 'host': {
        const { cmdHost } = await import('./host.js');
        process.exitCode = await cmdHost(rest);
        break;
      }

      case 'disk': {
        const { cmdDisk } = await import('./disk.js');
        process.exitCode = await cmdDisk(rest);
        break;
      }

      case 'autofix': {
        const { cmdAutofix } = await import('./autofix.js');
        process.exitCode = await cmdAutofix(rest);
        break;
      }

      case 'disk-maint': {
        const { cmdDiskMaint } = await import('./disk-maint.js');
        process.exitCode = await cmdDiskMaint(rest);
        break;
      }

      case 'nodes': {
        const { cmdNodes } = await import('./nodes.js');
        process.exitCode = await cmdNodes(rest);
        break;
      }

      case 'node': {
        const cmdNode = await loadNodeCmd();
        process.exitCode = await cmdNode(rest);
        break;
      }

      case 'sandbox': {
        const cmdSandbox = await loadSandboxCmd();
        process.exitCode = await cmdSandbox(rest);
        break;
      }

      case 'audit': {
        const cmdAudit = await loadAuditCmd();
        process.exitCode = await cmdAudit(rest);
        break;
      }

      case 'enroll': {
        const cmdEnroll = await loadEnrollCmd();
        process.exitCode = await cmdEnroll(rest);
        break;
      }

      case 'ideas': {
        const { cmdIdeas } = await import('./ideas.js');
        process.exitCode = await cmdIdeas(rest);
        break;
      }

      case 'backlog': {
        const cmdBacklog = await loadBacklogCmd();
        process.exitCode = await cmdBacklog(rest);
        break;
      }

      case 'inbox': {
        const cmdInbox = await loadInboxCmd();
        process.exitCode = await cmdInbox(rest);
        break;
      }

      case 'daemon': {
        const cmdDaemon = await loadDaemonCmd();
        process.exitCode = await cmdDaemon(rest);
        break;
      }

      case 'drive': {
        process.exitCode = await (await loadDriveCmd())(rest);
        break;
      }

      case 'worker': {
        // M112: one-command spare-Mac worker provisioning (keepAwake daemon + identity)
        const cmdWorker = await loadWorkerCmd();
        process.exitCode = await cmdWorker(rest);
        break;
      }

      case 'pr': {
        const { cmdPr } = await import('./pr.js');
        process.exitCode = await cmdPr(rest);
        break;
      }

      case 'prs': {
        const { cmdPrs } = await import('./prs.js');
        process.exitCode = await cmdPrs(rest);
        break;
      }

      case 'repos': {
        if (wantsHelp(rest)) {
          printCoreUsage('repos', 'Ecosystem repository management and allocation.', [
            ['phm repos list [--json]', 'Show enrollment, grant, health and allocation'],
            ['phm repos add <repo> [--json]', 'Plan enrollment and standing grant review'],
            ['phm repos remove <repo> [--json]', 'Plan removal from standing authority'],
            ['phm repos stage <repo> <propose|merge> [--json]', 'Plan standing grant stage review'],
            ['phm repos priority <repo> <boost|normal|pause> [--json]', 'Set a scheduling nudge'],
            ['phm repos rank [--json]', 'Rank enrolled repositories'],
            ['phm repos proposals [--json]', 'Read ranking proposals'],
          ]);
          process.exitCode = 0;
          break;
        }
        const { cmdReposRank } = await import('./repos-rank.js');
        process.exitCode = await cmdReposRank(rest);
        break;
      }

      case 'decide': {
        // One typed decision: a question, a fixed option list, "unknown" instead of a guess (src/cli/decide.ts).
        const { cmdDecide } = await import('./decide.js');
        process.exitCode = await cmdDecide(rest);
        break;
      }

      case 'spend': {
        // Same printer as `phm usage spend` and `phm fleet spend` (src/core/usage/spend.ts).
        const { cmdFleetSpend } = await import('./fleet-spend.js');
        process.exitCode = await cmdFleetSpend(rest);
        break;
      }

      case 'work': {
        const { cmdWork } = await import('./work.js');
        process.exitCode = await cmdWork(rest);
        break;
      }

      case 'worklog': {
        const { cmdWorklog } = await import('./worklog.js');
        process.exitCode = await cmdWorklog(rest);
        break;
      }

      case 'log': {
        // One row per job over the same reader as `worklog` (src/core/fleet/job-log.ts).
        const { cmdLog } = await import('./log.js');
        process.exitCode = await cmdLog(rest);
        break;
      }

      case 'fleet': {
        if (rest[0] === 'usage' && wantsHelp(rest)) {
          printCoreUsage('fleet usage', 'Read fleet usage.', [
            ['phm fleet usage [--json]', 'Read fleet usage'],
          ]);
          process.exitCode = 0;
          break;
        }
        // M49: fleet control plane + observability — read-only `status`,
        // plus `pause`/`resume` (kill-switch only).
        const cmdFleet = await loadFleetCmd();
        process.exitCode = await cmdFleet(rest);
        break;
      }

      case 'receipt': {
        // `phm receipt ...` is the same as `phm fleet receipt ...`.
        const { cmdFleetReceipt } = await import('./receipt.js');
        process.exitCode = await cmdFleetReceipt(rest);
        break;
      }

      case 'bus': {
        // `phm bus send|inbox|ack` is the durable mailbox; `phm bus thread|task`
        // and `phm fleet bus ...` are the shared task board.
        const mailboxVerb = rest[0] === 'send' || rest[0] === 'inbox' || rest[0] === 'ack' ||
          (rest[0] === '--json' && (rest[1] === 'send' || rest[1] === 'inbox' || rest[1] === 'ack'));
        if (rest[0] === 'post' || rest[0] === 'tail' ||
          (rest[0] === 'ack' && rest.some(a => a === '--by' || a.startsWith('--by=')))) {
          // Append-only agent log; `ack <id> --by` is its ack, `ack <id> --to` stays the mailbox's.
          const { cmdBusLog } = await import('./bus-log.js');
          process.exitCode = await cmdBusLog(rest);
        } else if (rest[0] === 'recent') {
          const { cmdBusRecent } = await import('./bus-recent.js');
          process.exitCode = await cmdBusRecent(rest.slice(1));
        } else if (mailboxVerb) {
          const { cmdBus } = await import('./bus.js');
          process.exitCode = await cmdBus(rest);
        } else {
          const cmdFleet = await loadFleetCmd();
          process.exitCode = await cmdFleet(['bus', ...rest]);
        }
        break;
      }

      case 'recovery': {
        const cmdRecovery = await loadRecoveryCmd();
        process.exitCode = await cmdRecovery(rest);
        break;
      }

      case 'manager': {
        // M120: fleet CEO / oversight agent — frontier-model judge + scorecard.
        // Shadow mode by default: records judgements, never merges.
        const cmdManager = await loadManagerCmd();
        process.exitCode = await cmdManager(rest);
        break;
      }

      case 'vision': {
        // M121: vision / strategist — north-star spec + Elon agent.
        // Mason's touchpoint: show/review/approve/set on the EndStateSpec.
        const cmdVision = await loadVisionCmd();
        process.exitCode = await cmdVision(rest);
        break;
      }

      case 'goal': {
        // M55: the conductor — objective → milestones → sandboxed, proposal-only run.
        const cmdGoal = await loadGoalCmd();
        process.exitCode = await cmdGoal(rest);
        break;
      }

      case 'loop': {
        // M55: the conductor — run the proposal-first fleet over the portfolio.
        const cmdLoop = await loadLoopCmd();
        process.exitCode = await cmdLoop(rest);
        break;
      }

      case 'conductor-permit': {
        const cmdConductorPermit = await loadConductorPermitCmd();
        process.exitCode = await cmdConductorPermit(rest);
        break;
      }

      case 'roadmap': {
        // M86: the Goal Loop — fresh-process-per-milestone roadmap runner,
        // resumable from state.json, local-first (--allow-cloud opt-in).
        const cmdRoadmap = await loadRoadmapCmd();
        process.exitCode = await cmdRoadmap(rest);
        break;
      }

      case 'stack': {
        // M73: surface the ecosystem `stack` tool — read-only status/list/recommend,
        // confirm-gated add/apply (real provisioning).
        const cmdStack = await loadStackCmd();
        process.exitCode = await cmdStack(rest);
        break;
      }

      case 'ecosystem': {
        const cmdEcosystem = await loadEcosystemCmd();
        process.exitCode = await cmdEcosystem(rest);
        break;
      }

      case 'ask': {
        const cmdAsk = await loadAskCmd();
        process.exitCode = await cmdAsk(rest);
        break;
      }

      case 'knowledge': {
        const cmdKnowledge = await loadKnowledgeCmd();
        process.exitCode = await cmdKnowledge(rest);
        break;
      }

      case 'wiki': {
        const cmdWiki = await loadWikiCmd();
        process.exitCode = await cmdWiki(rest);
        break;
      }

      case 'reflect': {
        const cmdReflect = await loadReflectCmd();
        process.exitCode = await cmdReflect(rest);
        break;
      }

      case 'health': {
        const cmdHealth = await loadHealthCmd();
        process.exitCode = await cmdHealth(rest);
        break;
      }

      case 'autonomy': {
        const { cmdAutonomy } = await import('./autonomy.js');
        process.exitCode = await cmdAutonomy(rest);
        break;
      }

      case 'goals': {
        // Bare `goals` (or only --json/--text) is the fleet scorecard; every subcommand is M28.
        if (rest.every(arg => arg === '--json' || arg === '--text')) {
          const { cmdGoals } = await import('./goals-view.js');
          process.exitCode = await cmdGoals(rest);
          break;
        }
        const cmdGoals = await loadGoalsCmd();
        process.exitCode = await cmdGoals(rest);
        break;
      }

      case 'sweep': {
        const { cmdSweep } = await import('./sweep.js');
        process.exitCode = await cmdSweep(rest);
        break;
      }

      case 'digest': {
        const cmdDigest = await loadDigestCmd();
        process.exitCode = await cmdDigest(rest);
        break;
      }

      case 'seams': {
        const cmdSeams = await loadSeamsCmd();
        process.exitCode = await cmdSeams(rest);
        break;
      }

      case 'test': {
        const { cmdTest } = await import('./test-changed.js');
        process.exitCode = cmdTest(rest);
        break;
      }

      case 'verify': {
        if (wantsHelp(rest)) {
          printCoreUsage('verify', 'Verify a change.', [
            ['phm verify', 'Run the verification flow'],
          ]);
          process.exitCode = 0;
          break;
        }
        const { cmdVerify } = await import('./verify.js');
        process.exitCode = await cmdVerify(rest);
        break;
      }

      case 'engineering-receipt': {
        const { cmdReceipt } = await import('./engineering-receipt.js');
        process.exitCode = await cmdReceipt(rest);
        break;
      }

      case 'verify-safety': {
        const cmdVerifySafety = await loadVerifySafetyCmd();
        process.exitCode = await cmdVerifySafety(rest);
        break;
      }

      case 'verify-pr': {
        const cmdMaintainerVerify = await loadMaintainerVerifyCmd();
        process.exitCode = await cmdMaintainerVerify(rest);
        break;
      }

      case 'release-articles': {
        const cmdReleaseArticles = await loadReleaseArticlesCmd();
        process.exitCode = await cmdReleaseArticles(rest);
        break;
      }

      case 'release': {
        const cmdRelease = await loadReleaseCmd();
        process.exitCode = await cmdRelease(rest);
        break;
      }

      case 'local': {
        process.exitCode = await (await import('./local-capacity.js')).cmdLocal(rest);
        break;
      }

      case 'releases': {
        process.exitCode = (await import('./release.js')).cmdReleases(rest);
        break;
      }

      case 'preflight': {
        const cmdPreflight = await loadPreflightCmd();
        process.exitCode = await cmdPreflight(rest);
        break;
      }

      case 'onboard': {
        const cmdOnboard = await loadOnboardCmd();
        process.exitCode = await cmdOnboard(rest);
        break;
      }

      case 'demo': {
        const cmdDemo = await loadDemoCmd();
        process.exitCode = await cmdDemo(rest);
        break;
      }

      case 'orient': {
        const cmdOrient = await loadOrientCmd();
        process.exitCode = await cmdOrient(rest);
        break;
      }

      case 'drafts': {
        // Outbound drafts awaiting approval (src/core/cos/drafts.ts); approve records, never sends.
        process.exitCode = await (await import('./drafts.js')).cmdDrafts(rest);
        break;
      }

      case 'radar': {
        process.exitCode = await (await import('./radar.js')).cmdRadar(rest);
        break;
      }

      case 'observe': {
        process.exitCode = await (await import('./observe.js')).cmdObserve(rest);
        break;
      }

      case 'growth': {
        process.exitCode = await (await import('./growth.js')).cmdGrowth(rest);
        break;
      }

      case 'world': {
        if (wantsHelp(rest)) {
          printCoreUsage('world', 'Cached world model.', [
            ['phm world [--json]', 'Read the cached world model'],
            ['phm world get <path> [--json]', 'Read one world-model node'],
          ]);
          process.exitCode = 0;
          break;
        }
        process.exitCode = await (await import('./world.js')).cmdWorld(rest);
        break;
      }

      case 'settings': {
        if (wantsHelp(rest)) {
          printCoreUsage('settings', 'Desktop and phone app appearance: theme, accent, density, font size.', [
            ['phm settings appearance [--json]', 'Read the appearance settings'],
            ['phm settings appearance [--theme <t>] [--accent <hex>] [--density <d>] [--font-size <n>] [--json]', 'Change any of them in one write; a running app applies it live'],
            ['phm settings appearance --reset [--json]', 'Back to the defaults'],
            ['phm settings appearance set --brand <p|ghost> [--json]', 'Choose a built-in sidebar mark'],
            ['phm settings appearance set --brand-file <path> [--json]', 'Upload an SVG, PNG or WebP sidebar mark'],
          ]);
          process.exitCode = 0;
          break;
        }
        process.exitCode = await (await import('./settings-appearance.js')).cmdSettings(rest);
        break;
      }

      case 'docs': {
        const cmdDocs = await loadDocsCmd();
        process.exitCode = await cmdDocs(rest);
        break;
      }

      case 'commands': {
        const { cmdCommands } = await import('./commands.js');
        process.exitCode = await cmdCommands(rest);
        break;
      }

      case 'completions': {
        const cmdCompletions = await loadCompletionsCmd();
        process.exitCode = await cmdCompletions(rest);
        break;
      }

      case 'plugins': {
        const cmdPlugins = await loadPluginsCmd();
        process.exitCode = await cmdPlugins(rest);
        break;
      }

      case 'x': {
        const cmdX = await loadXCmd();
        process.exitCode = await cmdX(rest);
        break;
      }

      case 'comms': {
        if ((rest[0] === 'thread' || rest[0] === 'send-owner') && wantsHelp(rest)) {
          printCoreUsage('comms', 'Owner thread.', [
            ['phm comms thread [--json]', 'Read the owner thread'],
            ['phm comms send-owner --text <reply> [--json]', 'Reply to the owner'],
          ]);
          process.exitCode = 0;
          break;
        }
        const cmdComms = await loadCommsCmd();
        process.exitCode = await cmdComms(rest);
        break;
      }

      case 'mason': {
        process.exitCode = await (await import('./mason-thread.js')).cmdMason(rest);
        break;
      }

      case 'comms-agent': {
        process.exitCode = await (await import('./comms-agent.js')).cmdCommsAgent(rest);
        break;
      }

      case 'imessage': {
        const { cmdIMessage } = await import('./imessage.js');
        process.exitCode = await cmdIMessage(rest);
        break;
      }

      case 'memory': {
        const { cmdMemory } = await import('./memory.js');
        process.exitCode = await cmdMemory(rest);
        break;
      }

      case 'bundle': {
        const { cmdBundle } = await import('./bundle.js');
        process.exitCode = await cmdBundle(rest);
        break;
      }

      case 'connectors': {
        const { cmdConnectors } = await import('./connectors.js');
        process.exitCode = await cmdConnectors(rest);
        break;
      }

      case 'agentnet': {
        const { cmdAgentnet } = await import('./agentnet.js');
        process.exitCode = await cmdAgentnet(rest);
        break;
      }

      case 'channels': {
        const cmdChannels = await loadChannelsCmd();
        process.exitCode = await cmdChannels(rest);
        break;
      }

      case 'forum': {
        const { cmdForum } = await import('./forum.js');
        process.exitCode = await cmdForum(rest);
        break;
      }

      case 'director': {
        // M257 → 3.14: retired (the Leader handles this); prints a notice and the read-only god-view.
        const cmdDirector = await loadDirectorCmd();
        process.exitCode = await cmdDirector(rest);
        break;
      }

      case 'best-of-n': {
        const cmdBestOfN = await loadBestOfNCmd();
        process.exitCode = await cmdBestOfN(rest);
        break;
      }

      case 'invent': {
        // M181: generative engine — invent bold, net-new features for a repo.
        const cmdInvent = await loadInventCmd();
        process.exitCode = await cmdInvent(rest);
        break;
      }

      case 'universe': {
        const cmdUniverse = await loadUniverseCmd();
        process.exitCode = await cmdUniverse(rest);
        break;
      }

      case 'runtime': {
        const cmdRuntime = await loadRuntimeCmd();
        process.exitCode = await cmdRuntime(rest);
        break;
      }

      case 'local-runtime': {
        // Supervised llama-server: start/stop/status/restart, plus the opt-in
        // launch agent that makes it survive logout and crashes.
        const cmdLocalRuntime = await loadLocalRuntimeCmd();
        process.exitCode = await cmdLocalRuntime(rest);
        break;
      }

      case 'website': {
        process.exitCode = await (await loadWebsiteCmd())(rest);
        break;
      }

      case 'authority': {
        // V3.10: standing authority — Touch ID grants, the autonomy switch,
        // Stop, revoke, the ledger, rulesets and the guided Phase-0 setup.
        const offMac = authoritySetupPlatformRefusal(rest);
        if (offMac) {
          for (const line of offMac) console.error(`  ${line}`);
          process.exitCode = 1;
          break;
        }
        const cmdAuthority = await loadAuthorityCmd();
        process.exitCode = await cmdAuthority(rest);
        break;
      }

      case 'library': {
        const { cmdLibrary } = await import('./library.js');
        process.exitCode = await cmdLibrary(rest);
        break;
      }

      case 'feed': {
        const { cmdFeed } = await import('./feed.js');
        process.exitCode = await cmdFeed(rest);
        break;
      }

      case 'amplify': {
        const { cmdAmplify } = await import('./amplify.js');
        process.exitCode = await cmdAmplify(rest);
        break;
      }

      case 'leader': {
        // V3.10: the Leader (Visionary) — show / run / tick / veto (src/cli/leader.ts).
        const cmdLeader = await loadLeaderCmd();
        process.exitCode = await cmdLeader(rest);
        break;
      }

      case 'owner': {
        if (rest[0] === 'reply') {
          const { cmdOwnerReply } = await import('./owner-reply.js');
          process.exitCode = await cmdOwnerReply(rest.slice(1));
          break;
        }
        // Pair Mason's iMessage handle with one YES reply (src/cli/owner-pair.ts).
        const { cmdOwnerPair } = await import('./owner-pair.js');
        process.exitCode = await cmdOwnerPair(rest);
        break;
      }

      case 'owner-live': {
        // Why each phone channel is on or off, and the one step that changes it (src/cli/fleet-owner-live.ts).
        const { cmdOwnerLiveStatus, cmdOwnerLiveSwitch } = await import('./fleet-owner-live.js');
        const ownerLiveUsage = 'usage: phm owner-live status|enable imessage|disable imessage [--json]';
        process.exitCode = rest[0] === 'status' ? await cmdOwnerLiveStatus(rest.slice(1))
          : rest[0] === 'enable' || rest[0] === 'disable' ? await cmdOwnerLiveSwitch(rest)
          : (console.error(ownerLiveUsage), 2);
        break;
      }

      case 'mirror': {
        // V3.10: the fleet's own mirror clones under ~/.ashlr/fleet/mirrors —
        // list / add / sync / path / remove / reconcile (src/cli/mirror.ts).
        const cmdMirror = await loadMirrorCmd();
        process.exitCode = await cmdMirror(rest);
        break;
      }

      case 'cloud': {
        // 3.11: Claude Code cloud sessions — launch / list / refresh / improve /
        // budget / backlog (src/cli/cloud.ts). Launches spend Claude credits.
        const cmdCloud = await loadCloudCmd();
        process.exitCode = await cmdCloud(rest);
        break;
      }

      case 'playbook': {
        // 3.15: versioned playbooks — list / show / new / edit / run
        // (src/cli/playbook.ts). `run` launches through the cloud / Devin
        // services and every gate they hold; nothing merges from here.
        const cmdPlaybook = await loadPlaybookCmd();
        process.exitCode = await cmdPlaybook(rest);
        break;
      }

      case 'codemode': {
        // Code mode (docs/CODE-MODE.md): recurring jobs compiled into
        // versioned scripts of read-only probes; replay never calls a model.
        const cmdCodemode = await loadCodemodeCmd();
        process.exitCode = await cmdCodemode(rest);
        break;
      }

      case 'jev': {
        // 3.15: the Jev (TypeSafe) decision layer — status reads the local
        // ledger; test makes one live decision (src/cli/jev.ts).
        const cmdJev = await loadJevCmd();
        process.exitCode = await cmdJev(rest);
        break;
      }

      case 'devin': {
        // 3.15: Devin (Cognition) sessions — connect / status / launch / list /
        // refresh / message / budget (src/cli/devin.ts). Launches spend ACUs;
        // nothing merges from here.
        const cmdDevin = await loadDevinCmd();
        process.exitCode = await cmdDevin(rest);
        break;
      }

      case 'bots': {
        const { runBotsCli } = await import('./bots.js');
        process.exitCode = await runBotsCli(rest);
        break;
      }

      case 'openai-agents': {
        const cmdOpenaiAgents = await loadOpenaiAgentsCmd();
        process.exitCode = await cmdOpenaiAgents(rest);
        break;
      }

      case 'agents': {
        // Roster is a separate dispatcher so the bus-contract command stays untouched.
        if (rest[0] === 'messages') {
          const { runAgentsMessagesCli } = await import('./agents-messages.js');
          process.exitCode = await runAgentsMessagesCli(rest.slice(1));
          break;
        }
        if (rest[0] === 'conversations') {
          const { runAgentsConversationsCli } = await import('./agents-conversations.js');
          process.exitCode = await runAgentsConversationsCli(rest.slice(1));
          break;
        }
        if (rest[0] === 'roster') {
          const cmdRoster = await loadAgentsRosterCmd();
          process.exitCode = await cmdRoster(rest.slice(1));
          break;
        }
        // Agent Bus v2 contract (docs/AGENT-BUS.md "v2"). channels test bus|handoff writes a local probe.
        const cmdAgents = await loadAgentsCmd();
        process.exitCode = await cmdAgents(rest);
        break;
      }

      case 'automations': {
        // 3.15: standing triggers → lane tasks (src/cli/automations.ts). `fire`
        // goes through the lanes' own gates; `fire --dry-run` writes nothing.
        const cmdAutomations = await loadAutomationsCmd();
        process.exitCode = await cmdAutomations(rest);
        break;
      }

      case 'routines': {
        const { runRoutinesCli } = await import('./routines.js');
        process.exitCode = await runRoutinesCli(rest);
        break;
      }

      case 'resource': {
        const { cmdResource } = await import('./resource.js');
        process.exitCode = await cmdResource(rest);
        break;
      }

      case 'resources': {
        // M253: Resource Control Plane god-view — per-backend availability/used%/cap/resets.
        const cmdResources = await loadResourcesCmd();
        process.exitCode = await cmdResources(rest);
        break;
      }

      case 'capacity': {
        const { cmdCapacity } = await import('./capacity.js');
        process.exitCode = await cmdCapacity(rest);
        break;
      }

      case 'estates': {
        const { cmdEstates } = await import('./estates.js');
        process.exitCode = await cmdEstates(rest);
        break;
      }

      case 'signals': {
        const { cmdSignals } = await import('./signals.js');
        process.exitCode = await cmdSignals(rest);
        break;
      }

      case 'friction': {
        const { cmdFriction } = await import('./friction.js');
        process.exitCode = await cmdFriction(rest);
        break;
      }

      case 'wb': {
        const { cmdWb } = await import('./wb.js');
        process.exitCode = await cmdWb(rest);
        break;
      }

      case 'plan': {
        const { cmdPlan } = await import('./plan.js');
        process.exitCode = await cmdPlan(rest);
        break;
      }

      case 'bets': {
        const { cmdBets } = await import('./bets.js');
        process.exitCode = await cmdBets(rest);
        break;
      }

      case 'budget': {
        const { cmdBudget } = await import('./budget.js');
        process.exitCode = await cmdBudget(rest);
        break;
      }

      case 'ci': {
        const { cmdCiBaseline } = await import('./ci-baseline.js');
        process.exitCode = await cmdCiBaseline(rest);
        break;
      }

      case 'ci-metrics': {
        const cmdCiMetrics = await loadCiMetricsCmd();
        process.exitCode = await cmdCiMetrics(rest);
        break;
      }

      case 'failures': {
        const { cmdFailures } = await import('./failures.js');
        process.exitCode = await cmdFailures(rest);
        break;
      }

      case 'main': {
        const { cmdMain } = await import('./main-blame.js');
        process.exitCode = await cmdMain(rest);
        break;
      }

      case 'usage': {
        if (wantsHelp(rest)) {
          printCoreUsage('usage', 'Usage readings.', [
            ['phm usage spend [--json]', 'Same as phm spend: is every pool spent before it resets'],
            ['phm usage limits [--json]', 'Every provider account: used percent, flagged limits and reset times'],
            ['phm usage producers [--since 6h] [--json]', 'Who started jobs: each dispatcher lane and outside loop'],
            ['phm usage validate', 'Validate a usage reading'],
            ['phm usage resource-live [--json] [--watch] [--show]', 'Read every allowance and write state/resource-live.json'],
          ]);
          process.exitCode = 0;
          break;
        }
        // M194: frontier usage table — per-engine calls/tokens/cost + window state.
        const cmdUsage = await loadUsageCmd();
        process.exitCode = await cmdUsage(rest);
        break;
      }

      case 'version':
      case '--version':
      case '-v': {
        if (wantsHelp(rest)) {
          printCoreUsage('version', 'Print the installed ashlr version.', [
            ['phm version', 'aliases: --version, -v'],
          ]);
          break;
        }
        console.log(await resolvePackageVersion());
        break;
      }

      case '--ashlr-handshake': {
        // Companion handshake v1: one JSON object, no network, exit 0.
        const version = await resolvePackageVersion();
        const { buildPhmHandshake } = await import('./handshake.js');
        console.log(JSON.stringify(buildPhmHandshake(version)));
        break;
      }

      case 'help':
      case '--help':
      case '-h':
        process.exitCode = await cmdHelp(rest);
        break;

      default: {
        console.error(red(`Unknown command: ${cmd}`));
        // M31: "did you mean" — best-effort, never blocks the error path.
        try {
          const { unknownCommandRedirect } = await import('./errors.js');
          const redirect = unknownCommandRedirect(cmd);
          if (redirect) {
            console.error(redirect);
          } else {
            const { didYouMean } = await import('./completions.js');
            const suggestion = didYouMean(cmd);
            if (suggestion) console.error(`Did you mean ${cyan(`phm ${suggestion}`)}?`);
          }
        } catch { /* suggestion is best-effort */ }
        console.error(dim('Run `phm help` for usage.'));
        process.exit(2);
      }
    }
  } catch (err) {
    failCommand(err);
  }
}

/**
 * Resolve the installed Phantom package version.
 * ASHLR_VERSION is set by the Bun SEA shim (build-sea.mjs) because
 * createRequire(import.meta.url) cannot resolve package.json from
 * inside Bun's virtual FS (/$bunfs/root/…) at runtime.
 */
async function resolvePackageVersion(): Promise<string> {
  if (process.env.ASHLR_VERSION) return process.env.ASHLR_VERSION;
  try {
    const { createRequire } = await import('node:module');
    const pkg: unknown = createRequire(import.meta.url)('../../package.json');
    if (pkg !== null && typeof pkg === 'object' && 'version' in pkg && typeof pkg.version === 'string') {
      return pkg.version;
    }
  } catch {
    // Fall through when package.json cannot be resolved (e.g. Bun SEA).
  }
  return 'unknown';
}

function failCommand(error: unknown): void {
  reportCliError(cliErrorMessage(error), error);
  process.exitCode = 1;
}

await main().catch(failCommand);
