/**
 * `ashlr verse` CLI command — open the Phantom operator console.
 *
 * Usage:
 *   ashlr verse [--port N] [--no-open] [--json]
 *   ashlr console ...                (the Phantom name: same flags, opens /app/)
 *   ashlr verse --remote-config <private-json-file>  (explicit phone gateway)
 *   ashlr verse remote <invite|pending|approve|deny|revoke|devices>
 *
 * This is `ashlr serve` with dispatch forced ON (Verse sessions are
 * mutations: they spawn vendor CLIs that edit the chosen project), serving
 * the console at /verse/ and opening it in the default browser unless
 * --no-open. Everything else — loopback-only bind, Host allowlist, read
 * token + short-lived read cookie, separate raw mutation token — is exactly
 * serve.ts's behaviour; this module only changes the defaults and the banner.
 *
 * Exit codes:
 *   0  clean shutdown (SIGINT)
 *   1  error (bad args / server failed to start)
 *   2  bad usage
 */

import { parsePositiveInt } from './args.js';
import { cliErrorMessage, reportCliError } from './errors.js';
import { parsePortArg, reportListenError } from './port.js';
import { openBrowser } from './serve.js';
import { makeColors, isTty } from './ui.js';

const { bold, dim, red, green, cyan, yellow, gray } = makeColors(isTty());

const DEFAULT_PORT = 7777;

// ---------------------------------------------------------------------------
// Arg parser
// ---------------------------------------------------------------------------

export interface VerseOptions {
  port: number;
  open: boolean;
  json: boolean;
  /** Run the native account-metadata collectors in this process. */
  accounts: boolean;
  /** Collector cadence in seconds (30-3600). One cycle is ~10 spawns and $0. */
  accountsPollSeconds: number;
  /** Suspend polling after this many minutes with no client interest. */
  accountsIdleMinutes: number;
  remoteConfig: string | null;
  /** Private startup-token handshake for the native app's own sidecar. */
  desktopTokenHandoff: boolean;
}

/** The existing collector cadence, in seconds. */
export const VERSE_DEFAULT_ACCOUNTS_POLL_SECONDS = 30;
export const VERSE_DEFAULT_ACCOUNTS_IDLE_MINUTES = 5;

export function parseVerseArgs(args: string[], command: VerseCommandName = 'verse'): VerseOptions | { error: string; code: number } {
  let port = DEFAULT_PORT;
  let open = true;
  let json = false;
  let accounts = true;
  let accountsPollSeconds = VERSE_DEFAULT_ACCOUNTS_POLL_SECONDS;
  let accountsIdleMinutes = VERSE_DEFAULT_ACCOUNTS_IDLE_MINUTES;
  let remoteConfig: string | null = null;
  let desktopTokenHandoff = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--port' || arg === '-p') {
      const result = parsePortArg(args[++i], command);
      if ('error' in result) return { error: result.error, code: 2 };
      port = result.n;

    } else if (arg === '--no-accounts') {
      accounts = false;

    } else if (arg === '--accounts-poll') {
      const result = parsePositiveInt('accounts-poll', args[++i]);
      if ('error' in result || result.n < 30 || result.n > 3600) {
        return { error: `The --accounts-poll value is missing or invalid. Use 30 to 3600 seconds. Run \`phm ${command} --accounts-poll 30\`.`, code: 2 };
      }
      accountsPollSeconds = result.n;

    } else if (arg === '--accounts-idle') {
      const result = parsePositiveInt('accounts-idle', args[++i]);
      if ('error' in result || result.n > 720) {
        return { error: `The --accounts-idle value is missing or invalid. Use 1 to 720 minutes. Run \`phm ${command} --accounts-idle 5\`.`, code: 2 };
      }
      accountsIdleMinutes = result.n;

    } else if (arg === '--no-open') {
      open = false;

    } else if (arg === '--remote-config') {
      const path = args[++i];
      if (!path || path.startsWith('-')) {
        return { error: `The --remote-config flag needs the path to your private gateway JSON file. If you use the default path, run \`phm ${command} --remote-config "$HOME/.ashlr/verse-remote.json"\`.`, code: 2 };
      }
      remoteConfig = path;

    } else if (arg === '--desktop-token-handoff') {
      desktopTokenHandoff = true;

    } else if (arg === '--open' || arg === '-o') {
      open = true;

    } else if (arg === '--json') {
      json = true;

    } else if (arg === '--help' || arg === '-h') {
      return { error: '', code: 0 }; // signal to print usage

    } else if (arg !== undefined && arg.startsWith('-')) {
      return { error: `Unknown flag ${arg}. See supported options with \`phm ${command} --help\`.`, code: 2 };
    }
  }

  if (desktopTokenHandoff && (!json || !remoteConfig)) {
    return { error: `The desktop token handoff requires both --json and --remote-config. For a local console, omit the handoff flag and run \`phm ${command}\`.`, code: 2 };
  }
  return { port, open, json, accounts, accountsPollSeconds, accountsIdleMinutes, remoteConfig, desktopTokenHandoff };
}

