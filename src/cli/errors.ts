import { escapeRegExp } from '../core/util/escape-regexp.js';
import { scrubSecrets } from '../core/util/scrub-secrets.js';
import { looksLikeOption, rejectUnknownOptions, type AllowedOptions } from './args.js';
import { didYouMean } from './completions.js';
import { isTty, makeColors } from './ui.js';

const STACK_FRAME = /^\s+at /;

type ErrnoLike = { code?: unknown; syscall?: unknown; path?: unknown; port?: unknown; cause?: unknown };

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
      if (/^spawn /.test(message)) {
        const prog = /^spawn (\S+)/.exec(message)?.[1] ?? '';
        const shown = prog && /^[\w./+-]+$/.test(prog) ? prog : '<program>';
        return { why: `\`${shown}\` exists but the operating system refused to run it.`,
          fix: `Make it executable with \`chmod +x ${shown}\` (check with \`ls -l ${shown}\`), then retry.` };
      }
      return { why: `the operating system denied access${target}.`,
        fix: `Check ownership with \`ls -ld ${typeof e?.path === 'string' ? e.path : '<path>'}\` and fix it with \`chmod u+rw\` (do not run phm with sudo).` };
    case 'ENOSPC':
    case 'EDQUOT':
    case 'SQLITE_FULL':
      return { why: 'the disk is full or over quota.', fix: 'Free space (`df -h` shows usage; `phm disk` reports Phantom disk use), then retry.' };
    case 'EROFS':
      return { why: `the target is on a read-only file system${target}.`,
        fix: 'Point Phantom at a writable folder: `export ASHLR_HOME=$HOME/.ashlr`, then retry.' };
    case 'EMFILE':
    case 'ENFILE':
      return { why: 'too many files are open at once.', fix: 'Raise the limit with `ulimit -n 4096` in this shell, then retry.' };
    case 'EISDIR':
    case 'ERR_FS_EISDIR':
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
    case 'ERR_INVALID_ARG_VALUE':
    case 'ERR_OUT_OF_RANGE':
      return { why: 'a flag or argument was not recognised or is missing its value.', fix: 'See the accepted flags with `phm <command> --help`, then retry.' };
    case 'ERR_INVALID_ARG_TYPE':
      if (/"(?:path|file|filename)" argument[^]*Received undefined/.test(message)) {
        return { why: 'a required path argument was not given.', fix: 'Pass it explicitly, e.g. `phm <command> path/to/file` (`phm <command> --help` lists arguments).' };
      }
      break;
    case 'ECONNREFUSED': {
      const port = String(e?.port ?? /:(\d{2,5})\s*$/.exec(message)?.[1] ?? '');
      if (port === '11434') return { why: 'the local Ollama server is not running.', fix: 'Start it with `ollama serve` (or open the Ollama app), then retry.' };
      if (port === '1234') return { why: 'the LM Studio local server is not running.', fix: 'In LM Studio open Developer and start the server, then retry.' };
      return { why: 'nothing is accepting connections at that address.', fix: 'Start the service, or run `phm doctor` to see which endpoint is down.' };
    }
    case 'ENOMEM':
    case 'ERR_WORKER_OUT_OF_MEMORY':
      return { why: 'the machine ran out of memory.', fix: 'Close other apps, narrow the scope (fewer files or a smaller `--limit`), or retry with `NODE_OPTIONS=--max-old-space-size=4096`.' };
    case 'EXDEV':
      return { why: `a file cannot be moved between two different disks or volumes${target}.`,
        fix: 'Keep both paths on one disk (for example `mkdir -p ~/.ashlr/tmp && export TMPDIR=~/.ashlr/tmp`), then retry.' };
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return { why: 'the host name could not be resolved (offline, DNS or typo).', fix: 'Check your network with `ping -c1 example.com`, then retry.' };
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'ECONNABORTED':
    case 'ETIMEDOUT':
    case 'ECONNRESET':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
    case 'UND_ERR_SOCKET':
    case 'ERR_STREAM_PREMATURE_CLOSE':
    case 'ENOTCONN':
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
    case 'EPROTO':
    case 'ERR_SSL_WRONG_VERSION_NUMBER':
      return { why: 'the server did not speak TLS on that port (an http:// service addressed as https://, or a proxy in the way).',
        fix: 'Check the scheme in the configured URL (`http://` for local servers), then retry; run `phm doctor` to see the endpoints in use.' };
    case 'ESRCH':
      return { why: 'the process Phantom wanted to signal has already exited.', fix: 'Nothing to stop. Check the current state with `phm daemon status`, then retry if needed.' };
    case 'ETXTBSY':
      return { why: `the program file is being written or replaced right now${target}.`, fix: 'Wait a few seconds for the update or build to finish, then retry.' };
    case 'EINVAL':
      return { why: `the operating system rejected an argument or path as invalid${target}.`, fix: 'Check the path or value you passed (`phm <command> --help` shows the expected form), then retry.' };
    case 'EAGAIN':
      return { why: 'the machine has too many processes running to start another.', fix: 'Close other programs or wait a minute (`ps aux | wc -l` counts processes), then retry.' };
    case 'ERR_FS_FILE_TOO_LARGE':
    case 'ERR_STRING_TOO_LONG':
      return { why: 'a file or output is too large to read into memory.', fix: 'Narrow the scope (a smaller file, fewer paths or a smaller `--limit`), or archive the oversized file, then retry.' };
    case 'MODULE_NOT_FOUND':
    case 'ERR_MODULE_NOT_FOUND':
      return { why: 'an installed Phantom file or dependency is missing.', fix: 'Reinstall with `npm ci && npm run build` (source checkout) or `npm i -g @ashlr/phantom`.' };
    default:
  }
  if (error instanceof RangeError && /Maximum call stack size exceeded/.test(message)) {
    return { why: 'the input nests or loops deeper than Phantom can follow (often a symlink loop or a self-referencing config).', fix: 'Check for symlink loops with `find . -type l -exec ls -l {} +` and for self-references in the config, then retry.' };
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
type Hint = { why: string; fix: string };
const MESSAGE_HINTS: Array<[RegExp, Hint | ((match: RegExpExecArray) => Hint)]> = [
  [/Author identity unknown|Please tell me who you are|unable to auto-detect email address/i,
    { why: 'git does not know who is committing.', fix: 'Run `git config --global user.name "<your name>"` and `git config --global user.email "<you@example.com>"`, then retry.' }],
  [/GH006|Protected branch update failed|protected branch hook declined/i,
    { why: 'the branch is protected, so direct pushes are refused.', fix: 'Push a new branch with `git switch -c <new-branch> && git push -u origin <new-branch>`, then open a pull request with `gh pr create`.' }],
  [/hook declined|(?:pre-commit|commit-msg|pre-push) hook (?:failed|exited|returned)/i,
    { why: 'a git hook or a server-side check rejected the change.', fix: 'Read the hook output just above this error, fix what it reports, and retry (do not bypass hooks with `--no-verify`).' }],
  [/GH001|exceeds GitHub's file size limit|this exceeds GitHub/i,
    { why: 'a file in the push is over GitHub\'s 100 MB limit.', fix: 'Untrack it with `git rm --cached <file>`, add it to `.gitignore`, run `git commit --amend`, and push again.' }],
  [/has no upstream branch|no upstream configured/i,
    { why: 'this branch has not been pushed yet, so git has nowhere to push or pull.', fix: 'Run `git push --set-upstream origin "$(git branch --show-current)"`, then retry.' }],
  [/remote: Permission to \S+ denied to|requested URL returned error: 403/i,
    { why: 'your GitHub account cannot push to that repository.', fix: 'Check the signed-in account with `gh auth status`; without write access fork it with `gh repo fork --remote`, then push there.' }],
  [/shallow update not allowed|--unshallow|fatal: no merge base/i,
    { why: 'this clone is shallow, so git is missing the history it needs.', fix: 'Fetch the full history with `git fetch --unshallow`, then retry.' }],
  [/a pull request for branch "[^"]+" into branch "[^"]+" already exists|pull request[^\n]*already exists/i,
    { why: 'a pull request for this branch is already open.', fix: 'Open it with `gh pr view --web`, or push more commits to the same branch to update it.' }],
  [/gpg failed to sign the data|failed to write commit object/i,
    { why: 'git could not sign the commit (gpg agent not reachable or key missing).', fix: 'Run `export GPG_TTY=$(tty)`, `gpgconf --kill gpg-agent` and check `gpg --list-secret-keys`, then retry (keep signing on).' }],
  [/SQLITE_CANTOPEN|unable to open database file/i,
    { why: 'a local database file or its folder cannot be opened (missing folder, permissions or full disk).', fix: 'Run `mkdir -p ~/.ashlr && chmod u+rwx ~/.ashlr`, check space with `df -h`, then `phm doctor`.' }],
  [/model ['"]?([\w.:/-]+)['"]? not found,? try pulling/i,
    (m) => ({ why: `the local model ${m[1]} has not been downloaded.`, fix: `Run \`ollama pull ${m[1]}\`, then retry.` })],
  [/EBADENGINE|Unsupported engine|engine "node" is incompatible/i,
    { why: 'this Node.js version is too old (Phantom needs 22.15 or newer).', fix: 'Check `node --version`, install Node 22.15+ (for example `nvm install 22`), then reinstall.' }],
  [/JavaScript heap out of memory|Reached heap limit/i,
    { why: 'the machine ran out of memory.', fix: 'Close other apps, narrow the scope (fewer files or a smaller `--limit`), or retry with `NODE_OPTIONS=--max-old-space-size=4096`.' }],
  [/No space left on device|database or disk is full|SQLITE_FULL/i,
    { why: 'the disk is full or over quota.', fix: 'Free space (`df -h` shows usage; `phm disk` reports Phantom disk use), then retry.' }],
  [/cannot remove a locked working tree|is a missing but locked worktree|worktree[^\n]*is locked/i,
    { why: 'that git worktree is locked (a job may still be using it, or one crashed).', fix: 'Check with `git worktree list`; if nothing is running there, unlock it with `git worktree unlock <path>`, then retry.' }],
  [/bad config line \d+ in file|fatal: bad boolean config value|unable to read config file/i,
    { why: 'a git config file has a syntax error.', fix: 'Open the file named in the message, fix or remove the bad line (`git config --list --show-origin` lists every file), then retry.' }],
  [/Unable to create '(?![^']*index\.lock)[^']*\.lock': File exists/i,
    { why: 'another git process is running here, or one crashed and left a lock file.', fix: 'Make sure no git command is running, then delete the lock file named in the message with `rm -f <that file>` and retry.' }],
  [/not a git repository/i, { why: 'the current folder is not inside a git repository.', fix: 'Run `cd <your-repo>` or `git init`, then retry.' }],
  [/index\.lock['"]?:? File exists|Unable to create '[^']*index\.lock'/i,
    { why: 'another git process is running here, or one crashed and left a lock file.',
      fix: 'Make sure no git command is running, then delete the lock with `rm -f .git/index.lock` and retry.' }],
  [/'[^']+' does not appear to be a git repository|No such remote '?[\w.-]+'?|no origin remote|Could not read from remote repository/i,
    { why: 'the git remote this command pushes to or fetches from is not configured here (fresh clones and worktrees can lack `origin`).',
      fix: 'List remotes with `git remote -v`, add one with `git remote add origin <url>`, then retry.' }],
  [/detected dubious ownership/i,
    { why: 'git refuses to use a repository owned by a different user.', fix: 'Trust it with `git config --global --add safe.directory "$(pwd)"`, then retry.' }],
  [/refusing to merge unrelated histories/i,
    { why: 'the two branches share no common history.', fix: 'Check you picked the right branch with `git log --oneline -3 <branch>`; if intended, re-run with `--allow-unrelated-histories`.' }],
  [/CONFLICT \(|Automatic merge failed|could not apply [0-9a-f]{7,}/i,
    { why: 'git hit merge conflicts it could not resolve automatically.', fix: 'Run `git status`, edit the conflicted files, `git add` them and `git rebase --continue` (or `git merge --abort` to back out).' }],
  [/pathspec '[^']+' did not match|unknown revision or path|invalid reference:|couldn't find remote ref|Remote branch \S+ not found|bad revision '|Not a valid object name|bad object /i,
    { why: 'that branch, tag or file does not exist locally.', fix: 'Run `git fetch --all --prune` then `git branch -a` to see what exists, and retry with an exact name.' }],
  [/a branch named '[^']+' already exists|is already checked out at|is already used by worktree|already exists and is not an empty directory/i,
    { why: 'that branch or folder is already in use by this repository or another worktree.', fix: 'Run `git worktree list` and `git branch -a`, then pick a new name or remove the old one with `git worktree remove <path>`.' }],
  [/You are not currently on a branch|HEAD detached|detached HEAD/i,
    { why: 'git is on a detached HEAD, so there is no branch to update.', fix: 'Create a branch from here with `git switch -c <new-branch>`, then retry.' }],
  [/SSL certificate problem|server certificate verification failed/i,
    { why: 'git could not verify the server certificate (corporate proxy or stale CA bundle).', fix: 'Point git at your CA with `git config --global http.sslCAInfo /path/to/ca.pem`, then retry.' }],
  [/not logged into any GitHub hosts|To get started with GitHub CLI|set the GH_TOKEN environment variable/i,
    { why: 'the GitHub CLI is not signed in.', fix: 'Run `gh auth login`, then `gh auth status` to confirm.' }],
  [/model[^\n]*(?:not[_ ]found|does not exist|is not supported)|not_found_error[^\n]*model/i,
    { why: 'the configured model name is unknown to the provider or your plan.', fix: 'List the model ids you can use with `phm router models`, then pass one with `--model <id>`.' }],
  [/Could not resolve to a Repository|\b404\b[^\n]*not found|\b(?:HTTP|status)[ :]+404\b|Repository not found/i,
    { why: 'the repository or resource does not exist, or your token cannot see it.', fix: 'Check the owner/name with `gh repo view <owner>/<repo>` and your access with `gh auth status`.' }],
  [/\b([A-Z][A-Z0-9_]*_API_KEY|[A-Z][A-Z0-9_]*_TOKEN)\b[^\n]*(?:not set|is missing|missing|required|undefined|not found)/,
    // `phm doctor` does not report cloud keys, so name the variable from the error itself.
    (m) => ({ why: `the provider key ${m[1]} is not set in this shell.`, fix: `Run \`export ${m[1]}=<your key>\` in this shell, then retry (never paste keys into chat or commit them).` })],
  [/credit balance is too low|insufficient[_ ]quota|exceeded your current quota|billing[^\n]*(?:hard limit|inactive)/i,
    { why: 'the provider account is out of credit or over its spend limit.', fix: 'Add credit or raise the limit on the provider billing page, or use another model now: `phm router models`, then `--model <lane:model>`.' }],
  [/overloaded_error|\b(?:HTTP|status)[ :]+529\b|\boverloaded\b/i,
    { why: 'the model provider is overloaded right now.', fix: 'Retry in a minute; no work is lost. To use another model now: `phm router models`, then `--model <lane:model>`.' }],
  [/prompt is too long|context[_ ]length[_ ]exceeded|maximum context length|input is too long|request_too_large|\b413\b[^\n]*(?:too large|payload)|Payload Too Large/i,
    { why: 'the request is larger than the model context window.', fix: 'Narrow the scope (fewer files or a smaller `--limit`), or start fresh with a new session, then retry.' }],
  [/database disk image is malformed|SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database/i,
    { why: 'a local SQLite database file is corrupted.', fix: 'Move the damaged file aside (`mv <file> <file>.bad`; Phantom recreates it), then run `phm doctor`.' }],
  [/readonly database|SQLITE_READONLY/i,
    { why: 'the local database file or its folder is not writable.', fix: 'Check ownership with `ls -l ~/.ashlr` and fix it with `chmod -R u+rw ~/.ashlr` (do not run phm with sudo).' }],
  [/ERR_UNKNOWN_BUILTIN_MODULE|No such built-in module: node:|ERR_REQUIRE_ESM|ERR_UNSUPPORTED_DIR_IMPORT/i,
    { why: 'this Node.js version is too old (Phantom needs 22.15 or newer) or the build output is stale.', fix: 'Check `node --version`, upgrade to 22.15+, and rebuild with `npm run build`.' }],
  [/Permission denied \(publickey\)|Authentication failed|could not read Username|Invalid username or password/i,
    { why: 'git could not authenticate to the remote.', fix: 'Run `gh auth login` (HTTPS) or `ssh -T git@github.com` (SSH) to check your credentials, then retry.' }],
  [/Could not resolve host/i, { why: 'git could not reach the remote host (offline, DNS or VPN).', fix: 'Check your network with `ping -c1 github.com`, then retry.' }],
  [/non-fast-forward|Updates were rejected|failed to push some refs/i,
    { why: 'the remote branch has commits your local branch lacks.', fix: 'Run `git pull --rebase`, resolve any conflicts, then push again.' }],
  [/Your local changes to the following files would be overwritten|cannot (?:pull|rebase|checkout)[^\n]*(?:unstaged|uncommitted)|Please commit your changes or stash them/i,
    { why: 'the working tree has uncommitted changes that would be overwritten.', fix: 'Run `git status`, then commit them or `git stash push -u -m phm-wip`, and retry.' }],
  [/\b401\b[^\n]*(?:unauthori[sz]ed|invalid|expired)|\b(?:HTTP|status)[ :]+401\b|invalid x-api-key|Bad credentials|Incorrect API key provided|invalid_api_key|authentication_error/i,
    { why: 'the service rejected your credentials (missing, wrong or expired).', fix: 'Check the key is current and re-export it (`export <NAME>_API_KEY=<your key>`); for GitHub run `gh auth login`.' }],
  [/\b403\b[^\n]*forbidden|\b(?:HTTP|status)[ :]+403\b|Resource not accessible by integration|SAML enforcement/i,
    { why: 'your credentials are valid but lack permission for this resource.', fix: 'Check the token scopes (GitHub: `gh auth status`), or ask the owner for access.' }],
  [/\b429\b[^\n]*(?:too many|rate)|\b(?:HTTP|status)[ :]+429\b|rate limit(?:ed| exceeded)/i,
    { why: 'the service is rate limiting requests.', fix: 'Wait a minute and retry, or use another model now: `phm router models`, then `--model <lane:model>`.' }],
  [/\b(?:HTTP|status)[ :]+5\d\d\b|\b5\d\d\b[^\n]*(?:bad gateway|service unavailable|gateway time-?out|internal server error)/i,
    { why: 'the remote service had a temporary failure.', fix: 'Retry in a minute; if it persists check the provider status page (`phm doctor` checks local model servers).' }],
  [/nothing (?:added )?to commit|no changes added to commit/i,
    { why: 'there are no changes to commit.', fix: 'Check what changed with `git status`; stage files with `git add <file>` first, then retry.' }],
  [/src refspec \S+ does not match any/i,
    { why: 'that branch has no commits yet, or its name is misspelled.', fix: 'List branches with `git branch -a`, make a commit if the branch is empty, then push again.' }],
  [/cannot lock ref|unable to update local ref|unable to resolve reference/i,
    { why: 'git has a stale or conflicting branch reference.', fix: 'Run `git fetch --all --prune` to clear stale refs, then retry.' }],
  [/No commits between|Validation Failed|\b(?:HTTP|status)[ :]+422\b/i,
    { why: 'GitHub rejected the request: the branch has no new commits, or a pull request already exists.', fix: 'Check with `git log --oneline origin/master..HEAD` and `gh pr list --head "$(git branch --show-current)"`, then retry.' }],
  [/Cannot find (?:module|package) '[^']+'/i,
    { why: 'an installed Phantom file or dependency is missing.', fix: 'Reinstall with `npm ci && npm run build` (source checkout) or `npm i -g @ashlr/phantom`.' }],
  // Not `phm daemon stop`: that sets the global kill switch, far wider than one lock.
  [/database is locked|SQLITE_BUSY/i, { why: 'the local database is locked by another Phantom process.', fix: 'Wait a few seconds and retry; `phm daemon status` shows whether the daemon is the one holding it.' }],
];

