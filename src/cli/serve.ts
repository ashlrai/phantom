/**
 * `ashlr serve` CLI command — M14 local web dashboard.
 *
 * Usage:
 *   ashlr serve [--port N] [--open] [--allow-dispatch] [--json]
 *
 * Starts a localhost-only HTTP server (127.0.0.1 ONLY, never 0.0.0.0) that
 * serves:
 *   (a) a token-authenticated JSON read API at /api/*
 *   (b) a static single-page dashboard (assets bundled in the repo)
 *   (c) GET /api/events — Server-Sent Events live feed
 *
 * Security notes:
 *   - Bound exclusively to 127.0.0.1 (never externally reachable).
 *   - Host-header allowlist enforced in the server layer (anti DNS-rebinding).
 *   - Dashboard reads require a per-process token printed at startup.
 *   - POST /api/run exists only when --allow-dispatch is set and requires an
 *     independent raw mutation token; read tokens/cookies cannot mutate.
 *   - Ephemeral: Ctrl-C (SIGINT) triggers clean close() of listeners + SSE.
 *
 * Exit codes:
 *   0  clean shutdown (SIGINT)
 *   1  error (bad args / server failed to start)
 *   2  bad usage
 */

import { cliErrorMessage, reportCliError } from './errors.js';
import { parsePortArg, reportListenError } from './port.js';
import { makeColors, isTty } from './ui.js';

const { bold, dim, red, green, cyan, yellow, gray } = makeColors(isTty());

const DEFAULT_PORT = 7777;

// ---------------------------------------------------------------------------
// Lazy import — server is built by the server agent (M14)
// ---------------------------------------------------------------------------

async function importStartServer() {
  const mod = await import('../core/web/server.js') as {
    startServer: (
      cfg: import('../core/types.js').AshlrConfig,
      opts: import('../core/types.js').WebServerOptions,
    ) => Promise<import('../core/types.js').WebServerHandle>;
  };
  return mod.startServer;
}

async function importLoadConfig() {
  const mod = await import('../core/config.js') as {
    loadConfig: () => import('../core/types.js').AshlrConfig;
  };
  return mod.loadConfig;
}

// ---------------------------------------------------------------------------
// Arg parser
// ---------------------------------------------------------------------------

interface ServeOptions {
  port: number;
  open: boolean;
  allowDispatch: boolean;
  json: boolean;
}

function parseArgs(args: string[]): ServeOptions | { error: string; code: number } {
  let port = DEFAULT_PORT;
  let open = false;
  let allowDispatch = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--port' || arg === '-p') {
      const result = parsePortArg(args[++i], 'serve');
      if ('error' in result) return { error: result.error, code: 2 };
      port = result.n;

    } else if (arg === '--open' || arg === '-o') {
      open = true;

    } else if (arg === '--allow-dispatch') {
      allowDispatch = true;

    } else if (arg === '--json') {
      json = true;

    } else if (arg === '--help' || arg === '-h') {
      return { error: '', code: 0 }; // signal to print usage

    } else if (arg.startsWith('-')) {
      return { error: `Unknown flag: ${arg}`, code: 2 };
    }
  }

  return { port, open, allowDispatch, json };
}

// ---------------------------------------------------------------------------
// Browser opener (macOS: open, Linux: xdg-open, Windows: start)
// Exported so `ashlr verse` (src/cli/verse.ts) opens /verse/ the same way.
// ---------------------------------------------------------------------------

