import { dispatchedCommands } from './helpers/cli-command-table.js';
/**
 * Regression guard: `phm <cmd> [verb] --help` and `-h` print usage and do
 * nothing else.
 *
 * On master several commands executed instead of explaining themselves:
 * `fleet pause --help` engaged the kill switch, `gh pr create --help` opened a
 * real PR, `worker setup --help` ran setup. Those instances were fixed one by
 * one; this file guards the whole bug class.
 *
 * Cases are enumerated from the CLI's own registry, never from a list kept
 * here: the test asks the CLI for `completions bash` (generated from
 * TOP_LEVEL_COMMANDS and the per-command verb table in src/cli/completions.ts,
 * which test/cli-registry-drift.test.ts keeps in sync with the dispatcher) and
 * parses the top-level commands, every first-position verb and the
 * third-position verb table. A new command or verb is covered as soon as it is
 * completable. Flag-shaped completion words and the `help` verb (itself a help
 * alias) are not verbs and are skipped.
 *
 * Every case runs in its own spawned CLI process, so the isolation is real:
 *   - a fresh sandbox HOME / ASHLR_HOME / XDG_* tree (an initialized home: the
 *     default config.json is bootstrapped once, so a `--help` that rewrites it
 *     is still caught) and a fresh cwd that is a git checkout with a GitHub
 *     origin, so a command that would act really reaches its git/gh calls;
 *   - both trees must be byte-identical afterwards;
 *   - a minimal environment: no GH/GitHub/provider tokens, HTTP(S)_PROXY and
 *     ALL_PROXY pointed at a closed localhost port (NODE_USE_ENV_PROXY=1);
 *   - PATH starts with `gh`, `git` and `curl` shims that record any call and
 *     fail; a recorded call is a side effect;
 *   - a `--import` preload in the child records every TCP connect (and
 *     redirects it to the closed port, so nothing leaves the machine) and every
 *     child_process call (gh/git/curl are routed to the shims even by absolute
 *     path, anything else to an inert stub that exits 97, so a misbehaving
 *     command cannot touch the developer's real services). Any record is a side
 *     effect.
 *
 * Contract per case: exit 0, usage text on stdout or stderr, no side effect.
 *
 * HELP_STRICT_REFUSALS is the documented allow-list of commands whose argument
 * grammar is intentionally strict: they answer `--help` with their usage and
 * exit 2. They must still show usage and have no side effect.
 *
 * KNOWN_HELP_ACTS listed cases that still did not honor `--help` even with the
 * help-safety fixes merged. Every entry has since been fixed - the list is
 * empty and the full contract now holds for every enumerated case. If a
 * regression must be pinned temporarily, re-add an entry here (it will be
 * asserted to STILL violate the contract, so the list can only shrink);
 * KNOWN_HELP_SIDE_EFFECTS pins the subset whose `--help` writes, spawns or
 * connects.
 *
 * Speed: the cases run concurrently from one beforeAll. CI builds dist/ before
 * the hermetic tests, so the compiled entry is used when every src module has
 * an up-to-date dist/ counterpart (~45s for ~750 cases on 4-core CI; a slower
 * spawn-heavy local box can take several minutes - each case is a real node
 * spawn plus template-copy and snapshot work on the shared event loop, so the
 * beforeAll budget below is generous rather than tuned to the fastest host).
 * Otherwise (a local edit without a rebuild) the source entry runs through tsx,
 * which is correct but about three times slower.
 *
 * POSIX only: the PATH shims are shell scripts.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const IS_WINDOWS = process.platform === 'win32';
const FLAGS = ['--help', '-h'] as const;

// ---------------------------------------------------------------------------
// Documented exceptions
// ---------------------------------------------------------------------------
// Keys are the argv without the flag (applies to both `--help` and `-h`) or the
// full argv (applies to that flag only).

const STRICT_VERB_PARSER = 'its option parser turns every unrecognized flag, --help included, into a usage error: full usage on stderr, exit 2, before any store, provider or network access';

/** Intentionally strict: exit 2 with usage, no side effects (still asserted). */
const HELP_STRICT_REFUSALS: Record<string, string> = {
  improve: '`improve` only has the `propose` verb; anything else prints its Usage line and exits 2 (src/cli/improve.ts)',
  'desktop install': 'release installer with an exact grammar; an unrecognized token is a usage error before any download or stage',
  'desktop-update inspect': 'release updater with an exact grammar; an unrecognized token is a usage error before any stage is read',
  'desktop-update prepare': 'release updater with an exact grammar; an unrecognized token is a usage error before any stage is prepared',
  'desktop-update apply': 'release updater with an exact grammar; an unrecognized token is a usage error before any stage is applied',
  'fleet automerge-canary prepare-shadow': 'auto-merge canary custody verbs accept only their exact flags; anything else prints the canary usage and exits 2',
  'fleet automerge-canary activate-shadow': 'auto-merge canary custody verbs accept only their exact flags; anything else prints the canary usage and exits 2',
  'fleet automerge-canary status': 'auto-merge canary custody verbs accept only their exact flags; anything else prints the canary usage and exits 2',
  'fleet automerge-canary halt': 'auto-merge canary custody verbs accept only their exact flags; anything else prints the canary usage and exits 2',
  'fleet automerge-canary reconcile': 'auto-merge canary custody verbs accept only their exact flags; anything else prints the canary usage and exits 2',
  skills: '`skills` only has the `list` and `audit` verbs; anything else prints its Usage and exits 2',
  'skills list': '`list` is read-only but takes an exact grammar; a help flag is refused with the Usage and exit 2 before the corpus is read',
  'skills audit': 'audit requires <pack-path>; a flag is refused with its Usage before any pack is read',
  'local-runtime status': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime start': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime stop': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime restart': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime reshape': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime install': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime uninstall': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime logs': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime resolve-model': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'local-runtime missing-model-guard': `parseFlags in src/cli/local-runtime.ts: ${STRICT_VERB_PARSER}`,
  'openai-agents sessions': `read-only inventory with an exact option grammar: ${STRICT_VERB_PARSER}`,
  'openai-agents inspect': `read-only inventory with an exact option grammar: ${STRICT_VERB_PARSER}`,
  'openai-agents turns': `read-only inventory with an exact option grammar: ${STRICT_VERB_PARSER}`,
  'config set editor --help': '`config set` refuses a help flag in either operand with its usage line (exit 2) instead of storing it',
  'app update': 'src/cli/app.ts accepts only `update status [--json]`; anything else prints the usage line and exits 2 before the stage is inspected',
  'app status': 'same exact grammar as `app update` (src/cli/app.ts); anything else prints the usage line and exits 2',
  'fleet session': 'src/cli/fleet-session.ts requires `<job> --json` with an exact flag grammar; anything else prints its usage line and exits 2',
  'signals': '`signals` accepts only --json (src/cli/signals.ts); anything else prints the usage line and exits 2 before signals are read',
  'channels add': `rejectUnknownOptions in src/cli/args.ts: ${STRICT_VERB_PARSER}`,
  'channels status': `rejectUnknownOptions in src/cli/args.ts: ${STRICT_VERB_PARSER}`,
  'route': '`route` only has the `explain` verb and accepts only --json (src/cli/route.ts); anything else prints the usage line and exits 2',
  'owner-live': 'the owner-live dispatcher requires one of its status|enable|disable verbs before any flag is accepted (src/cli/index.ts); a bare help flag prints the usage line and exits 2',
  'radar list': 'radar verbs take an exact grammar of only --json (src/cli/radar.ts); anything else prints the usage block and exits 2 before sources load',
  'radar run': 'radar verbs take an exact grammar of only --json (src/cli/radar.ts); anything else prints the usage block and exits 2 before any fetch',
  'radar diff': 'radar verbs take an exact grammar of only --json (src/cli/radar.ts); anything else prints the usage block and exits 2 before snapshots are read',
  'capacity publish': '`publish` accepts only --json (src/cli/capacity.ts); anything else prints the usage line and exits 2 before the publisher is built',
  'library show': '`show` takes exactly one library id; a help flag lands in the id slot and is refused with usage on stderr, exit 2, before any store read (src/cli/library.ts)',
  'library list': '`list` accepts only --json; any other token is refused with usage on stderr, exit 2, before files are read (src/cli/library.ts)',
  'publish resume': 'parseArgs strict grammar; a help flag after the verb is an unknown option, so usage prints on stderr and exits 2 before any gh call (src/cli/publish.ts)',
  'publish orphans': 'same strict parseArgs grammar as `publish resume` (src/cli/publish.ts); usage on stderr, exit 2, before any gh call',
  'publish sweep': 'same strict parseArgs grammar as `publish resume` (src/cli/publish.ts); usage on stderr, exit 2, before any run is read',
  'owner-live': 'the dispatcher requires a status|enable|disable verb; `phm owner-live --help` matches none and prints usage on stderr, exit 2, before any channel work (src/cli/index.ts)',
  'resources autopilot': 'exact flag grammar (--json/--input/--root/--overrides); a help flag is refused with usage on stderr, exit 2, before any file read (src/cli/resource-autopilot.ts)',
};

