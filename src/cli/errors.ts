import { scrubSecrets } from '../core/util/scrub-secrets.js';
import { isTty, makeColors } from './ui.js';

const STACK_FRAME = /^\s+at /;

// Common Node failures that reach the top-level handler as bare messages like
// "ENOENT: no such file or directory, open '/x'". Each entry says why it
// happens and the exact command to run next. EADDRINUSE is handled by
// describeListenError (port.ts), so it is not repeated here.
const CODE_HINTS: Record<string, string> = {
  ENOENT: 'A file or directory it needs does not exist. Check the path, then run `phm doctor` to verify your setup.',
  EACCES: 'Permission denied. Check ownership with `ls -ld <path>` and fix it with `chmod u+rwX <path>`, then retry.',
  EPERM: 'The operating system refused the operation. Check ownership with `ls -ld <path>`, then retry or run `phm doctor`.',
  ENOSPC: 'The disk is full. Free space (`df -h`), then retry.',
  EMFILE: 'Too many open files. Raise the limit with `ulimit -n 4096` in this shell, then retry.',
  ECONNREFUSED: 'The service refused the connection. Start it or check the address, then retry; `phm doctor` shows what is reachable.',
  ENOTFOUND: 'The host name did not resolve. Check your network, VPN and proxy settings, then retry.',
  EAI_AGAIN: 'DNS lookup failed. Check your network connection, then retry.',
  ETIMEDOUT: 'The connection timed out. Check your network connection, then retry.',
  ERR_MODULE_NOT_FOUND: 'Part of the install is missing. From a checkout run `npm ci && npm run build`; otherwise reinstall with `npm i -g @ashlr/phantom@latest`.',
  MODULE_NOT_FOUND: 'Part of the install is missing. From a checkout run `npm ci && npm run build`; otherwise reinstall with `npm i -g @ashlr/phantom@latest`.',
};

function errorHint(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && Object.hasOwn(CODE_HINTS, code)) return CODE_HINTS[code];
  if (error instanceof SyntaxError && /JSON/.test(error.message)) {
    return 'A JSON file is malformed. Fix or remove the file named above (config lives in `~/.ashlr`), then run `phm doctor`.';
  }
  return undefined;
}

export function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lines = message.split(/\r?\n/);
  const stackStart = lines.findIndex(line => STACK_FRAME.test(line));
  const body = (stackStart === -1 ? lines : lines.slice(0, stackStart)).join('\n');
  const hint = errorHint(error);
  return scrubSecrets(hint ? `${body}\n  fix: ${hint}` : body);
}

/** Message for a command module that failed to load (broken or partial install). */
export function commandLoadMessage(name: string): string {
  return `\`phm ${name}\` could not be loaded, so the install looks incomplete or out of date. `
    + 'From a checkout run `npm ci && npm run build`; otherwise reinstall with `npm i -g @ashlr/phantom@latest`. '
    + 'Run `phm --debug ' + name + '` to see the cause.';
}

export function reportCliError(message: string, error: unknown): void {
  console.error(makeColors(isTty()).red('error: ') + message);
  if (process.argv[2] === '--debug' && error instanceof Error) {
    const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line)) ?? [];
    const cause = scrubSecrets(`${error.name}: ${error.message.split(/\r?\n/)[0]}`);
    console.error([cause, ...frames.map(scrubSecrets)].join('\n'));
  }
}
