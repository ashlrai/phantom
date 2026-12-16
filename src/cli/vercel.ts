/**
 * `ashlr vercel` — Vercel integration subcommand (read-only).
 *
 * Usage:
 *   ashlr vercel ls [--json]          — list recent deployments
 *   ashlr vercel logs [--json]        — show latest deployment logs
 *
 * READ-FIRST: all subcommands are read-only. Deploy lives in `ashlr ship --deploy vercel`.
 * Reads via `vercel` CLI (which owns its own auth); no raw tokens ever touched.
 *
 * Exit codes:
 *   0  success
 *   1  operation failed
 *   2  bad usage
 */

import { pad, makeColors, isTty } from './ui.js';
import { rejectUnknownOptions } from './args.js';
import { listDeploys, vercelStatus } from '../core/integrations/vercel.js';

const { bold, dim, red, green, yellow, cyan, gray } = makeColors(isTty());

// ---------------------------------------------------------------------------
// Subcommand: vercel ls
// ---------------------------------------------------------------------------

function cmdVercelLs(args: string[]): number {
  const jsonMode = args.includes('--json');
  const cwd = process.cwd();

  const status = vercelStatus(cwd);

  if (!status.linked) {
    if (jsonMode) {
      process.stdout.write(JSON.stringify({ linked: false, deploys: [] }, null, 2) + '\n');
    } else {
      console.log(dim('  No Vercel project linked in this directory.'));
      console.log(dim('  Run `vercel link` to link a project.'));
    }
    return 0;
  }

  const deploys = listDeploys(cwd);

  if (jsonMode) {
    process.stdout.write(JSON.stringify({ linked: true, status, deploys }, null, 2) + '\n');
    return 0;
  }

  console.log('');
  console.log(bold('  Vercel Deployments') + gray(`  — ${deploys.length} recent`));
  if (status.url) {
    console.log(`  ${dim('latest:')}  ${cyan(status.url)}  ${stateLabel(status.latestState)}`);
  }
  console.log('');

  if (deploys.length === 0) {
    console.log(dim('  No deployments found.'));
    console.log('');
    return 0;
  }

  const urlW    = Math.min(50, Math.max(20, ...deploys.map(d => d.url.length)));
  const stateW  = 10;
  const targetW = Math.max(10, ...deploys.map(d => (d.target ?? '—').length));
  const dateW   = 24;

  console.log(
    `  ${bold(pad('URL', urlW))}  ${bold(pad('State', stateW))}  ` +
    `${bold(pad('Target', targetW))}  ${bold(pad('Created', dateW))}`,
  );
  console.log(
    `  ${'─'.repeat(urlW)}  ${'─'.repeat(stateW)}  ${'─'.repeat(targetW)}  ${'─'.repeat(dateW)}`,
  );

  for (const d of deploys) {
    const urlTrunc = d.url.length > urlW ? d.url.slice(0, urlW - 1) + '…' : d.url;
    const targetStr = d.target ?? dim('—');
    const dateStr = d.createdAt
      ? (() => {
          try { return new Date(d.createdAt).toLocaleString(); } catch { return d.createdAt; }
        })()
      : dim('—');

    console.log(
      `  ${pad(urlTrunc, urlW)}  ${pad(stateLabel(d.state), stateW)}  ` +
      `${pad(targetStr, targetW)}  ${dim(dateStr)}`,
    );
  }
  console.log('');
  return 0;
}

// ---------------------------------------------------------------------------
// Subcommand: vercel logs
// ---------------------------------------------------------------------------

function cmdVercelLogs(args: string[]): number {
  const jsonMode = args.includes('--json');
  const cwd = process.cwd();

  const status = vercelStatus(cwd);

  if (!status.linked) {
    if (jsonMode) {
      process.stdout.write(JSON.stringify({ linked: false, logs: null }, null, 2) + '\n');
    } else {
      console.log(dim('  No Vercel project linked in this directory.'));
      console.log(dim('  Run `vercel link` to link a project.'));
    }
    return 0;
  }

  if (jsonMode) {
    // Surface what we have — detailed log streaming would require the vercel
    // CLI interactively. A linked project with no deployment yet stays
    // linked:true with a null URL; reporting it unlinked sent users to
    // `vercel link` for a project that was already linked.
    process.stdout.write(JSON.stringify({ linked: true, latestUrl: status.url, latestState: status.latestState }, null, 2) + '\n');
    return 0;
  }

  if (!status.url) {
    console.log(dim('  Vercel project linked, but no deployment found yet.'));
    return 0;
  }

  console.log('');
  console.log(bold('  Vercel Latest Deployment'));
  console.log('');
  console.log(`  ${bold('URL:')}    ${cyan(status.url)}`);
  console.log(`  ${bold('State:')}  ${stateLabel(status.latestState)}`);
  console.log('');
  console.log(dim(`  For full streaming logs: vercel logs ${status.url}`));
  console.log('');
  return 0;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stateLabel(state: string | null): string {
  if (!state) return dim('unknown');
  const s = state.toLowerCase();
  if (s === 'ready')   return green(state);
  if (s === 'error')   return red(state);
  if (s === 'building' || s === 'queued') return yellow(state);
  return dim(state);
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function printVercelHelp(): void {
  console.log('');
  console.log(bold('  ashlr vercel') + dim(' — Vercel integration (read-only)'));
  console.log('');
  console.log('  ' + bold('Subcommands:'));
  console.log('');

  const cmds: [string, string][] = [
    ['ls [--json]',    'List recent deployments for the linked project.'],
    ['logs [--json]',  'Show latest deployment URL + state; hint for full streaming logs.'],
  ];

  const w = Math.max(...cmds.map(([c]) => c.length));
  for (const [cmd, desc] of cmds) {
    console.log(`    ${cyan(pad(cmd, w))}  ${desc}`);
  }
  console.log('');
  console.log('  ' + bold('Notes:'));
  console.log('');
  console.log(`    ${dim('• All subcommands are read-only. Deploy lives in `ashlr ship --deploy vercel --confirm`.')}`);
  console.log(`    ${dim('• Requires a linked Vercel project (run `vercel link` first).')}`);
  console.log(`    ${dim('• Auth is handled by the `vercel` CLI — no tokens handled here.')}`);
  console.log('');
}

// ---------------------------------------------------------------------------
// cmdVercel — main entry point
// ---------------------------------------------------------------------------

/**
 * `ashlr vercel <ls|logs>` — read-only Vercel deployment info.
 * Deploy lives in `ashlr ship`. Returns a process exit code.
 */
export async function cmdVercel(args: string[]): Promise<number> {
  const sub = args[0];

  // `vercel <verb> --help` / `-h` prints usage before any project lookup.
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) {
    printVercelHelp();
    return 0;
  }

  const isLs = sub === 'ls' || sub === 'list';
  if (isLs || sub === 'logs' || sub === 'log') {
    // Refuse a typo'd flag (`--jsno`) before any `vercel` spawn instead of
    // silently printing the text view a script would then mis-parse.
    const bad = rejectUnknownOptions(args.slice(1), { flags: ['--json'] });
    if (bad) {
      process.stderr.write(red('error: ') + `${bad.message}\n`);
      process.stderr.write(dim('Run `ashlr vercel help` for usage.\n'));
      return 2;
    }
    return isLs ? cmdVercelLs(args.slice(1)) : cmdVercelLogs(args.slice(1));
  }

  process.stderr.write(red('error: ') + `unknown vercel subcommand: ${bold(sub)}\n`);
  process.stderr.write(dim('Run `ashlr vercel help` for usage.\n'));
  return 2;
}