/**
 * Cases that still act on `--help` (or treat the flag as an operand) instead
 * of printing usage. Asserted to STILL violate the contract; delete an entry
 * when its command is fixed. Value: what it does. Currently empty - every
 * enumerated command and verb honors `--help` / `-h`.
 */
const KNOWN_HELP_ACTS: Record<string, string> = {};

/** Subset of KNOWN_HELP_ACTS whose `--help` still writes, spawns or connects. Value: the effect. */
const KNOWN_HELP_SIDE_EFFECTS: Record<string, string> = {};

/**
 * Deeper verbs the registry cannot enumerate (completion stops at the first
 * verb). Pinned because they were real incidents, not to replace enumeration.
 */
const PINNED_NESTED: string[][] = [['gh', 'pr', 'create']];

/**
 * Full argv with the help flag after operands or other flags, which the
 * `<cmd> [verb] <flag>` enumeration never produces. Each one used to act:
 * deploy, self-update, start a run, write the genome, scaffold or enable a
 * plugin, launch a playbook session or open an editor, or rewrite the config.
 */
const PINNED_ARGV: string[][] = [
  ['ship', '--deploy', 'gh', '--confirm', '--help'],
  ['ship', '--json', '-h'],
  ['update', '--yes', '--help'],
  ['upgrade', '--json', '-h'],
  ['run', '--json', '-h'],
  ['run', '--allow-cloud', '--help'],
  ['learn', '--json', '-h'],
  ['genome', 'learn', '--json', '-h'],
  ['recall', '--json', '-h'],
  ['plugins', 'init', 'zz-plugin', '--help'],
  ['plugins', 'init', '--help', 'zz-plugin'],
  ['plugins', 'enable', 'zz-plugin', '--yes', '-h'],
  ['playbook', 'run', 'add-tests-for-module', '-h'],
  ['playbook', 'new', 'zz-playbook', '-h'],
  ['playbook', 'edit', 'add-tests-for-module', '--help'],
  ['config', 'set', 'editor', '--help'],
  ['website', 'pause', 'zz-operand', '--help'],
  // Third-position verbs completion does not enumerate: the agents mesh
  // status documented in AGENT-BUS.md, and a help flag after a value option.
  ['agents', 'mesh', 'status', '--help'],
  ['agents', 'mesh', 'status', '-h'],
  ['queue', 'yield', '--since', '24h', '--help'],
];