function explainMessage(message: string): Hint | null {
  for (const [re, hint] of MESSAGE_HINTS) {
    const match = re.exec(message);
    if (match) return typeof hint === 'function' ? hint(match) : hint;
  }
  return null;
}

/**
 * Verbs people type from other CLIs that Phantom spells differently. Checked
 * before the edit-distance suggestion, which would otherwise answer `kill`
 * with `phm skills`. Every target is a real command (test/cli-error-hints.test.ts
 * keeps them in step with the completions list).
 */
const VERB_REDIRECTS: Record<string, string> = {
  stop: 'To halt the loop use `phm daemon pause` (narrow, undo with `phm daemon resume`); to stop everything use `phm authority stop` (undo with `phm authority clear-stop`).',
  kill: 'To halt the loop use `phm daemon pause` (narrow, undo with `phm daemon resume`); to stop everything use `phm authority stop` (undo with `phm authority clear-stop`).',
  pause: 'Use `phm daemon pause` to halt autonomous dispatch; undo with `phm daemon resume`.',
  resume: 'Use `phm daemon resume` to lift a pause, or `phm run --resume <id>` to continue a saved run (`phm runs` lists them).',
  start: 'Use `phm daemon start --once --dry-run` to preview a tick, or `phm run "<goal>"` to start work.',
  retry: 'Continue a saved run with `phm run --resume <id>`; `phm runs` lists them.',
  rerun: 'Continue a saved run with `phm run --resume <id>`; `phm runs` lists them.',
  history: 'Past runs: `phm runs`. What the fleet did: `phm log --since 6h`.',
  logs: 'What the fleet did: `phm log --since 6h` (every event: `phm worklog`).',
  tail: 'What the fleet did: `phm log --since 6h` (every event: `phm worklog`).',
  cost: 'Spend and usage readings: `phm usage` or `phm spend`.',
  costs: 'Spend and usage readings: `phm usage` or `phm spend`.',
  model: 'List the model ids you can use with `phm router models`; local models are under `phm models`.',
  chat: 'Ask a one-off question with `phm ask "<question>"`.',
  approve: 'Decide a pending draft with `phm drafts approve <id>` (`phm drafts list` shows the ids); owner decisions are in `phm approvals`.',
  reject: 'Decline a pending draft with `phm drafts reject <id>` (`phm drafts list` shows the ids).',
  show: 'One run: `phm run show <id>` (`phm runs` lists them). One draft: `phm drafts show <id>`.',
  inspect: 'One run: `phm run show <id>` (`phm runs` lists them). One draft: `phm drafts show <id>`.',
  view: 'One run: `phm run show <id>` (`phm runs` lists them). One draft: `phm drafts show <id>`.',
  list: 'List your projects with `phm ls`, saved runs with `phm runs`, drafts with `phm drafts list`.',
  diff: 'Phantom has no diff verb: use `git diff` in the repo. `phm prs` lists open pull requests.',
  review: 'Review pending decisions with `phm approvals`, or open pull requests with `phm prs`.',
  login: 'Phantom has no login. Provider keys come from environment variables; `phm doctor` shows what is configured.',
  signin: 'Phantom has no login. Provider keys come from environment variables; `phm doctor` shows what is configured.',
  logout: 'Phantom has no login to leave. Provider keys live in your shell environment; unset the variable to stop using one (`phm doctor` shows what is set).',
  whoami: 'Phantom has no account. `phm doctor` shows the providers and settings this machine uses.',
  restart: 'Phantom has no restart verb: pause with `phm daemon pause`, then lift it with `phm daemon resume`; `phm daemon status` shows the result.',
  cancel: 'Halt autonomous dispatch with `phm daemon pause` (undo with `phm daemon resume`); `phm runs` lists saved runs.',
  abort: 'Halt autonomous dispatch with `phm daemon pause` (undo with `phm daemon resume`); `phm runs` lists saved runs.',
  remove: 'Nothing is removed by a bare verb. Stale job worktrees: `phm worktrees prune --dry-run`; a draft: `phm drafts reject <id>`.',
  delete: 'Nothing is removed by a bare verb. Stale job worktrees: `phm worktrees prune --dry-run`; a draft: `phm drafts reject <id>`.',
  rm: 'Nothing is removed by a bare verb. Stale job worktrees: `phm worktrees prune --dry-run`; a draft: `phm drafts reject <id>`.',
};

