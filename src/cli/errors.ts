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
      if ((typeof e?.syscall === 'string' && e.syscall.startsWith('spawn')) || /^spawn /.test(message)) {
        const prog = /^spawn (\S+)/.exec(message)?.[1] ?? (typeof e?.path === 'string' ? e.path : '');
        const name = prog && /^[\w.+-]+$/.test(prog) ? `\`${prog}\`` : 'a program Phantom needs';
        return { why: `${name} is not installed or not on PATH.`,
          fix: `Install ${prog && /^[\w.+-]+$/.test(prog) ? `\`${prog}\`` : 'it'} (for git: \`brew install git\` or https://git-scm.com), then run \`phm doctor\`.` };
      }
      if (e?.syscall === 'uv_cwd' || /uv_cwd/.test(message)) {
        return { why: 'the current folder was deleted or renamed while the shell was in it.', fix: 'Run `cd ~` (or `cd <your-repo>`), then retry.' };
      }
      return { why: `a file or folder Phantom expected does not exist${target}.`,
            fix: 'Check the path, or run `phm init` to create the default setup, then retry.' };
    case 'EACCES':
    case 'EPERM':
      return { why: `the operating system denied access${target}.`,
        fix: `Check ownership with \`ls -ld ${typeof e?.path === 'string' ? e.path : '<path>'}\` and fix it with \`chmod u+rw\` (do not run phm with sudo).` };
    case 'ENOSPC':
    case 'EDQUOT':
      return { why: 'the disk is full or over quota.', fix: 'Free space (`df -h` shows usage; `phm disk` reports Phantom disk use), then retry.' };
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
    case 'EADDRINUSE': {
      const port = /:(\d{2,5})\s*$/.exec(message)?.[1];
      return { why: `another process is already listening on ${port ? `port ${port}` : 'that port'}.`,
        fix: `Find it with \`lsof -i :${port ?? '<port>'}\` or pass a different \`--port\`.` };
    }
    case 'ERR_PARSE_ARGS_UNKNOWN_OPTION':
    case 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE':
    case 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL':
      return { why: 'a flag or argument was not recognised or is missing its value.', fix: 'See the accepted flags with `phm <command> --help`, then retry.' };
    case 'ERR_INVALID_ARG_TYPE':
      if (/"(?:path|file|filename)" argument[^]*Received undefined/.test(message)) {
        return { why: 'a required path argument was not given.', fix: 'Pass it explicitly, e.g. `phm <command> path/to/file` (`phm <command> --help` lists arguments).' };
      }
      break;
    case 'ECONNREFUSED':
      return { why: 'nothing is accepting connections at that address.', fix: 'Start the service, or run `phm doctor` to see which endpoint is down.' };
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return { why: 'the host name could not be resolved (offline, DNS or typo).', fix: 'Check your network with `ping -c1 example.com`, then retry.' };
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'ECONNABORTED':
    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return { why: 'the network connection timed out or was dropped.', fix: 'Retry in a minute; if it persists run `phm doctor` and check VPN or proxy settings.' };
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
    case 'CERT_HAS_EXPIRED':
      return { why: 'the TLS certificate could not be verified (corporate proxy or expired cert).',
        fix: 'Set `export NODE_EXTRA_CA_CERTS=/path/to/ca.pem` for your proxy CA, then retry.' };
    case 'EBUSY':
      return { why: `the file is locked by another program${target}.`, fix: 'Close the program using it (`lsof <path>` on macOS/Linux), then retry.' };
    case 'EPIPE':
      return { why: 'the program reading Phantom output closed early (for example `| head`).', fix: 'Write to a file instead: `phm <command> --json > out.json`, then read that.' };
    case 'ENAMETOOLONG':
    case 'ELOOP':
      return { why: `the path is too long or loops through symlinks${target}.`, fix: 'Use a shorter path, or check for a symlink loop with `ls -l`.' };
    case 'EADDRNOTAVAIL':
    case 'ERR_SOCKET_BAD_PORT':
      return { why: 'the address or port is not usable on this machine.', fix: 'Pass a free port between 1024 and 65535, e.g. `--port 7777`.' };
    case 'ERR_INVALID_URL':
      return { why: 'a URL in the config or arguments is malformed.', fix: 'Include the scheme, e.g. `https://host/path`, then retry.' };
    case 'MODULE_NOT_FOUND':
    case 'ERR_MODULE_NOT_FOUND':
      return { why: 'an installed Phantom file or dependency is missing.', fix: 'Reinstall with `npm ci && npm run build` (source checkout) or `npm i -g @ashlr/phantom`.' };
    default:
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return { why: 'the request took too long and was cancelled.', fix: 'Retry in a minute; if it persists run `phm doctor` and check VPN or proxy settings.' };
  }
  if (error instanceof TypeError && /fetch failed/.test(message)) {
    return { why: 'the network request could not be completed.', fix: 'Check your network with `ping -c1 example.com`, then run `phm doctor`.' };
  }
  if (error instanceof SyntaxError && /JSON/i.test(message)) {
    return { why: 'a JSON file Phantom reads is malformed.',
      fix: 'Open the file named above, fix or delete it (Phantom recreates defaults), then run `phm doctor`.' };
  }
  return explainMessage(message);
}

