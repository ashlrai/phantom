import { scrubSecrets } from '../core/util/scrub-secrets.js';
import { isTty, makeColors } from './ui.js';

const STACK_FRAME = /^\s+at /;

export function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lines = message.split(/\r?\n/);
  const stackStart = lines.findIndex(line => STACK_FRAME.test(line));
  return scrubSecrets((stackStart === -1 ? lines : lines.slice(0, stackStart)).join('\n'));
}

export function reportCliError(message: string, error: unknown): void {
  console.error(makeColors(isTty()).red('error: ') + message);
  if (process.argv[2] === '--debug' && error instanceof Error) {
    const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line));
    if (frames?.length) console.error(scrubSecrets(frames.join('\n')));
  }
}

interface HintRule {
  /** Matches a Node error code, or the message text when `code` is absent. */
  readonly code?: string;
  readonly text?: RegExp;
  readonly hint: (match: RegExpMatchArray | null, error: unknown) => string;
}

// The 15 failures users hit most, in match order. Each hint says why it
// happened and gives the exact command (or file) to fix it.
const HINT_RULES: readonly HintRule[] = [
  { text: /kill switch (is )?on|KILL switch is on/i,
    hint: () => 'The fleet KILL switch is on, so writes are stopped on purpose. Check `phm status`; the owner clears the switch.' },
  { code: 'EADDRINUSE',
    hint: () => 'Another process already holds that port. Pick a free one with `--port 7879`.' },
  { code: 'EACCES',
    hint: (_m, e) => `Permission denied${pathOf(e)}. Fix ownership of ~/.ashlr with \`chown -R "$USER" ~/.ashlr\`, or set ASHLR_HOME to a directory you own.` },
  { code: 'EPERM',
    hint: (_m, e) => `The OS refused the operation${pathOf(e)}. Check the path is writable and not locked by another program, then retry.` },
  { code: 'ENOSPC',
    hint: () => 'The disk is full. Free space (`df -h ~`), then retry.' },
  { code: 'EMFILE',
    hint: () => 'Too many open files. Raise the limit with `ulimit -n 4096`, then retry.' },
  { code: 'ENOTFOUND',
    hint: () => 'The host name did not resolve. Check your network connection and proxy settings, then retry.' },
  { code: 'ECONNREFUSED',
    hint: () => 'Nothing is listening at that address. Start the service (`phm serve`) or check the URL, then retry.' },
  { code: 'ETIMEDOUT',
    hint: () => 'The connection timed out. Check your network connection, then retry.' },
  { code: 'ERR_MODULE_NOT_FOUND',
    hint: () => 'A built file is missing. Run `npm run build` (or `npm ci && npm run build` after a pull), then retry.' },
  { code: 'ENOENT',
    hint: (_m, e) => `A file or directory does not exist${pathOf(e)}. Run \`phm init\` to create the default setup, or check the path.` },
  { text: /in JSON at position|is not valid JSON|Unexpected end of JSON/i,
    hint: () => 'A JSON file is corrupt. Move the file named above aside (`mv <file> <file>.bad`); Phantom recreates defaults, or run `phm doctor`.' },
  { text: /\b401\b|invalid api key|authentication (failed|error)/i,
    hint: () => 'The provider rejected the credentials. Re-enter the key with `phm setup`, then check it with `phm doctor`.' },
  { text: /\b429\b|rate.?limit|overloaded/i,
    hint: () => 'The provider is rate limiting you. Wait a minute and retry, or switch models with `phm config`.' },
  { text: /not a git repository|not a git repo/i,
    hint: () => 'This directory is not inside a git repository. `cd` into your project, or run `git init` first.' },
];

function pathOf(error: unknown): string {
  const p = (error as { path?: unknown } | null)?.path;
  return typeof p === 'string' && p ? ` for ${scrubSecrets(p)}` : '';
}

/** One-line "why and how to fix" for a known failure, or undefined. */
export function cliErrorHint(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  // Messages that already carry a runnable command are left alone.
  if (/`(phm|ashlr|npm|git|cd|chown|ulimit|mv) [^`]*`/.test(message)) return undefined;
  const code = (error as { code?: unknown } | null)?.code;
  for (const rule of HINT_RULES) {
    if (rule.code !== undefined) {
      if (code === rule.code) return rule.hint(null, error);
    } else if (rule.text) {
      const m = message.match(rule.text);
      if (m) return rule.hint(m, error);
    }
  }
  return undefined;
}

/** Error text plus a fix hint when the failure is a known one. */
export function cliErrorWithHint(error: unknown): string {
  const hint = cliErrorHint(error);
  const base = cliErrorMessage(error);
  return hint ? `${base}\n  fix: ${hint}` : base;
}