/** What to run instead of an unknown top-level verb, or null when it is just a typo. */
export function unknownCommandRedirect(cmd: string): string | null {
  return Object.hasOwn(VERB_REDIRECTS, cmd) ? VERB_REDIRECTS[cmd]! : null;
}

/**
 * `phm daemon start` refuses with a machine-readable code. Say what it means
 * and the command that gets past it. Codes this table does not know still
 * get the generic readiness check. Never loosens the refusal itself.
 */
export function explainDaemonRefusal(code: string): { why: string; fix: string } {
  const doctor = 'Run `phm daemon doctor` to see what the daemon is waiting on.';
  if (code === 'activation-permit-cannot-authorize-requested-start-shape') {
    return { why: 'a live start is only authorised for a single plain tick; `--drain` and `--limit` cannot be authorised.',
      fix: 'Preview with `phm daemon start --once --dry-run`, or drop `--drain`/`--limit` and use `phm daemon start --once`.' };
  }
  if (code === 'no-trusted-activation-roots' || code === 'permit-key-not-trusted' || code === 'invalid-trust-root-set') {
    return { why: 'this build has no trusted key that can authorise a live daemon start.',
      fix: 'Preview with `phm daemon start --once --dry-run`; for a resident daemon use `phm authority resident status`.' };
  }
  if (code === 'kill-switch-is-on') {
    return { why: 'the global Stop (`~/.ashlr/KILL`) is engaged.', fix: 'Check why it was set, then clear it with `phm authority clear-stop`.' };
  }
  if (code === 'daemon-reentrancy-guard') {
    return { why: 'this shell is already inside a daemon or swarm run (ASHLR_IN_DAEMON or ASHLR_IN_SWARM is set).', fix: 'Open a fresh terminal, or run `unset ASHLR_IN_DAEMON ASHLR_IN_SWARM`, then retry.' };
  }
  if (code === 'daemon-singleton-lock-busy' || code === 'persisted-resident-owner-not-stale') {
    return { why: 'another daemon already holds the lock for this home folder.', fix: 'See who with `phm daemon status`; if it is dead, `phm daemon doctor --clear-stale`.' };
  }
  if (code === 'permit-expired') {
    return { why: 'the activation permit has expired.', fix: `Ask the owner for a fresh permit. ${doctor}` };
  }
  if (code === 'activation-permit-v1-unsupported-on-windows') {
    return { why: 'permit-based activation is not available on Windows.', fix: 'Preview with `phm daemon start --once --dry-run`, or run the daemon on macOS or Linux.' };
  }
  if (code === 'standing-runtime-unavailable' || code === 'standing-lane-unavailable') {
    return { why: 'the standing grant could not be opened or its fleet mirrors installed.', fix: 'Check it with `phm authority resident status`, then retry.' };
  }
  if (code.startsWith('daemon-state-') || code === 'stale-resident-state-recovery-failed') {
    return { why: 'the daemon state file is unreadable or stale.', fix: 'Run `phm daemon doctor --clear-stale`, then retry.' };
  }
  if (code === 'guard-health-degraded') {
    return { why: 'a safety guard reports degraded health, so a live start is refused.', fix: doctor };
  }
  return { why: `the start was refused (${code}).`, fix: doctor };
}