/** Message-shaped failures (git, HTTP, SQLite) that carry no errno code. First match wins. */
const MESSAGE_HINTS: Array<[RegExp, { why: string; fix: string }]> = [
  [/not a git repository/i, { why: 'the current folder is not inside a git repository.', fix: 'Run `cd <your-repo>` or `git init`, then retry.' }],
  [/index\.lock['"]?:? File exists|Unable to create '[^']*index\.lock'/i,
    { why: 'another git process is running here, or one crashed and left a lock file.',
      fix: 'Make sure no git command is running, then delete the lock with `rm -f .git/index.lock` and retry.' }],
  [/Permission denied \(publickey\)|Authentication failed|could not read Username|Invalid username or password/i,
    { why: 'git could not authenticate to the remote.', fix: 'Run `gh auth login` (HTTPS) or `ssh -T git@github.com` (SSH) to check your credentials, then retry.' }],
  [/Could not resolve host/i, { why: 'git could not reach the remote host (offline, DNS or VPN).', fix: 'Check your network with `ping -c1 github.com`, then retry.' }],
  [/non-fast-forward|Updates were rejected|failed to push some refs/i,
    { why: 'the remote branch has commits your local branch lacks.', fix: 'Run `git pull --rebase`, resolve any conflicts, then push again.' }],
  [/Your local changes to the following files would be overwritten|cannot (?:pull|rebase|checkout)[^\n]*(?:unstaged|uncommitted)|Please commit your changes or stash them/i,
    { why: 'the working tree has uncommitted changes that would be overwritten.', fix: 'Run `git status`, then commit them or `git stash push -u -m phm-wip`, and retry.' }],
  [/\b401\b[^\n]*(?:unauthori[sz]ed|invalid|expired)|\b(?:HTTP|status)[ :]+401\b|invalid x-api-key|Bad credentials/i,
    { why: 'the service rejected your credentials (missing, wrong or expired).', fix: 'Re-authenticate with `phm doctor` to see which key is missing, then re-add it (for GitHub: `gh auth login`).' }],
  [/\b403\b[^\n]*forbidden|\b(?:HTTP|status)[ :]+403\b/i,
    { why: 'your credentials are valid but lack permission for this resource.', fix: 'Check the token scopes (GitHub: `gh auth status`), or ask the owner for access.' }],
  [/\b429\b[^\n]*(?:too many|rate)|\b(?:HTTP|status)[ :]+429\b|rate limit(?:ed| exceeded)/i,
    { why: 'the service is rate limiting requests.', fix: 'Wait a minute and retry; `phm doctor` shows which provider is throttled.' }],
  [/\b(?:HTTP|status)[ :]+5\d\d\b|\b5\d\d\b[^\n]*(?:bad gateway|service unavailable|gateway time-?out|internal server error)/i,
    { why: 'the remote service had a temporary failure.', fix: 'Retry in a minute; if it persists check the provider status page and run `phm doctor`.' }],
  [/database is locked|SQLITE_BUSY/i, { why: 'the local database is locked by another Phantom process.', fix: 'Wait a few seconds and retry, or stop the other run with `phm daemon stop`.' }],
];

function explainMessage(message: string): { why: string; fix: string } | null {
  return MESSAGE_HINTS.find(([re]) => re.test(message))?.[1] ?? null;
}

export function cliErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lines = message.split(/\r?\n/);
  const stackStart = lines.findIndex(line => STACK_FRAME.test(line));
  const base = (stackStart === -1 ? lines : lines.slice(0, stackStart)).join('\n');
  const hint = /`(?:phm|ashlr) /.test(base) ? null : explainSystemError(error);
  return scrubSecrets(hint ? `${base}\nWhy: ${hint.why}\nFix: ${hint.fix}` : base);
}

export function reportCliError(message: string, error: unknown): void {
  console.error(makeColors(isTty()).red('error: ') + message);
  if (process.argv[2] === '--debug' && error instanceof Error) {
    const frames = error.stack?.split(/\r?\n/).filter(line => STACK_FRAME.test(line));
    if (frames?.length) console.error(scrubSecrets(frames.join('\n')));
  }
}