// ---------------------------------------------------------------------------
// CLI entry: fresh dist/ when available, otherwise the source through tsx
// ---------------------------------------------------------------------------

function distIsFresh(): boolean {
  if (!existsSync(join(ROOT, 'dist', 'cli', 'index.js'))) return false;
  const srcRoot = join(ROOT, 'src');
  const skip = new Set([join(srcRoot, 'raycast'), join(srcRoot, 'web-ui')]); // excluded by tsconfig.json
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(full) && !walk(full)) return false;
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        const built = join(ROOT, 'dist', relative(srcRoot, full)).replace(/\.ts$/, '.js');
        if (!existsSync(built) || statSync(built).mtimeMs < statSync(full).mtimeMs) return false;
      }
    }
    return true;
  };
  return walk(srcRoot);
}

const USE_DIST = !IS_WINDOWS && distIsFresh();
const ENTRY_ARGS: string[] = USE_DIST
  ? [join(ROOT, 'dist', 'cli', 'index.js')]
  : ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, join(ROOT, 'src', 'cli', 'index.ts')];

// ---------------------------------------------------------------------------
// Enumeration from the CLI's own completion registry
// ---------------------------------------------------------------------------

interface HelpCase { key: string; base: string; argv: string[]; cmd: string }

function enumerate(): { cases: HelpCase[]; verbs: Map<string, string[]> } {
  const home = mkdtempSync(join(tmpdir(), 'phm-help-enum-'));
  try {
    const result = spawnSync(process.execPath, [...ENTRY_ARGS, 'completions', 'bash'], {
      cwd: home, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env['PATH'] ?? '', HOME: home, ASHLR_HOME: join(home, '.ashlr'), NO_COLOR: '1' },
    });
    if (result.status !== 0) throw new Error(`completions bash failed (${String(result.status)}): ${result.stderr}`);
    const script = result.stdout;
    const top = /if \[ "\$COMP_CWORD" -eq 1 \]; then\s*COMPREPLY=\( \$\(compgen -W "([^"]+)"/.exec(script)?.[1]?.split(' ') ?? [];
    const isVerb = (word: string): boolean => word.length > 0 && !word.startsWith('-') && word !== 'help';
    const verbs = new Map<string, string[]>();
    for (const m of script.matchAll(/^\s+([\w-]+)\) COMPREPLY=\( \$\(compgen -W "([^"]*)"/gm)) {
      verbs.set(m[1]!, (m[2] ?? '').split(' ').filter(isVerb));
    }
    const third = new Map<string, string[]>();
    for (const m of script.matchAll(/"\$\{COMP_WORDS\[1\]\}" = "([\w-]+)" \] && \[ "\$\{COMP_WORDS\[2\]\}" = "([\w-]+)" \]; then\s*COMPREPLY=\( \$\(compgen -W "([^"]+)"/g)) {
      third.set(`${m[1]!} ${m[2]!}`, (m[3] ?? '').split(' ').filter(isVerb));
    }
    const bases: string[][] = [];
    const dispatched = dispatchedCommands(readFileSync(join(ROOT, 'src/cli/index.ts'), 'utf8'));
    for (const cmd of new Set([...top, ...dispatched])) {
      bases.push([cmd]);
      for (const verb of verbs.get(cmd) ?? []) {
        bases.push([cmd, verb]);
        for (const sub of third.get(`${cmd} ${verb}`) ?? []) bases.push([cmd, verb, sub]);
      }
    }
    bases.push(...PINNED_NESTED);
    const cases = bases.flatMap((base) => FLAGS.map((flag) => ({
      key: [...base, flag].join(' '), base: base.join(' '), argv: [...base, flag], cmd: base[0]!,
    })));
    for (const argv of PINNED_ARGV) cases.push({ key: argv.join(' '), base: argv.join(' '), argv, cmd: argv[0]! });
    return { cases, verbs };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const { cases: CASES, verbs: VERBS } = IS_WINDOWS ? { cases: [] as HelpCase[], verbs: new Map<string, string[]>() } : enumerate();

// ---------------------------------------------------------------------------
// Sandbox, preload guard and shims
// ---------------------------------------------------------------------------

const GUARD_SOURCE = `
import net from 'node:net';
import cp from 'node:child_process';
import fs from 'node:fs';
import { basename } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const log = process.env.PHM_HELP_GUARD_LOG;
const shims = process.env.PHM_HELP_GUARD_SHIMS;
const stub = process.env.PHM_HELP_GUARD_STUB;
const closedPort = Number(process.env.PHM_HELP_GUARD_CLOSED_PORT);
const record = (kind, detail) => { try { fs.appendFileSync(log, JSON.stringify({ kind, detail }) + '\\n'); } catch {} };
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const opts = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  if (opts.path !== undefined && opts.port === undefined) {
    // tsx (the source-entry fallback) talks to its own loader over this pipe.
    if (!/[\\\\/]tsx-[^\\\\/]+[\\\\/]\\d+\\.pipe$/.test(String(opts.path))) record('ipc', String(opts.path));
    return connect.apply(this, args);
  }
  record('net', String(opts.host ?? 'localhost') + ':' + String(opts.port));
  const callback = args.find((value) => typeof value === 'function');
  return callback ? connect.call(this, closedPort, '127.0.0.1', callback) : connect.call(this, closedPort, '127.0.0.1');
};
const target = (file) => { const name = basename(String(file)); return name === 'gh' || name === 'git' || name === 'curl' ? shims + '/' + name : stub; };
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const original = cp[name];
  cp[name] = function (file, ...rest) {
    record('spawn', [String(file), ...(Array.isArray(rest[0]) ? rest[0].map(String) : [])].join(' '));
    return original.call(this, target(file), ...rest);
  };
}
for (const name of ['exec', 'execSync']) {
  const original = cp[name];
  cp[name] = function (command, ...rest) { record('spawn', String(command)); return original.call(this, JSON.stringify(stub), ...rest); };
}
const fork = cp.fork;
cp.fork = function (modulePath, ...rest) { record('spawn', 'fork ' + String(modulePath)); return fork.call(this, stub + '.mjs', ...rest); };
syncBuiltinESMExports();
`;

interface Observation {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  effects: string[];
}

let BASE = '';
let GUARD = '';
let STUB = '';
let TEMPLATE = '';
let CLOSED_PORT = 0;
const RESULTS = new Map<string, Observation>();

async function closedLocalPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** path -> type and content digest, for a byte-identical before/after comparison. */
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.isDirectory()) { out.set(rel, 'dir'); walk(full); }
      else if (entry.isSymbolicLink()) out.set(rel, `link:${readlinkSync(full)}`);
      else if (entry.isFile()) out.set(rel, `file:${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
      else out.set(rel, 'other');
    }
  };
  walk(root);
  return out;
}

function diffSnapshots(label: string, before: Map<string, string>, after: Map<string, string>): string[] {
  const changes: string[] = [];
  for (const [path, value] of after) {
    if (!before.has(path)) changes.push(`created ${label}/${path}`);
    else if (before.get(path) !== value) changes.push(`changed ${label}/${path}`);
  }
  for (const path of before.keys()) if (!after.has(path)) changes.push(`deleted ${label}/${path}`);
  return changes;
}

const readOr = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');

async function runCase(helpCase: HelpCase, index: number): Promise<Observation> {
  const box = join(BASE, `case-${index}`);
  cpSync(TEMPLATE, box, { recursive: true });
  const home = join(box, 'home');
  const work = join(box, 'work');
  const shims = join(box, 'shims');
  mkdirSync(shims);
  for (const name of ['gh', 'git', 'curl']) {
    writeFileSync(join(shims, name), `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "$PHM_HELP_GUARD_SHIM_LOG"\nexit 97\n`);
    chmodSync(join(shims, name), 0o755);
  }
  const before = { home: snapshot(home), work: snapshot(work) };
  const proxy = `http://127.0.0.1:${CLOSED_PORT}`;
  const env: NodeJS.ProcessEnv = {
    PATH: `${shims}:${process.env['PATH'] ?? ''}`,
    HOME: home,
    ASHLR_HOME: join(home, '.ashlr'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy,
    https_proxy: proxy, http_proxy: proxy, all_proxy: proxy,
    NODE_USE_ENV_PROXY: '1',
    PHM_HELP_GUARD_LOG: join(box, 'guard.log'),
    PHM_HELP_GUARD_SHIM_LOG: join(box, 'shim.log'),
    PHM_HELP_GUARD_SHIMS: shims,
    PHM_HELP_GUARD_STUB: STUB,
    PHM_HELP_GUARD_CLOSED_PORT: String(CLOSED_PORT),
    ...(process.env['TMPDIR'] ? { TMPDIR: process.env['TMPDIR'] } : {}),
  };
  const run = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(GUARD).href, ...ENTRY_ARGS, ...helpCase.argv], {
      cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, output }); });
  });
  const effects = [
    ...diffSnapshots('home', before.home, snapshot(home)),
    ...diffSnapshots('cwd', before.work, snapshot(work)),
    ...readOr(join(box, 'guard.log')).split('\n').filter(Boolean).map((line) => {
      const { kind, detail } = JSON.parse(line) as { kind: string; detail: string };
      return `${kind} ${detail}`;
    }),
    ...readOr(join(box, 'shim.log')).split('\n').filter(Boolean).map((line) => `shim ${line}`),
  ];
  rmSync(box, { recursive: true, force: true });
  return { ...run, effects };
}