/**
 * The one-line usage error for the first option `command` does not accept, or
 * `null` when every option is accepted. Names the token, suggests the closest
 * accepted option for a typo (`--jsn` -> `--json`) and points at `--help`, so
 * a mistyped flag is refused before the verb does any work instead of being
 * silently ignored. Callers answer `--help` first.
 */
export function unknownOptionError(command: string, args: readonly string[], allowed: AllowedOptions): string | null {
  const bad = rejectUnknownOptions(args, allowed);
  if (!bad) return null;
  const near = bad.kind === 'unknown' ? didYouMean(bad.token, [...(allowed.flags ?? []), ...(allowed.values ?? [])]) : null;
  return `${bad.message}${near ? ` (did you mean ${near}?)` : ''}. Run \`phm ${command} --help\` to see supported options.`;
}

/** `--flag` names in a usage text; a following `<x>`, `N`/`DIR`-style word or number marks it as taking a value. */
const USAGE_OPTION = /(?<![\w-])(--[a-z][\w-]*)(?:[ =](<[^>]*>|[A-Z][A-Z0-9_]*\b|\d[\w.]*))?/g;
const SHELL_SAFE = /^[\w./:@,=+-]+$/;

function quoteToken(token: string): string {
  return `"${token.length > 60 ? `${token.slice(0, 57)}...` : token}"`;
}