/** Remote service logs omit Hub tokens; only the native app's private stdout
 * handshake may receive them when it owns both the desktop and phone gateway. */
export function verseStartupTokenFields(remote: boolean, desktopTokenHandoff: boolean,
  tokens: { readToken: string; token: string }) {
  return remote && !desktopTokenHandoff ? {} : {
    readToken: tokens.readToken, readTokenHeader: 'X-Ashlr-Token',
    token: tokens.token, tokenHeader: 'X-Ashlr-Token',
  };
}

/** `console` is the Phantom name for `verse`; it opens the `/app/` alias. */
export type VerseCommandName = 'verse' | 'console';

export function verseUrlFor(baseUrl: string, command: VerseCommandName = 'verse'): string {
  return `${baseUrl.replace(/\/+$/, '')}/${command === 'console' ? 'app' : 'verse'}/`;
}

// ---------------------------------------------------------------------------
// V3.10 background services
// ---------------------------------------------------------------------------

type AshlrConfig = import('../core/types.js').AshlrConfig;

/**
 * The server-lifetime services a Verse server runs beside HTTP. Each one
 * otherwise starts on its FIRST request — so the first page load paid for it
 * (a 370–600 ms synchronous cold scan of Claude usage on the first
 * /bootstrap), and anything nobody had opened yet simply did not run:
 *   - account health (A2): the 10-minute status-command sweep the readiness
 *     gate and the desktop's notifications read;
 *   - Claude usage (A3): the async cold scan, primed so no request pays it;
 *   - reasoning maintenance (A7): ingest + retention every 10 minutes;
 *   - budget capacity publisher (A9): the snapshot the fleet's fail-closed
 *     budget gate reads — without it Claude autonomy is blocked whenever
 *     nobody has the budget panel open;
 *   - retro sweep (3.15): task ends → Lessons, hourly, even when nobody opens
 *     Lessons.
 * Every loader is a seam for tests; the defaults are the real modules.
 */
export interface VerseBackgroundDeps {
  loadHealth?: () => Promise<{ startVerseHealth: (cfg: AshlrConfig) => unknown; stopVerseHealth: () => void }>;
  loadClaudeUsage?: () => Promise<{ primeClaudeUsage: () => Promise<void> }>;
  loadReasoning?: () => Promise<{ scheduleReasoningMaintenance: (cfg?: unknown) => void; resetReasoningApiState: () => void }>;
  loadBudget?: () => Promise<{ startBudgetCapacityPublisher: (cfg: AshlrConfig) => () => void }>;
  loadApps?: () => Promise<{ warmVerseApps: (cfg: AshlrConfig) => Promise<void> }>;
  loadWiki?: () => Promise<{ scheduleWikiAutoRefresh: (cfg: AshlrConfig) => (() => void) | null }>;
  loadAutomations?: () => Promise<{ scheduleAutomationsTick: () => (() => void) | null }>;
  loadRetroSweep?: () => Promise<{ scheduleRetroSweep: (cfg: AshlrConfig) => (() => void) | null }>;
  loadTeammateComms?: () => Promise<{ scheduleTeammateMessages: (cfg: AshlrConfig) => (() => void) | null }>;
  loadMesh?: () => Promise<{ scheduleAgentMesh: () => (() => void) | null }>;
  /**
   * Run the services that probe or publish ACCOUNT state (health sweep,
   * budget capacity publisher). False under `--no-accounts`: that flag says
   * "this server does not watch accounts", and a throwaway server publishing
   * an all-unknown capacity snapshot would overwrite the live server's and
   * hold the fleet's budget gate shut until the next real tick. Default true.
   */
  accountServices?: boolean;
  /** One line per service that could not start (never fatal). */
  log?: (message: string) => void;
}

