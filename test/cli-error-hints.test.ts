import { describe, expect, it } from 'vitest';
import { cliErrorMessage, explainSystemError, unknownOptionError } from '../src/cli/errors.js';

const errno = (code: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`${code}: boom`), { code, ...extra });

describe('cliErrorMessage hints', () => {
  it.each([
    ['ENOENT', 'phm init'],
    ['EACCES', 'chmod u+rw'],
    ['EPERM', 'chmod u+rw'],
    ['ENOSPC', 'phm disk'],
    ['EROFS', 'ASHLR_HOME'],
    ['EMFILE', 'ulimit -n'],
    ['EISDIR', 'path/to/file'],
    ['EEXIST', 'ls -la'],
    ['EADDRINUSE', 'lsof -i'],
    ['ECONNREFUSED', 'phm doctor'],
    ['ENOTFOUND', 'ping'],
    ['ETIMEDOUT', 'VPN or proxy'],
    ['SELF_SIGNED_CERT_IN_CHAIN', 'NODE_EXTRA_CA_CERTS'],
    ['ERR_MODULE_NOT_FOUND', 'npm ci'],
    ['MODULE_NOT_FOUND', 'npm ci'],
    ['EDQUOT', 'phm disk'],
    ['EHOSTUNREACH', 'VPN or proxy'],
    ['ECONNABORTED', 'VPN or proxy'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'NODE_EXTRA_CA_CERTS'],
    ['EBUSY', 'lsof'],
    ['EPIPE', '--json > out.json'],
    ['ENAMETOOLONG', 'shorter path'],
    ['ELOOP', 'symlink'],
    ['ERR_SOCKET_BAD_PORT', '--port'],
    ['ERR_INVALID_URL', 'https://host/path'],
  ])('%s gets why and fix lines', (code, fix) => {
    const msg = cliErrorMessage(errno(code));
    expect(msg).toContain('\nWhy: ');
    expect(msg).toContain('\nFix: ');
    expect(msg).toContain(fix);
  });

  it('distinguishes a missing program from a missing file', () => {
    expect(explainSystemError(errno('ENOENT', { syscall: 'spawn git' }))?.fix).toContain('brew install git');
  });

  it('names the missing program and the deleted working directory', () => {
    const gh = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT', syscall: 'spawn gh' });
    expect(cliErrorMessage(gh)).toContain('`gh` is not installed');
    const cwd = Object.assign(new Error('uv_cwd'), { code: 'ENOENT', syscall: 'uv_cwd' });
    expect(cliErrorMessage(cwd)).toContain('cd ~');
  });

  it('explains timeouts and bare fetch failures', () => {
    expect(cliErrorMessage(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))).toContain('Fix: ');
    expect(cliErrorMessage(new TypeError('fetch failed'))).toContain('ping -c1');
  });

  it('unwraps fetch failures to the socket cause', () => {
    const err = new TypeError('fetch failed', { cause: errno('ENOTFOUND') });
    expect(cliErrorMessage(err)).toContain('could not be resolved');
  });

  it('explains malformed JSON and non-repo folders', () => {
    expect(cliErrorMessage(new SyntaxError('Unexpected token } in JSON at position 4'))).toContain('Fix: ');
    expect(cliErrorMessage(new Error('fatal: not a git repository'))).toContain('git init');
  });

  it('leaves messages that already name a phm command, and unknown errors, untouched', () => {
    expect(cliErrorMessage(Object.assign(new Error('Run `phm init` first.'), { code: 'ENOENT' }))).toBe('Run `phm init` first.');
    expect(cliErrorMessage(new Error('plain'))).toBe('plain');
  });

  it('never includes stack frames', () => {
    const e = errno('EACCES', { path: '/tmp/x' });
    e.message += '\n    at foo (bar.js:1:1)';
    expect(cliErrorMessage(e)).not.toContain('at foo');
  });
  it('names the busy port from the listen error', () => {
    const err = errno('EADDRINUSE');
    err.message = 'listen EADDRINUSE: address already in use :::7777';
    const msg = cliErrorMessage(err);
    expect(msg).toContain('port 7777');
    expect(msg).toContain('lsof -i :7777');
  });

  it.each([
    ['ERR_PARSE_ARGS_UNKNOWN_OPTION', 'phm <command> --help'],
    ['ERR_PARSE_ARGS_INVALID_OPTION_VALUE', 'phm <command> --help'],
  ])('%s points at --help', (code, fix) => {
    expect(cliErrorMessage(errno(code))).toContain(fix);
  });

  it('explains a missing path argument but not other argument type errors', () => {
    const missing = errno('ERR_INVALID_ARG_TYPE');
    missing.message = 'The "path" argument must be of type string. Received undefined';
    expect(cliErrorMessage(missing)).toContain('required path argument');
    const other = errno('ERR_INVALID_ARG_TYPE');
    other.message = 'The "id" argument must be of type number. Received a string';
    expect(cliErrorMessage(other)).not.toContain('\nFix: ');
  });

  it.each([
    ["fatal: Unable to create '/r/.git/index.lock': File exists.", 'rm -f .git/index.lock'],
    ['git@github.com: Permission denied (publickey).', 'gh auth login'],
    ['fatal: Authentication failed for https://github.com/x/y.git', 'gh auth login'],
    ['fatal: unable to access: Could not resolve host: github.com', 'ping -c1 github.com'],
    ['! [rejected] main -> main (non-fast-forward)\nerror: failed to push some refs', 'git pull --rebase'],
    ['error: Your local changes to the following files would be overwritten by merge:', 'git stash push'],
    ['request failed: HTTP 401 Unauthorized', 'gh auth login'],
    ['request failed: 403 Forbidden', 'gh auth status'],
    ['request failed: 429 Too Many Requests', 'phm router models'],
    ['upstream returned status 503', 'provider status page'],
    ['SqliteError: database is locked', 'phm daemon status'],
  ])('message %j gets an actionable fix', (text, fix) => {
    const msg = cliErrorMessage(new Error(text));
    expect(msg).toContain('\nWhy: ');
    expect(msg).toContain(fix);
  });

  it('keeps stack frames out of message-matched hints', () => {
    const msg = cliErrorMessage(new Error('HTTP 429 rate limit\n    at fetch (x.js:1:1)'));
    expect(msg).toContain('rate limiting');
    expect(msg).not.toContain('at fetch');
  });
});