/**
 * Say what was wrong with a verb's arguments, read against the usage text the
 * verb prints anyway, so the reason cannot drift from the documented forms.
 * In order: an option the usage never names (with the nearest one it does
 * name), a value option at the end with no value, an option given twice, a
 * first word the usage never mentions (with the nearest subcommand), and
 * otherwise a plain "these arguments match no form". A word that appears
 * anywhere in the usage is never called unknown, so free positionals (ids,
 * goals) are not misreported. When a typo has one clear correction the line
 * ends with the corrected command; otherwise it points at `--help`.
 */
export function usageRefusalReason(command: string, args: readonly string[], usage: string): string {
  const named = new Set<string>(), takesValue = new Map<string, string>();
  for (const m of usage.matchAll(USAGE_OPTION)) {
    named.add(m[1]!);
    if (m[2] && !takesValue.has(m[1]!)) takesValue.set(m[1]!, m[2]);
  }
  const help = `Run \`phm ${command} --help\` for the accepted forms.`;
  const corrected = (index: number, replacement: string): string =>
    args.every(arg => SHELL_SAFE.test(arg))
      ? `Run \`phm ${command} ${args.map((arg, i) => (i === index ? replacement : arg)).join(' ')}\`.`
      : help;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') break;
    if (!looksLikeOptionToken(token)) continue;
    const name = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (!named.has(name) && name.startsWith('--')) {
      const near = didYouMean(name, [...named]);
      return `unknown option ${quoteToken(name)}${near ? ` (did you mean ${near}?)` : ''}. ${near ? corrected(i, token.replace(name, near)) : help}`;
    }
    if (takesValue.has(name) && !token.includes('=')) {
      if (i + 1 >= args.length) return `option ${name} needs a value, as in \`${name} ${takesValue.get(name)}\`. ${help}`;
      i++;
    }
    if (seen.has(name)) return `option ${name} was given more than once. ${help}`;
    seen.add(name);
  }
  const first = args[0];
  if (first !== undefined && !looksLikeOptionToken(first) && !new RegExp(`(?<![\\w-])${escapeRegExp(first)}(?![\\w-])`).test(usage)) {
    const verbs = usageSubcommands(command, usage);
    const near = verbs.length ? didYouMean(first, verbs) : null;
    const lead = verbs.length ? `unknown subcommand ${quoteToken(first)}` : `unexpected argument ${quoteToken(first)}`;
    return `${lead}${near ? ` (did you mean ${near}?)` : ''}. ${near ? corrected(0, near) : help}`;
  }
  if (args.length === 0) {
    const verbs = usageSubcommands(command, usage);
    if (verbs.length === 1) return `\`phm ${command}\` needs a subcommand. Run \`phm ${command} ${verbs[0]}\`.`;
    if (verbs.length > 1) return `\`phm ${command}\` needs a subcommand: one of ${verbs.join(', ')}. ${help}`;
    return `\`phm ${command}\` needs more arguments. ${help}`;
  }
  return `these arguments match none of the forms below: ${args.map(quoteToken).join(' ')}. ${help}`;
}