// ---------------------------------------------------------------------------
// Usage detection
// ---------------------------------------------------------------------------

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

function cleanOutput(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*m/g, '') // eslint-disable-line no-control-regex
    .replace(/\(node:\d+\) \[UNDICI-EHPA\][^\n]*\n[^\n]*--trace-warnings[^\n]*\n/g, '');
}

/** True when the output reads as usage for `cmd`, not as the command's normal output. */
function showsUsage(cmd: string, raw: string): boolean {
  const text = cleanOutput(raw);
  if (/\busage\s*:/i.test(text)) return true;
  if (/^\s*(?:sub)?commands\s*:/im.test(text)) return true;
  const name = escapeRe(cmd);
  // A synopsis line: `phm <cmd> ...` with option or placeholder syntax.
  if (new RegExp(`^\\s*(?:ashlr|phm)\\s+${name}\\b[^\\n]*(?:\\[|<|\\s--?[a-z]|\\|)`, 'm').test(text)) return true;
  // Several `phm <cmd> <verb>` forms, or an indented listing of the command's verbs.
  if ((text.match(new RegExp(`^\\s*(?:ashlr|phm)\\s+${name}\\s+[a-z]`, 'gm')) ?? []).length >= 2) return true;
  const verbs = VERBS.get(cmd) ?? [];
  const listed = text.split('\n').filter((line) => verbs.some((verb) => new RegExp(`^\\s+${escapeRe(verb)}(?:\\s|$)`).test(line)));
  return listed.length >= 2;
}