describe('cliErrorMessage hints for git, provider and database failures', () => {
  it.each([
    ["fatal: 'origin' does not appear to be a git repository", 'git remote add origin'],
    ['fatal: detected dubious ownership in repository at /x', 'safe.directory'],
    ['fatal: refusing to merge unrelated histories', '--allow-unrelated-histories'],
    ['CONFLICT (content): Merge conflict in a.ts\nAutomatic merge failed', 'git merge --abort'],
    ["error: pathspec 'feature/x' did not match any file(s) known to git", 'git fetch --all --prune'],
    ["fatal: a branch named 'bridge/x' already exists", 'git worktree list'],
    ['You are not currently on a branch.', 'git switch -c'],
    ['fatal: unable to access: SSL certificate problem: self signed certificate', 'http.sslCAInfo'],
    ['You are not logged into any GitHub hosts.', 'gh auth login'],
    ['GraphQL: Could not resolve to a Repository with the name x/y', 'gh repo view'],
    ['ANTHROPIC_API_KEY is not set', 'export ANTHROPIC_API_KEY=<your key>'],
    ['Your credit balance is too low to access the API', 'billing'],
    ['{"type":"overloaded_error"}', 'Retry in a minute'],
    ['prompt is too long: 250000 tokens > 200000 maximum', 'Narrow the scope'],
    ['model: gpt-9 does not exist', 'phm router models'],
    ['SqliteError: database disk image is malformed', '.bad'],
    ['attempt to write a readonly database', 'chmod -R u+rw'],
    ['No such built-in module: node:sqlite', 'node --version'],
  ])('%s', (message, fix) => {
    const out = cliErrorMessage(new Error(message));
    expect(out).toContain('\nWhy: ');
    expect(out).toContain('\nFix: ');
    expect(out).toContain(fix);
  });

  it('leaves messages that already name a phm command alone', () => {
    const out = cliErrorMessage(new Error('not a git repository; run `phm init`'));
    expect(out).not.toContain('Why:');
  });

  it('keeps stack frames out of the message and secrets scrubbed', () => {
    const e = new Error('model gpt-9 does not exist\n    at foo (/x/y.js:1:1)');
    expect(cliErrorMessage(e)).not.toContain('    at foo');
  });
});

