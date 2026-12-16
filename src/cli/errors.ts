import { scrubSecrets } from '../core/util/scrub-secrets.js';
import { isTty, makeColors } from './ui.js';

const STACK_FRAME = /^\s+at /;

export function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lines = message.split(/\r?\n/);
  const stackStart = lines.findIndex(line => STACK_FRAME.test(line));
  return scrubSecrets((stackStart === -1 ? lines : lines.slice(0, stackStart)).join('\n'));
}

interface HintRule {
  /** Node/system error code (`error.code`) this rule fires on. */
  code?: string;
  /** Message pattern, for errors that carry no code. */
  match?: RegExp;
  /** What happened, why, and the exact command to fix it. */
  hint: string;
}

/**
 * The most common user-visible failures, each mapped to one actionable line.
 * First match wins, so keep specific rules above general ones.
 */
const HINT_RULES: readonly HintRule[] = [
  { code: 'EADDRINUSE', hint: 'That port is already in use. Find the owner with `lsof -i :<port>`, or pick another with `phm serve --port <n>`.' },
  { code: 'ECONNREFUSED', hint: 'Nothing is listening at that address. Start the service, or check the URL and port, then run `phm doctor`.' },
  { code: 'ENOTFOUND', hint: 'The host name did not resolve. Check your network, proxy and the URL in your config, then retry.' },
  { code: 'EAI_AGAIN', hint: 'DNS lookup failed. Check your network connection, then retry.' },
  { code: 'ETIMEDOUT', hint: 'The connection timed out. Check your network or VPN, then retry.' },
  { code: 'ECONNRESET', hint: 'The connection was dropped mid-request. Retry; if it repeats, run `phm doctor`.' },
  { code: 'ENOSPC', hint: 'The disk is full. Free space (`df -h`), then retry.' },
  { code: 'EMFILE', hint: 'Too many open files. Raise the limit with `ulimit -n 4096` and retry.' },
  { code: 'EACCES', hint: 'Permission denied. Check ownership with `ls -ld <path>`, fix it with `chmod u+rwX <path>`, or run `phm doctor`.' },
  { code: 'EPERM', hint: 'The operation is not permitted. Check ownership with `ls -ld <path>`, or run `phm doctor`.' },
  { code: 'ENOENT', match: /spawn git\b/, hint: 'git was not found on PATH. Install git, then retry.' },
  { code: 'ENOENT', hint: 'A file or directory is missing. Check the path; if it is under ~/.ashlr, run `phm init` to recreate it.' },
  { code: 'EEXIST', hint: 'That path already exists. Remove or rename it, then retry.' },
  { code: 'ERR_MODULE_NOT_FOUND', hint: 'The build is missing or stale. Run `npm run build` (from source) or reinstall `@ashlr/phantom`.' },
  { match: /not a git repository/i, hint: 'Run this from inside a git repository (`cd <repo>`), or create one with `git init`.' },
  { match: /SQLITE_BUSY|database is locked/i, hint: 'Another phm process holds the database. Wait for it to finish, or stop it, then retry.' },
  { match: /Unexpected token|in JSON at position|JSON\.parse|Unexpected end of JSON/i, hint: 'A JSON file is corrupt or truncated. Fix or delete it (the path is above), then run `phm doctor`.' },
  { match: /\b401\b|unauthorized|invalid[ _-]?api[ _-]?key|authentication/i, hint: 'The provider rejected the credentials. Check the provider key is current and exported in your shell, then run `phm doctor` to confirm.' },
  { match: /\b429\b|rate[ _-]?limit|too many requests/i, hint: 'The provider is rate limiting you. Wait a minute and retry, or run `phm doctor` to see which providers are configured.' },
  { match: /\b(502|503|504|529)\b|overloaded|service unavailable/i, hint: 'The provider is temporarily unavailable. Retry shortly; `phm doctor` shows provider health.' },
];

/** One actionable line for a failure, or undefined when the message already says what to do. */
export function cliErrorHint(error: unknown, message: string): string | undefined {
  if (/`[^`]*\b(phm|ashlr|npm|git)\b[^`]*`/.test(message)) return undefined;
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : undefined;
  const rule = HINT_RULES.find(r => (r.code === undefined || r.code === code) && (r.match === undefined || r.match.test(message)));
  return rule?.hint;
}

export function reportCliError(message: string, error: unknown): void {
  const colors = makeColors(isTty());
  console.error(colors.red('error: ') + message);
  const hint = cliErrorHint(error, message);
  if (hint) console.error(colors.dim('hint: ') + hint);
  if (process.argv[2] === '--debug' && error instanceof Error) {
    const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line));
    if (frames?.length) console.error(scrubSecrets(frames.join('\n')));
  }
}