const listed = (list: Record<string, string>, helpCase: HelpCase): boolean =>
  Object.hasOwn(list, helpCase.key) || Object.hasOwn(list, helpCase.base);

function verdict(helpCase: HelpCase, observation: Observation): { usage: boolean; meets: boolean; strict: boolean } {
  const usage = showsUsage(helpCase.cmd, observation.output);
  const clean = observation.effects.length === 0;
  return { usage, meets: observation.code === 0 && usage && clean, strict: observation.code === 2 && usage && clean };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(IS_WINDOWS)('`<cmd> [verb] --help` and `-h` print usage and have no side effects', () => {
  beforeAll(async () => {
    BASE = mkdtempSync(join(tmpdir(), 'phm-help-guard-'));
    CLOSED_PORT = await closedLocalPort();
    GUARD = join(BASE, 'guard.mjs');
    writeFileSync(GUARD, GUARD_SOURCE);
    STUB = join(BASE, 'inert-child');
    writeFileSync(STUB, '#!/bin/sh\nexit 97\n');
    chmodSync(STUB, 0o755);
    writeFileSync(`${STUB}.mjs`, 'process.exit(97);\n');

    // Template sandbox: an initialized home (default config bootstrapped by the
    // CLI itself) and a git checkout with a GitHub origin as the cwd.
    TEMPLATE = join(BASE, 'template');
    const home = join(TEMPLATE, 'home');
    const work = join(TEMPLATE, 'work');
    mkdirSync(home, { recursive: true });
    mkdirSync(work);
    const bootstrap = spawnSync(process.execPath, [...ENTRY_ARGS, 'config', 'path'], {
      cwd: work, encoding: 'utf8', timeout: 60_000,
      env: { PATH: process.env['PATH'] ?? '', HOME: home, ASHLR_HOME: join(home, '.ashlr'), NO_COLOR: '1' },
    });
    expect(bootstrap.status, bootstrap.stderr).toBe(0);
    expect(existsSync(join(home, '.ashlr', 'config.json'))).toBe(true);
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', work, '-c', 'user.name=help-guard', '-c', 'user.email=help-guard@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
        stdio: 'ignore', env: { PATH: process.env['PATH'] ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      });
    };
    git('init', '-q');
    writeFileSync(join(work, 'README.md'), 'help guard fixture\n');
    git('add', 'README.md');
    git('commit', '-q', '-m', 'fixture');
    git('remote', 'add', 'origin', 'https://github.com/example-owner/example-repo.git');

    const concurrency = Math.max(2, Math.min(8, availableParallelism()));
    let next = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < CASES.length) {
        const index = next++;
        const helpCase = CASES[index]!;
        RESULTS.set(helpCase.key, await runCase(helpCase, index));
      }
    }));
  }, USE_DIST ? 600_000 : 900_000);

  afterAll(() => {
    if (BASE) rmSync(BASE, { recursive: true, force: true });
  });

  it('enumerates commands and verbs from the CLI registry', () => {
    const bases = new Set(CASES.map((helpCase) => helpCase.base));
    for (const expected of ['fleet', 'fleet pause', 'gh', 'gh pr', 'worker setup', 'swarm approve', 'fleet automerge-canary halt']) {
      expect(bases.has(expected), expected).toBe(true);
    }
    expect(CASES.length).toBeGreaterThan(600);
  });

  it('documents every dispatched top-level command whose help is exercised', () => {
    const source = readFileSync(join(ROOT, 'src/cli/index.ts'), 'utf8');
    const doc = readFileSync(join(ROOT, 'docs/cli.md'), 'utf8');
    const commands = dispatchedCommands(source);
    const bases = new Set(CASES.map((helpCase) => helpCase.base));
    const missingHelp = commands.filter((command) => !bases.has(command));
    const missingDocs = commands.filter((command) =>
      !doc.split('\n').some((line) => new RegExp(`^    ${command}(?:\\s|$)`).test(line)),
    );
    expect(missingHelp, 'add these commands to the help safety cases').toEqual([]);
    expect(missingDocs, 'add these commands to the CLI help table and regenerate docs/cli.md').toEqual([]);
  });

  it('every allow-list and known-acts entry names an enumerated case, and the lists are consistent', () => {
    const keys = new Set(CASES.flatMap((helpCase) => [helpCase.key, helpCase.base]));
    for (const list of [HELP_STRICT_REFUSALS, KNOWN_HELP_ACTS, KNOWN_HELP_SIDE_EFFECTS]) {
      for (const entry of Object.keys(list)) expect(keys.has(entry), `stale entry: ${entry}`).toBe(true);
    }
    for (const helpCase of CASES) {
      expect(listed(HELP_STRICT_REFUSALS, helpCase) && listed(KNOWN_HELP_ACTS, helpCase), `${helpCase.key} is in two lists`).toBe(false);
      if (listed(KNOWN_HELP_SIDE_EFFECTS, helpCase)) {
        expect(listed(KNOWN_HELP_ACTS, helpCase), `${helpCase.key}: side-effect entries must also be in KNOWN_HELP_ACTS`).toBe(true);
      }
    }
  });

  it.each(CASES.map((helpCase) => [helpCase.key, helpCase] as const))('%s', (_key, helpCase) => {
    const observation = RESULTS.get(helpCase.key);
    expect(observation, 'case did not run').toBeDefined();
    if (!observation) return;
    const { usage, meets, strict } = verdict(helpCase, observation);
    const detail = `exit=${String(observation.code)} signal=${String(observation.signal)} usage=${String(usage)}\n` +
      `effects:\n  ${observation.effects.join('\n  ') || '(none)'}\noutput:\n${cleanOutput(observation.output).slice(0, 1500)}`;

    if (listed(KNOWN_HELP_ACTS, helpCase)) {
      expect(meets || strict, `${helpCase.key} now honors --help: delete it from KNOWN_HELP_ACTS (and KNOWN_HELP_SIDE_EFFECTS).\n${detail}`).toBe(false);
      if (listed(KNOWN_HELP_SIDE_EFFECTS, helpCase)) {
        expect(observation.effects.length, `${helpCase.key} no longer has side effects: delete it from KNOWN_HELP_SIDE_EFFECTS.\n${detail}`).toBeGreaterThan(0);
      } else {
        expect(observation.effects, `${helpCase.key} acted with side effects.\n${detail}`).toEqual([]);
      }
      return;
    }

    expect(observation.effects, `${helpCase.key} must not touch HOME, the cwd, the network or any subprocess.\n${detail}`).toEqual([]);
    expect(usage, `${helpCase.key} must print usage.\n${detail}`).toBe(true);
    if (listed(HELP_STRICT_REFUSALS, helpCase)) {
      expect(observation.code, `${helpCase.key} is an allow-listed strict refusal (exit 2 with usage).\n${detail}`).toBe(2);
    } else {
      expect(observation.code, `${helpCase.key} must exit 0.\n${detail}`).toBe(0);
    }
  });
});
