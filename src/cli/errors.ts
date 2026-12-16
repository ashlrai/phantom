import { scrubSecrets } from '../core/util/scrub-secrets.js';
import { isTty, makeColors } from './ui.js';

const STACK_FRAME = /^\s+at /;

type ErrnoLike = { code?: unknown; syscall?: unknown; path?: unknown; cause?: unknown };

function errnoOf(error: unknown): ErrnoLike | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as ErrnoLike;
  if (typeof e.code === 'string') return e;
  // Node's fetch wraps the socket error as `TypeError: fetch failed` + cause.
  return e.cause && typeof e.cause === 'object' && typeof (e.cause as ErrnoLike).code === 'string'
    ? (e.cause as ErrnoLike)
    : undefined;
}

/**
 * Map a well-known system or network failure to "why" and "fix" lines, or
 * null when the error is not recognised. The fix is always a concrete
 * command or step. Messages that already name a `phm` command are left alone
 * by `cliErrorMessage`.
 */
export function explainSystemError(error: unknown): { why: string; fix: string } | null {
  const message = error instanceof Error ? error.message : String(error);
  const e = errnoOf(error);
  const code = typeof e?.code === 'string' ? e.code : '';
  const target = typeof e?.path === 'string' ? ` (${e.path})` : '';
  switch (code) {
    case 'ENOENT':
      return (typeof e?.syscall === 'string' && e.syscall.startsWith('spawn')) ||/^spawn /.test(message)
        ? { why: 'a program Phantom needs to run is not installed or not on PATH.',
            fix: 'Install it (for git: `brew install git` or https://git-scm.com), then run `phm doctor`.' }
        : { why: `a file or folder Phantom expected does not exist${target}.`,
            fix: 'Check the path, or run `phm init` to create the default setup, then retry.' };
    case 'EACCES':
    case 'EPERM':
      return { why: `the operating system denied access${target}.`,
        fix: `Check ownership with \`ls -ld ${typeof e?.path === 'string' ? e.path : '<path>'}\` and fix it with \`chmod u+rw\` (do not run phm with sudo).` };
    case 'ENOSPC':
      return { why: 'the disk is full.', fix: 'Free space (`df -h` shows usage; `phm disk` reports Phantom disk use), then retry.' };
    case 'EROFS':
      return { why: `the target is on a read-only file system${target}.`,
        fix: 'Point Phantom at a writable folder: `export ASHLR_HOME=$HOME/.ashlr`, then retry.' };
    case 'EMFILE':
    case 'ENFILE':
      return { why: 'too many files are open at once.', fix: 'Raise the limit with `ulimit -n 4096` in this shell, then retry.' };
    case 'EISDIR':
    case 'ENOTDIR':
      return { why: `a file path points at a folder (or the reverse)${target}.`, fix: 'Pass the file itself, e.g. `phm <command> path/to/file`.' };
    case 'EEXIST':
    case 'ENOTEMPTY':
      return { why: `the target already exists${target}.`, fix: 'Choose a new name or remove the old one (check with `ls -la`), then retry.' };
    case 'EADDRINUSE':
      return { why: 'another process is already listening on that port.', fix: 'Find it with `lsof -i :<port>` or pass a different `--port`.' };
    case 'ECONNREFUSED':
      return { why: 'nothing is accepting connections at that address.', fix: 'Start the service, or run `phm doctor` to see which endpoint is down.' };
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return { why: 'the host name could not be resolved (offline, DNS or typo).', fix: 'Check your network with `ping -c1 example.com`, then retry.' };
    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return { why: 'the network connection timed out or was dropped.', fix: 'Retry in a minute; if it persists run `phm doctor` and check VPN or proxy settings.' };
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'CERT_HAS_EXPIRED':
      return { why: 'the TLS certificate could not be verified (corporate proxy or expired cert).',
        fix: 'Set `export NODE_EXTRA_CA_CERTS=/path/to/ca.pem` for your proxy CA, then retry.' };
    case 'ERR_MODULE_NOT_FOUND':
      return { why: 'an installed Phantom file or dependency is missing.', fix: 'Reinstall with `npm ci && npm run build` (source checkout) or `npm i -g @ashlr/phantom`.' };
    default:
  }
  if (error instanceof SyntaxError && /JSON/i.test(message)) {
    return { why: 'a JSON file Phantom reads is malformed.',
      fix: 'Open the file named above, fix or delete it (Phantom recreates defaults), then run `phm doctor`.' };
  }
  if (/not a git repository/i.test(message)) {
    return { why: 'the current folder is not inside a git repository.', fix: 'Run `cd <your-repo>` or `git init`, then retry.' };
  }
  return null;
}

export function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lines = message.split(/\r?\n/);
  const stackStart = lines.findIndex(line => STACK_FRAME.test(line));
  const base = (stackStart === -1 ? lines : lines.slice(0, stackStart)).join('\n');
  const hint = /`(?:phm|ashlr) /.test(base) ? null : explainSystemError(error);
  return scrubSecrets(hint ? `${base}\nWhy: ${hint.why}\nFix: ${hint.fix}` : base);
}

export function isCliDebug(): boolean {
  return process.argv[2] === '--debug';
}

function debugStackFrames(error: unknown): string | null {
  if (!isCliDebug() || !(error instanceof Error)) return null;
  const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line));
  return frames?.length ? scrubSecrets(frames.join('\n')) : null;
}

export function writeDebugStack(error: unknown): void {
  const frames = debugStackFrames(error);
  if (frames) process.stderr.write(frames + '\n');
}

export function writeCliError(message: string, error?: unknown): void {
  process.stderr.write(makeColors(isTty()).red('error: ') + message + '\n');
  writeDebugStack(error);
}

export function reportCliError(message: string, error: unknown): void {
  console.error(makeColors(isTty()).red('error: ') + message);
  const frames = debugStackFrames(error);
  if (frames) console.error(frames);
}

export function configLoadErrorMessage(error: unknown): string {
  return (
    `Could not load Phantom configuration (${cliErrorMessage(error)}). ` +
    'Fix or move aside ~/.ashlr/config.json (under $ASHLR_HOME when set), then verify with `phm config list` or `phm doctor`.'
  );
}

export function moduleUnavailableMessage(command: string, moduleLabel: string): string {
  return (
    `\`phm ${command}\` could not load ${moduleLabel}, so this Phantom install looks incomplete or out of date. ` +
    `Run \`phm update\` (from a source checkout: \`npm ci && npm run build\`), or \`phm --debug ${command}\` for a stack trace.`
  );
}