/** The subcommands a usage text shows after `phm <command>`, as `phm x verb` or `phm x <a|b|c>`. */
function usageSubcommands(command: string, usage: string): string[] {
  const verbs = new Set<string>();
  for (const m of usage.matchAll(new RegExp(`(?:phm|ashlr) ${escapeRegExp(command)} (?:([a-z][\\w-]*)|<([a-z][\\w|-]*\\|[\\w|-]*)>)`, 'g'))) {
    for (const verb of m[1] ? [m[1]] : m[2]!.split('|')) if (verb) verbs.add(verb);
  }
  return [...verbs];
}

/** An option token, but not a negative number such as `-5`. */
function looksLikeOptionToken(token: string): boolean {
  return looksLikeOption(token) && !/^-\d/.test(token);
}

/**
 * Refuse a verb's arguments on stderr: an `error:` line naming what was wrong
 * (from `usageRefusalReason`, or `reason` when the verb already knows it),
 * then the verb's usage. Returns the usage exit code, 2, so a call site reads
 * `return refuseUsage('pools', args, POOLS_USAGE);`. `write` replaces
 * stderr for verbs that take an injected error writer.
 */
export function refuseUsage(
  command: string, args: readonly string[], usage: string,
  { reason, write }: { reason?: string; write?: (text: string) => void } = {},
): 2 {
  const line = scrubSecrets(reason ?? usageRefusalReason(command, args, usage));
  if (write) { write(`error: ${line}`); write(usage); return 2; }
  reportCliError(line);
  console.error(usage);
  return 2;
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

export function reportCliError(message: string, error?: unknown): void {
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

/**
 * The message for a command that failed in a catch-all handler: what failed
 * and the underlying error, then a `Fix:` line (the recognised system cause
 * from `explainSystemError` wins over the command's own `fix`, and none is
 * added when the error already names a `phm` command), then the `--debug`
 * rerun that prints the stack, which stays off by default.
 */
export function commandFailureMessage(what: string, error: unknown, fix: string, debugCommand: string): string {
  const detail = cliErrorMessage(error);
  const guided = /\nFix: /.test(detail) || /`(?:phm|ashlr) /.test(detail);
  return `${what}: ${detail}${guided ? '' : `\nFix: ${fix}`}\nFor a stack trace, rerun with \`phm --debug ${debugCommand}\`.`;
}