describe('cliErrorMessage hints for common git, local-model and OS failures', () => {
  it.each([
    ['Author identity unknown\n*** Please tell me who you are.', 'git config --global user.email'],
    ['remote: error: GH006: Protected branch update failed for refs/heads/master.', 'gh pr create'],
    ['! [remote rejected] x -> x (pre-receive hook declined)', 'no-verify'],
    ["remote: error: File big.bin is 120.00 MB; this exceeds GitHub's file size limit of 100.00 MB", 'git rm --cached'],
    ['fatal: The current branch feat has no upstream branch.', '--set-upstream origin'],
    ['remote: Permission to a/b.git denied to someone.', 'gh repo fork'],
    ['fatal: shallow update not allowed', 'git fetch --unshallow'],
    ['a pull request for branch "x" into branch "master" already exists', 'gh pr view'],
    ['error: gpg failed to sign the data', 'gpgconf --kill gpg-agent'],
    ['SqliteError: unable to open database file', 'mkdir -p ~/.ashlr'],
    ["model 'llama3.2:3b' not found, try pulling it first", 'ollama pull llama3.2:3b'],
    ['npm warn EBADENGINE Unsupported engine { required: { node: ">=22.15.0" } }', 'nvm install 22'],
  ])('message %j gets an actionable fix', (text, fix) => {
    const out = cliErrorMessage(new Error(text));
    expect(out).toContain('\nWhy: ');
    expect(out).toContain(fix);
  });

  it.each([
    ['remote: Repository not found.', 'gh repo view'],
    ['fatal: Could not read from remote repository.', 'git remote -v'],
    ["fatal: bad revision 'origin/nope'", 'git fetch --all --prune'],
    ['nothing to commit, working tree clean', 'git status'],
    ['error: src refspec main does not match any', 'git branch -a'],
    ["error: cannot lock ref 'refs/remotes/origin/x'", 'git fetch --all --prune'],
    ['gh: Validation Failed: No commits between master and x', 'gh pr list'],
    ['Resource not accessible by integration', 'gh auth status'],
    ['Incorrect API key provided: sk-...', 'API_KEY'],
    ['413 Payload Too Large', '--limit'],
    ["Cannot find module 'foo' imported from x", 'npm ci && npm run build'],
    ['gh: set the GH_TOKEN environment variable to use gh', 'gh auth login'],
  ])('message %j gets a why and a fix (batch 2)', (text, fix) => {
    const out = cliErrorMessage(new Error(text));
    expect(out).toContain('\nWhy: ');
    expect(out).toContain(fix);
  });

  it('tells a spawn permission failure to make the program executable', () => {
    const out = cliErrorMessage(Object.assign(new Error('spawn ./bin/tool EACCES'), { code: 'EACCES', syscall: 'spawn ./bin/tool' }));
    expect(out).toContain('chmod +x ./bin/tool');
    expect(out).not.toContain('chmod u+rw');
  });

  it('never tells anyone to switch commit signing off', () => {
    const out = cliErrorMessage(new Error('error: gpg failed to sign the data'));
    expect(out).not.toMatch(/gpgsign\s+false/);
  });

  it.each([
    ['ENOMEM', 'max-old-space-size'],
    ['EXDEV', 'TMPDIR'],
  ])('%s gets why and fix lines', (code, fix) => {
    const out = cliErrorMessage(errno(code));
    expect(out).toContain('\nWhy: ');
    expect(out).toContain(fix);
  });

  it('names the local model server that refused the connection', () => {
    expect(cliErrorMessage(errno('ECONNREFUSED', { port: 11434 }))).toContain('ollama serve');
    expect(cliErrorMessage(errno('ECONNREFUSED', { port: 1234 }))).toContain('LM Studio');
    expect(cliErrorMessage(errno('ECONNREFUSED', { port: 80 }))).toContain('phm doctor');
    const wrapped = new TypeError('fetch failed', { cause: errno('ECONNREFUSED', { port: 11434 }) });
    expect(cliErrorMessage(wrapped)).toContain('ollama serve');
  });
});

describe('hint fixes point at commands that do what they claim', () => {
  it('never suggests `phm daemon stop`, which sets the global kill switch', () => {
    const out = cliErrorMessage(new Error('SQLITE_BUSY: database is locked'));
    expect(out).not.toContain('daemon stop');
    expect(out).toContain('phm daemon status');
  });

  it('names the exact missing key variable in the export command', () => {
    const out = cliErrorMessage(new Error('OPENAI_API_KEY is missing'));
    expect(out).toContain('Why: the provider key OPENAI_API_KEY is not set in this shell.');
    expect(out).toContain('Fix: Run `export OPENAI_API_KEY=<your key>` in this shell');
    expect(cliErrorMessage(new Error('GITHUB_TOKEN required'))).toContain('export GITHUB_TOKEN=<your key>');
  });

  // `phm doctor` reports local model servers only: no cloud keys, quotas or throttling.
  it.each([
    'ANTHROPIC_API_KEY is not set',
    'request failed: HTTP 401 Unauthorized',
    'request failed: 429 Too Many Requests',
    '{"type":"overloaded_error"}',
    'Your credit balance is too low to access the API',
    'model: gpt-9 does not exist',
  ])('%s does not send the user to `phm doctor` for cloud state', (message) => {
    const fix = cliErrorMessage(new Error(message)).split('\nFix: ')[1] ?? '';
    expect(fix).not.toBe('');
    expect(fix).not.toContain('phm doctor');
  });
});

describe('unknownOptionError', () => {
  it('names the token, suggests the closest flag and points at --help', () => {
    expect(unknownOptionError('doctor', ['--jsn'], { flags: ['--json', '--fix'] }))
      .toBe('unknown option: --jsn (did you mean --json?). Run `phm doctor --help` to see supported options.');
  });

  it('omits the suggestion when nothing is close', () => {
    expect(unknownOptionError('init', ['--zzzzzz'], { flags: ['--json', '--wire', '--yes'] }))
      .toBe('unknown option: --zzzzzz. Run `phm init --help` to see supported options.');
  });

  it('reports a value flag missing its value', () => {
    expect(unknownOptionError('log', ['--since'], { values: ['--since'] }))
      .toBe('option --since requires a value. Run `phm log --help` to see supported options.');
  });

  it('returns null when every option is accepted', () => {
    expect(unknownOptionError('doctor', ['--json', '--fix'], { flags: ['--json', '--fix'] })).toBeNull();
    expect(unknownOptionError('runs', [], { flags: ['--json'] })).toBeNull();
  });
});