export async function openBrowser(url: string): Promise<void> {
  const { spawn } = await import('child_process');
  const platform = process.platform;
  const cmd = platform === 'darwin' ? 'open'
    : platform === 'win32' ? 'start'
    : 'xdg-open';
  // detach so the CLI process doesn't wait for the browser
  const child = spawn(cmd, [url], {
    detached: true,
    stdio: 'ignore',
    shell: platform === 'win32', // 'start' requires shell on Windows
  });
  // A missing opener (headless Linux, containers, SSH) fails asynchronously
  // with ENOENT. Without a listener that 'error' event kills the server, so
  // settle here and let callers print the manual-navigation fallback.
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

/** A lazily imported module failed to load: the install is partial or stale. */
const SERVE_MODULE_MISSING =
  '`phm serve` could not load part of Phantom, so this install looks incomplete or out of date. '
  + 'Run `phm update` (from a source checkout: `npm ci && npm run build`), then retry. '
  + 'Run `phm --debug serve` to see the cause.';

/** The config file exists but cannot be read or parsed. */
function serveConfigUnreadable(cause: string): string {
  return `\`phm serve\` could not read your config: ${cause.replace(/\.\s*$/, '')}. The server was not started. `
    + 'Fix or move aside ~/.ashlr/config.json (under $ASHLR_HOME when set), '
    + 'then check it loads with `phm config list`.';
}

// ---------------------------------------------------------------------------
// cmdServe
// ---------------------------------------------------------------------------

export async function cmdServe(args: string[]): Promise<number> {
  const parsed = parseArgs(args);

  // Usage/help shortcut or parse error
  if ('error' in parsed) {
    if (parsed.code === 0) {
      printUsage();
      return 0;
    }
    console.error(red('error: ') + parsed.error);
    console.error(dim('Run `phm serve --help` for usage.'));
    return parsed.code;
  }

  const { port, open, allowDispatch, json } = parsed;

  // Load the config and server modules. A failed import means a partial or
  // stale install; the raw cause (often a long module path) shows only under
  // `phm --debug serve`.
  let loadConfig: Awaited<ReturnType<typeof importLoadConfig>>;
  let startServer: Awaited<ReturnType<typeof importStartServer>>;
  try {
    [loadConfig, startServer] = await Promise.all([importLoadConfig(), importStartServer()]);
  } catch (err) {
    reportCliError(SERVE_MODULE_MISSING, err);
    return 1;
  }

  let cfg: import('../core/types.js').AshlrConfig;
  try {
    cfg = loadConfig();
  } catch (err) {
    reportCliError(serveConfigUnreadable(cliErrorMessage(err)), err);
    return 1;
  }

  // Start server
  let handle: import('../core/types.js').WebServerHandle;
  try {
    handle = await startServer(cfg, { port, open, allowDispatch });
  } catch (err) {
    reportListenError(err, port, 'serve');
    return 1;
  }

  // ── Output ────────────────────────────────────────────────────────────────

  let consoleAssets: { ready: boolean; fix: string | null } = { ready: true, fix: null };
  try {
    const { inspectConsoleAssets } = await import('../core/web/console-assets.js');
    const status = inspectConsoleAssets();
    consoleAssets = { ready: status.ready, fix: status.fix };
  } catch {
    // Best-effort check; server handles missing assets directly on request.
  }

  if (json) {
    const consoleUrl = `${handle.url}/next/`;
    const out: Record<string, unknown> = {
      url: handle.url,
      consoleUrl,
      port: handle.port,
      allowDispatch,
      consoleAssetsReady: consoleAssets.ready,
      ...(consoleAssets.fix ? { consoleAssetsFix: consoleAssets.fix } : {}),
    };
    out.readToken = handle.readToken;
    out.readTokenHeader = 'X-Ashlr-Token';
    if (allowDispatch) {
      out.token = handle.token;
      out.tokenHeader = 'X-Ashlr-Token';
    }
    console.log(JSON.stringify(out));
    if (!consoleAssets.ready && consoleAssets.fix) {
      console.error(`Warning: Web console UI is not built yet. ${consoleAssets.fix}`);
    }
  } else {
    console.log('');
    console.log(bold('  phm serve') + gray(' — local web dashboard'));
    console.log('');
    console.log(`  ${green('✓')} Listening on ${cyan(handle.url)}`);
    console.log(`  ${green('✓')} Operator console ${cyan(`${handle.url}/next/`)}`);
    console.log(`  ${dim('Bound to 127.0.0.1 only — not externally reachable.')}`);
    if (!consoleAssets.ready && consoleAssets.fix) {
      console.log('');
      console.log(`  ${yellow('⚠')}  ${bold('Web console UI is not built yet')} ${gray(`(${handle.url}/next/ will return 503 until built)`)}`);
      console.log(`  ${dim(consoleAssets.fix)}`);
    }
    console.log('');

    console.log(`  ${dim('Read token')}  ${bold(handle.readToken)}`);
    console.log(`  ${dim('Read header:')} X-Ashlr-Token: ${handle.readToken}`);
    console.log(`  ${dim('The browser exchanges it for a short-lived, read-only HttpOnly cookie.')}`);
    console.log('');

    if (allowDispatch) {
      console.log(`  ${yellow('⚠')}  ${bold('Dispatch enabled')} (--allow-dispatch)`);
      console.log(`  ${dim('Mutation token')}  ${bold(handle.token)}`);
      console.log(`  ${dim('Mutations require this separate token; the read token and cookie cannot mutate.')}`);
      console.log(`  ${dim('Never share either token or expose the server to other hosts.')}`);
      console.log('');
    } else {
      console.log(`  ${dim('Mutation routes are disabled. Pass --allow-dispatch to enable them.')}`);
      console.log('');
    }

    console.log(`  ${dim('Press Ctrl-C to stop.')}`);
    console.log('');
  }

  // ── Open browser ──────────────────────────────────────────────────────────

  if (open) {
    const consoleUrl = `${handle.url}/next/`;
    try {
      await openBrowser(consoleUrl);
      if (!json) {
        console.error(dim(`  Opening ${consoleUrl} in your browser…`));
      }
    } catch {
      // Non-fatal — user can navigate manually
      if (!json) {
        console.error(dim(`  Could not open browser automatically. Navigate to ${consoleUrl}`));
      }
    }
  }

  // ── Keep alive until SIGINT ───────────────────────────────────────────────

  await new Promise<void>((resolve) => {
    const onSignal = async () => {
      if (!json) {
        process.stderr.write('\n');
        console.error(dim('  Stopping server…'));
      }
      try {
        await handle.close();
      } catch {
        // ignore close errors on shutdown
      }
      resolve();
    };

    process.once('SIGINT', () => void onSignal());
    process.once('SIGTERM', () => void onSignal());
  });

  if (!json) {
    console.error(dim('  Server stopped.'));
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function printUsage(): void {
  console.log('');
  console.log(bold('  phm serve') + dim(' [--port N] [--open] [--allow-dispatch] [--json]'));
  console.log(dim('  Phantom CLI (ashlr remains compatible)'));
  console.log('');
  console.log('  Start a localhost-only web dashboard and JSON API server.');
  console.log('');
  console.log('  ' + bold('Options:'));
  console.log(`    ${cyan('--port N')}            TCP port to bind on 127.0.0.1 (default ${DEFAULT_PORT})`);
  console.log(`    ${cyan('--open')}              Open the dashboard in your default browser after start`);
  console.log(`    ${cyan('--allow-dispatch')}    Enable mutations (guarded by a separate raw mutation token)`);
  console.log(`    ${cyan('--json')}              Print startup info as JSON (machine-readable)`);
  console.log('');
  console.log('  ' + bold('Security:'));
  console.log(`    ${dim('• Binds 127.0.0.1 ONLY — never 0.0.0.0 / never externally reachable')}`);
  console.log(`    ${dim('• Host-header allowlist enforced (anti DNS-rebinding)')}`);
  console.log(`    ${dim('• Proprietary GET/SSE routes require X-Ashlr-Token or a short-lived read cookie')}`);
  console.log(`    ${dim('• Mutations require --allow-dispatch + raw X-Ashlr-Token; cookies cannot mutate')}`);
  console.log(`    ${dim('• Ephemeral: Ctrl-C triggers clean shutdown (SSE pollers closed)')}`);
  console.log('');
  console.log('  ' + bold('API routes (X-Ashlr-Token or browser read session):'));
  console.log(`    ${cyan('GET  /api/snapshot')}        Aggregated config + run/swarm/genome snapshot`);
  console.log(`    ${cyan('GET  /api/config/effective')} Read-only effective operator config`);
  console.log(`    ${cyan('GET  /api/ui-settings')}     UI appearance/layout from ~/.ashlr/ui.json (PUT needs --allow-dispatch)`);
  console.log(`    ${cyan('GET  /api/runs')}            List past runs`);
  console.log(`    ${cyan('GET  /api/run/:id')}         Single run detail`);
  console.log(`    ${cyan('GET  /api/swarms')}          List past swarms`);
  console.log(`    ${cyan('GET  /api/swarm/:id')}       Single swarm detail`);
  console.log(`    ${cyan('GET  /api/pulse?window=7d')} Activity rollup (1d / 7d / 30d)`);
  console.log(`    ${cyan('GET  /api/genome[?q=...]')} Genome entries (optional search query)`);
  console.log(`    ${cyan('GET  /api/events')}          Server-Sent Events live feed`);
  console.log(`    ${cyan('GET  /api/wb/v1/snapshot')}  Desktop shell: fleet capacity snapshot (stale/invalid → unknown)`);
  console.log(`    ${cyan('GET  /api/wb/v1/gh')}        Desktop shell: GitHub read over enrolled repos (cached + backoff)`);
  console.log(`    ${cyan('GET  /api/wb/v1/locus')}     Desktop shell: Locus custody health`);
  console.log(`    ${cyan('GET  /api/wb/v1/budget')}    Desktop shell: budget policy + per-seat usage`);
  console.log(`    ${cyan('GET  /api/wb/v1/events')}    Desktop shell: SSE workbench events (read session)`);
  console.log('');
  console.log('  ' + bold('Dispatch route (--allow-dispatch only):'));
  console.log(`    ${cyan('POST /api/run')}             Launch phm run (requires X-Ashlr-Token header)`);
  console.log('');
  console.log('  ' + bold('Examples:'));
  console.log(`    ${cyan('phm serve')}                            # Start on port ${DEFAULT_PORT}, read-only`);
  console.log(`    ${cyan('phm serve --port 8080 --open')}         # Custom port + open browser`);
  console.log(`    ${cyan('phm serve --allow-dispatch')}           # Enable agent dispatch`);
  console.log(`    ${cyan('phm serve --json')}                     # Machine-readable startup output`);
  console.log('');
}