export interface VerseBackgroundServices {
  /** Services that started, in start order (for the banner and tests). */
  readonly started: readonly string[];
  /** Stop every started service, newest first. Idempotent; never throws. */
  stop(): void;
}

export async function startVerseBackgroundServices(
  cfg: AshlrConfig,
  deps: VerseBackgroundDeps = {},
): Promise<VerseBackgroundServices> {
  const log = deps.log ?? (() => {});
  const started: string[] = [];
  const stoppers: Array<{ name: string; stop: () => void }> = [];

  // Each service is independent: one that fails to load or start is reported
  // and skipped, and the console runs without it (every one of them also
  // starts lazily on its own first request, so nothing is lost for good).
  const attempt = async (name: string, run: () => Promise<(() => void) | null>): Promise<void> => {
    try {
      const stop = await run();
      started.push(name);
      if (stop) stoppers.push({ name, stop });
    } catch (err) {
      log(`${name} did not start: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
  };

  const accountServices = deps.accountServices !== false;
  if (accountServices) await attempt('health', async () => {
    const mod = await (deps.loadHealth ?? (() => import('../core/verse/health-api.js')))();
    mod.startVerseHealth(cfg);
    return () => mod.stopVerseHealth();
  });
  await attempt('claude-usage', async () => {
    const mod = await (deps.loadClaudeUsage ?? (() => import('../core/fabric/claude-usage.js')))();
    // NOT awaited: the scan reads every recent Claude transcript (~0.5 s, in
    // small async slices). Awaiting it would hold the banner and the browser
    // open for no reason; primeClaudeUsage never rejects, the catch is a belt.
    void mod.primeClaudeUsage().catch(() => {});
    return null;
  });
  await attempt('reasoning', async () => {
    const mod = await (deps.loadReasoning ?? (() => import('../core/reasoning/reasoning-api.js')))();
    mod.scheduleReasoningMaintenance(cfg);
    // The module's only stop is its reset (clears the timer and caches),
    // which is exactly what shutdown wants.
    return () => mod.resetReasoningApiState();
  });
  if (accountServices) await attempt('budget', async () => {
    const mod = await (deps.loadBudget ?? (() => import('../core/routing/budget-api.js')))();
    return mod.startBudgetCapacityPublisher(cfg);
  });
  await attempt('apps', async () => {
    const mod = await (deps.loadApps ?? (() => import('../core/verse/apps-api.js')))();
    // NOT awaited, like the usage prime: the cold Apps collect (login-shell
    // PATH probe, version reads, loopback probes) took 1.35–1.8 s when the
    // first GET /api/verse/apps paid for it. Warmed here, that request is
    // served from a finished — or joins the in-flight — collect. Status
    // commands and loopback GETs only; warmVerseApps never rejects.
    void mod.warmVerseApps(cfg).catch(() => {});
    return null;
  });
  // 3.15: keep EXISTING repo wikis fresh — one stale repo per interval, its
  // stale pages only, on a small page budget, through the seat routing (local
  // first, never Claude). Never creates a wiki nobody asked for; off with
  // foundry.wiki.autoRefresh=false. A throwaway --no-accounts server does not
  // run it: background model work belongs to the live console.
  if (accountServices) await attempt('wiki', async () => {
    const mod = await (deps.loadWiki ?? (() => import('../core/knowledge/wiki/jobs.js')))();
    return mod.scheduleWikiAutoRefresh(cfg);
  });
  // 3.15 automations: one tick a minute polls due triggers (labelled issues,
  // red default branches, schedules) and hands queued firings to their lanes
  // through the lanes' own entry points — grant, KILL and budgets included.
  // Live console only (not --no-accounts); never in a test process.
  if (accountServices) await attempt('automations', async () => {
    const mod = await (deps.loadAutomations ?? (() => import('../core/automations/scheduler.js')))();
    return mod.scheduleAutomationsTick();
  });
  // 3.15 Lessons: sweep task ends into retros + suggested knowledge without
  // waiting for someone to open Lessons. First tick minutes after start (never
  // during startup), then hourly; skips while a user sweep runs. Live console
  // only; never in a test process. server.ts close() also stops it.
  if (accountServices) await attempt('retro-sweep', async () => {
    const mod = await (deps.loadRetroSweep ?? (() => import('../core/learn/retro/sweep-timer.js')))();
    return mod.scheduleRetroSweep(cfg);
  });
  if (accountServices) await attempt('agent-mesh', async () => {
    const mod = await (deps.loadMesh ?? (() => import('../core/agents/mesh-publisher.js')))();
    return mod.scheduleAgentMesh();
  });
  // Native iMessage permissions follow the desktop's sidecar responsibility.
  // Keep its worker in this existing live process; a launchd copy may lack FDA.
  if (accountServices && cfg.comms?.enabled === true) await attempt('teammate-comms', async () => {
    const mod = await (deps.loadTeammateComms ?? (() => import('../core/comms/imessage-teammate-worker.js')))();
    return mod.scheduleTeammateMessages(cfg);
  });

  let stopped = false;
  return {
    started,
    stop() {
      if (stopped) return;
      stopped = true;
      for (const { name, stop } of [...stoppers].reverse()) {
        try { stop(); } catch (err) {
          log(`${name} did not stop cleanly: ${err instanceof Error ? err.message : 'unknown error'}`);
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// cmdVerse
// ---------------------------------------------------------------------------

/** `phm console`: the Phantom-named alias of `phm verse`; same flags and behaviour. */
export function cmdConsole(args: string[]): Promise<number> {
  return cmdVerse(args, 'console');
}

export async function cmdVerse(args: string[], command: VerseCommandName = 'verse'): Promise<number> {
  if (args[0] === 'remote') {
    const { cmdVerseRemote } = await import('./verse-remote.js');
    return cmdVerseRemote(args.slice(1));
  }
  const parsed = parseVerseArgs(args, command);

  if ('error' in parsed) {
    if (parsed.code === 0) {
      printUsage(command);
      return 0;
    }
    reportCliError(cliErrorMessage(parsed.error));
    return parsed.code;
  }

  const controller = new AbortController();
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  const onSignal = () => { controller.abort(); stop(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try { return await runVerse(parsed, command, controller.signal, stopped); }
  finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

async function runVerse(parsed: VerseOptions, command: VerseCommandName, signal: AbortSignal, stopped: Promise<void>): Promise<number> {
  const { port, open, json, accounts, accountsPollSeconds, accountsIdleMinutes, remoteConfig, desktopTokenHandoff } = parsed;

  const repairInstallation = 'Run `npm ci && npm run build` in a source checkout, or reinstall the CLI with `npm install -g @ashlr/phantom`.';
  let loadConfig: typeof import('../core/config.js')['loadConfig'];
  try {
    ({ loadConfig } = await import('../core/config.js'));
  } catch (err) {
    reportCliError(`Phantom could not start because its configuration module failed to load. ${repairInstallation}`, err);
    return 1;
  }
  const cfg = loadConfig();

  let startServer: typeof import('../core/web/server.js')['startServer'];
  try {
    ({ startServer } = await import('../core/web/server.js'));
  } catch (err) {
    reportCliError(`Phantom could not start because its web server module failed to load. ${repairInstallation}`, err);
    return 1;
  }

  // Verse is a mutation surface by definition: dispatch is always on.
  const allowDispatch = true;

  let handle: import('../core/types.js').WebServerHandle;
  try {
    handle = await startServer(cfg, { port, open, allowDispatch });
    // Local agents reach the self-surface through this 0600 file (docs/DESKTOP-OPERATOR.md).
    try { (await import('../core/verse/self-surface.js')).publishSelfSurfaceEndpoint(handle.url); } catch { /* the console runs without it */ }
  } catch (err) {
    reportListenError(err, port, command);
    return 1;
  }

  let remote: Awaited<ReturnType<typeof import('../core/web/remote-runtime.js')['startRemoteRuntime']>> | null = null;
  if (remoteConfig && !signal.aborted) {
    try {
      const { startRemoteRuntime } = await import('../core/web/remote-runtime.js');
      remote = await startRemoteRuntime(remoteConfig, handle);
    } catch (error) {
      if (error instanceof Error && error.name === 'PhoneGatewayKilledError') {
        console.error(red('error: ') + 'Phone gateway stayed off while KILL is set. The desktop server is still running.');
        remote = null;
      } else {
        // JSON.parse can quote the contents of the private configuration file.
        const reason = error instanceof SyntaxError ? 'The gateway config could not be parsed as JSON.'
          : cliErrorMessage(error instanceof Error ? error.message : error);
        reportCliError(`Phone gateway could not start. ${reason}\nRun \`phm verse remote status --config <file>\` with the path passed to --remote-config.`, error);
        await handle.close();
        return 1;
      }
    }
  }

  const verseUrl = verseUrlFor(handle.url, command);

  // V3.10 crash handlers: a fatal exception is written to ~/.ashlr/verse/verse.log
  // and every running turn is settled + its process group killed BEFORE the
  // process exits, so no vendor CLI is left editing files under launchd. A
  // stray promise rejection is logged and survived. See verse-log.ts.
  //
  // The reasoning store batches live steps (250 ms / 64 steps). The engine
  // flushes it from `interruptAll`/`close`; the explicit flush here also
  // covers a crash before any engine exists and closes the tap's open turns.
  // Resolved NOW, not in the handler: onFatal must stay synchronous.
  let flushReasoning: () => void = () => {};
  try {
    const { flushVerseReasoning } = await import('../core/reasoning/ingest-verse.js');
    flushReasoning = () => { try { flushVerseReasoning(); } catch { /* exiting */ } };
  } catch {
    // No reasoning store: nothing to flush.
  }
  let uninstallCrashHandlers: () => void = () => {};
  try {
    const { installVerseCrashHandlers } = await import('../core/verse/verse-log.js');
    const { peekVerseEngine } = await import('../core/verse/verse-api.js');
    uninstallCrashHandlers = installVerseCrashHandlers({
      onFatal: (reason) => {
        // Turns first: settling them emits their final events into the tap.
        try { peekVerseEngine()?.interruptAll?.(reason); } finally { flushReasoning(); }
      },
    });
  } catch {
    // Without the handlers the server still runs; it only loses the crash log.
  }

  // ── Native account metadata collectors ───────────────────────────────────
  //
  // `ResourceConnectionMonitor` keeps its results IN MEMORY ONLY and is
  // otherwise served solely by the separate resource-console process, so the
  // only way Claude windows and Grok auth state reach Verse is for THIS server
  // to run the collectors. The lease is exclusive per root: if
  // `ashlr resources pool console` already holds it, the collector degrades to
  // read-only shared evidence and says which collector owns the data.
  //
  // Cost per cycle: ~9-10 short-lived metadata-only process spawns, ZERO tokens
  // and ZERO paid quota. Polling suspends after `--accounts-idle` with no
  // client interest so a backgrounded app never spawns processes forever.
  let collectorClose: (() => Promise<void>) | null = null;
  let collectorBanner: string | null = null;
  if (accounts && !signal.aborted) {
    try {
      const { startVerseAccountCollector, setVerseAccountCollector } = await import('../core/verse/accounts.js');
      const { resolveAccountsRoot } = await import('../core/verse/seats.js');
      const collector = await startVerseAccountCollector({
        signal,
        accountsRoot: resolveAccountsRoot(cfg),
        pollIntervalMs: accountsPollSeconds * 1_000,
        idleSuspendMs: accountsIdleMinutes * 60_000,
        log: (message) => { if (!json) console.error(dim(`  ${message}`)); },
      });
      setVerseAccountCollector(collector);
      collectorClose = async () => {
        setVerseAccountCollector(null);
        // close() releases the lease and tolerates an `uncertain` sample:
        // the monitor throws in that case, and exiting cleanly still matters.
        await collector.close();
      };
      const status = collector.status();
      collectorBanner = status.note;
    } catch (err) {
      // A collector failure must never take the console down with it — every
      // account simply reads as unknown until it is fixed.
      collectorBanner = 'Account telemetry unavailable: ' + (err instanceof Error ? err.message : 'unknown error');
    }
  }

  // ── V3.10 background services (health, usage prime, reasoning, budget) ──
  //
  // After the collector, so the first health sweep and the first capacity
  // snapshot read live account telemetry rather than "unknown".
  const background = signal.aborted ? null : await startVerseBackgroundServices(cfg, {
    accountServices: accounts,
    log: (message) => { if (!json) console.error(dim(`  ${message}`)); },
  });

  // ── Output (same token wording as serve.ts) ──────────────────────────────

  let consoleAssets: { ready: boolean; fix: string | null } = { ready: true, fix: null };
  try {
    const { inspectConsoleAssets } = await import('../core/web/console-assets.js');
    const status = inspectConsoleAssets();
    consoleAssets = { ready: status.ready, fix: status.fix };
  } catch {
    // Best-effort check; server handles missing assets directly on request.
  }

  if (json) {
    const out: Record<string, unknown> = {
      url: handle.url,
      verseUrl,
      consoleUrl: `${handle.url}/next/`,
      port: handle.port,
      allowDispatch,
      ...verseStartupTokenFields(remote !== null, desktopTokenHandoff, handle),
      accountTelemetry: accounts,
      accountTelemetryNote: collectorBanner,
      consoleAssetsReady: consoleAssets.ready,
      ...(consoleAssets.fix ? { consoleAssetsFix: consoleAssets.fix } : {}),
      remoteGateway: remote ? { url: remote.gateway.url, publicOrigin: remote.publicOrigin,
        operatorSocket: remote.admin.path } : null,
    };
    console.log(JSON.stringify(out));
    if (!consoleAssets.ready && consoleAssets.fix) {
      console.error(`Warning: Web console UI is not built yet. ${consoleAssets.fix}`);
    }
  } else {
    console.log('');
    console.log(bold('  Phantom') + '  ' + cyan(verseUrl));
    console.log('');
    console.log(`  ${green('✓')} Listening on ${cyan(handle.url)}`);
    console.log(`  ${dim('Bound to 127.0.0.1 only — not externally reachable.')}`);
    if (!consoleAssets.ready && consoleAssets.fix) {
      console.log('');
      console.log(`  ${yellow('⚠')}  ${bold('Web console UI is not built yet')} ${gray(`(${verseUrl} will return 503 until built)`)}`);
      console.log(`  ${dim(consoleAssets.fix)}`);
    }
    console.log('');

    if (remote) {
      console.log(`  ${dim('Local Phantom credentials are withheld from remote service output.')}`);
    } else {
      console.log(`  ${dim('Read token')}  ${bold(handle.readToken)}`);
      console.log(`  ${dim('Read header:')} X-Ashlr-Token: ${handle.readToken}`);
      console.log(`  ${dim('The browser exchanges it for a short-lived, read-only HttpOnly cookie.')}`);
      console.log('');
      console.log(`  ${yellow('⚠')}  ${bold('Dispatch enabled')} ${gray('(always on for Phantom — sessions edit the chosen project)')}`);
      console.log(`  ${dim('Mutation token')}  ${bold(handle.token)}`);
      console.log(`  ${dim('Mutations require this separate token; the read token and cookie cannot mutate.')}`);
      console.log(`  ${dim('Never share either token or expose the server to other hosts.')}`);
    }
    console.log('');

    if (remote) {
      console.log(`  ${green('✓')} Phone gateway on ${cyan(remote.gateway.url)} (loopback only)`);
      console.log(`  ${dim('Public Access origin:')} ${remote.publicOrigin}`);
      console.log(`  ${dim('Mac operator commands:')} phm verse remote pending | invite | approve | revoke`);
      console.log(`  ${dim('Tunnel and DNS require separate provisioning; this listener is not public by itself.')}`);
      console.log('');
    }

    if (collectorBanner) {
      console.log(`  ${dim('Account telemetry')}  ${gray(collectorBanner)}`);
      console.log(`  ${dim(`Metadata-only probes every ${accountsPollSeconds}s — zero tokens, zero paid quota.`)}`);
      console.log('');
    }

    console.log(`  ${dim('Press Ctrl-C to stop.')}`);
    console.log('');
  }

  // ── Open browser ──────────────────────────────────────────────────────────

  if (open && !signal.aborted) {
    try {
      await Promise.race([openBrowser(verseUrl), stopped]);
      if (!json && !signal.aborted) console.error(dim(`  Opening ${verseUrl} in your browser…`));
    } catch {
      if (!json) console.error(dim(`  Could not open browser automatically. Navigate to ${verseUrl}`));
    }
  }

  // ── Keep alive until SIGINT ───────────────────────────────────────────────

  await stopped;
  if (!json) {
    process.stderr.write('\n');
    console.error(dim('  Stopping server…'));
  }
  background?.stop();
  // Native children settle before the collector releases its durable lease.
  try { await collectorClose?.(); } catch { /* Uncertain teardown stays fenced. */ }
  try { await remote?.close(); } catch { /* Still close the local listener. */ }
  try { await handle.close(); } catch { /* Best-effort server shutdown. */ }
  flushReasoning();

  uninstallCrashHandlers();
  if (!json) console.error(dim('  Server stopped.'));
  return 0;
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function printUsage(command: VerseCommandName = 'verse'): void {
  console.log('');
  console.log(bold(`  phm ${command}`) + dim(' [--port N] [--no-open] [--json]'));
  console.log(dim(command === 'console' ? '  Alias: `phm verse` (the original name; same flags).' : '  Alias: `phm console` (the Phantom name; opens /app/).'));
  console.log(dim('  Phantom CLI (ashlr remains compatible)'));
  console.log('');
  console.log('  Open the Phantom console with your connected coding resources.');
  console.log('  multi-turn agent sessions served by the local dashboard server at /app/ (/verse/ is the same page).');
  console.log('');
  console.log('  ' + bold('Options:'));
  console.log(`    ${cyan('--port N')}     TCP port to bind on 127.0.0.1 (default ${DEFAULT_PORT})`);
  console.log(`    ${cyan('--no-open')}    Do not open the browser automatically`);
  console.log(`    ${cyan('--json')}       Print startup info (url, verseUrl, tokens) as JSON`);
  console.log(`    ${cyan('--remote-config FILE')}  Start separate loopback phone gateway with private Access config`);
  console.log(`    ${cyan('remote <command>')}  Mac-only invite, inspect, approve, deny, or revoke phone devices`);
  console.log(`    ${cyan('--no-accounts')}      Do not run the native account-metadata collectors`);
  console.log(`    ${cyan('--accounts-poll S')}  Collector cadence in seconds (30-3600, default ${VERSE_DEFAULT_ACCOUNTS_POLL_SECONDS})`);
  console.log(`    ${cyan('--accounts-idle M')}  Pause polling after M idle minutes (1-720, default ${VERSE_DEFAULT_ACCOUNTS_IDLE_MINUTES})`);
  console.log('');
  console.log('  ' + bold('Notes:'));
  console.log(`    ${dim('• Equivalent to `phm serve --allow-dispatch --open` pointed at /app/ (alias of /verse/)')}`);
  console.log(`    ${dim('• Binds 127.0.0.1 ONLY; read + mutation tokens are printed at startup')}`);
  console.log(`    ${dim('• Seats come from ~/.ashlr/account-connections/connections.json + Ollama')}`);
  console.log(`    ${dim('• Account probes are metadata-only: zero tokens and zero paid quota')}`);
  console.log(`    ${dim('• The metadata lease is exclusive per root; `phm resources pool console` wins')}`);
  console.log('');
}
