/**
 * Secret broker: every vault works as one (docs/architecture/pool-connectors.md §6).
 *
 * A caller names a secret (`SecretRef`) and a grantee. The broker finds the
 * secret in the first configured backend that holds it and delivers it to
 * exactly two places: the environment of a child it spawns, or a request
 * header on a request it sends. THERE IS NO FUNCTION HERE THAT RETURNS A
 * VALUE. Everything that touches one is private to this module, and what
 * comes back out (child output, response bodies, errors) is scrubbed.
 *
 * Backends, tried in `pools.secrets.backends` order:
 *   keychain         macOS Keychain, service `phantom`, account = NAME; existing
 *                    items are aliased (`pools.secrets.keychain.aliases`), not copied
 *   phantom-secrets  the `phantom exec` transport in ../integrations/secrets.ts
 *   1password        `op run` resolves an `op://` reference inside the child
 *   env              the parent process environment
 *   grok-vault       never read at run time: its names are provisioned once into
 *                    the keychain backend with `importSecret` (phm secrets import)
 *
 * No grant, no injection (./secret-grants.ts), and every injection is audited
 * by name. Grants scope and record use; they are not a wall against the local
 * user, who owns the Keychain and the grants file alike.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { hasInheritedLocusSession, hasLocusJobEnv } from '../integrations/locus-job-env.js';
import { secretsExecTransport } from '../integrations/secrets.js';
import { readKeychainSecret } from '../secrets/keychain-read.js';
import { redactKnownValues } from '../util/scrub.js';
import { scrubSecrets } from '../util/scrub-secrets.js';
import { appendSecretAudit, isGrantee, isSecretName, lastUsed, readGrants } from './secret-grants.js';
import type { PoolReading, PoolState, SecretBackendId, SecretHandle, SecretRef } from './types.js';

export const KEYCHAIN_SERVICE = 'phantom';
export const DEFAULT_SECRET_BACKENDS: readonly SecretBackendId[] = ['keychain', 'phantom-secrets', '1password', 'env', 'grok-vault'];

const SECURITY_BIN = '/usr/bin/security';
const KEYCHAIN_NAME = /^[A-Za-z0-9._:@/-]{1,128}$/; // same charset the shared Keychain reader accepts
const OP_REFERENCE = /^op:\/\/[A-Za-z0-9 ._@/-]{3,256}$/;
const ENV_TARGET = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_TARGET = /^([A-Za-z][A-Za-z0-9-]{0,63})(?::\s*([A-Za-z][A-Za-z0-9-]{0,31}))?$/;
/** Values `security -i` takes unquoted: nothing here can end the argument or start another. */
const IMPORTABLE_VALUE = /^[A-Za-z0-9_.~+/=:@%-]{8,4096}$/;
const PLACEHOLDER = /^phm_[A-Za-z0-9_-]+$/;
const CAPTURE_MAX = 4 * 1024 * 1024;
const RESPONSE_MAX = 1024 * 1024;
const LINE_HOLD = 8 * 1024;

export interface KeychainItem { service: string; account?: string }

/** `pools.secrets` in the ashlr config. */
export interface PoolSecretsConfig {
  /** Backend order. Default: keychain, phantom-secrets, 1password, env, grok-vault. */
  backends?: SecretBackendId[];
  keychain?: { aliases?: Record<string, KeychainItem> };
  onepassword?: { refs?: Record<string, string> };
}

/** Runs /usr/bin/security with argv; `stdin` carries interactive commands and is never logged. */
export type SecurityRunner = (args: string[], stdin: string | null, timeoutMs: number) =>
  Promise<{ code: number | null; stdout: string; timedOut: boolean }>;

export interface SecretBrokerDeps {
  /** Home holding ~/.phantom/secrets. Tests pass a temp dir. */
  home?: string;
  config?: PoolSecretsConfig;
  /** Parent environment: the env backend reads it and children inherit it. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
  now?: () => number;
  security?: SecurityRunner;
  spawn?: typeof nodeSpawn;
  fetch?: typeof fetch;
  /** The Phantom Secrets CLI path for a child, or undefined. Default: the integrations seam. */
  secretsTransport?: (options: { cwd: string; env: NodeJS.ProcessEnv }) => string | undefined;
  /** Absolute path of a CLI on PATH (used for `op`). */
  findBinary?: (name: string, env: NodeJS.ProcessEnv) => string | undefined;
}

/** A refusal with fixed, value-free text. Names and grantees only. */
export class SecretRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretRefusal';
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const BACKEND_IDS = new Set<string>(DEFAULT_SECRET_BACKENDS);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Read `pools.secrets` from untrusted config. Invalid entries are dropped, never guessed at. */
export function parsePoolSecretsConfig(value: unknown): PoolSecretsConfig {
  const out: PoolSecretsConfig = {};
  if (!isRecord(value)) return out;
  if (Array.isArray(value['backends'])) {
    const order = [...new Set(value['backends'].filter((id): id is SecretBackendId => typeof id === 'string' && BACKEND_IDS.has(id)))];
    if (order.length > 0) out.backends = order;
  }
  const aliases = isRecord(value['keychain']) ? value['keychain']['aliases'] : undefined;
  if (isRecord(aliases)) {
    const kept: Record<string, KeychainItem> = {};
    for (const [name, raw] of Object.entries(aliases)) {
      const service = typeof raw === 'string' ? raw : isRecord(raw) ? raw['service'] : undefined;
      const account = isRecord(raw) ? raw['account'] : undefined;
      if (!isSecretName(name) || typeof service !== 'string' || !KEYCHAIN_NAME.test(service)) continue;
      if (account !== undefined && (typeof account !== 'string' || !KEYCHAIN_NAME.test(account))) continue;
      kept[name] = account === undefined ? { service } : { service, account };
    }
    out.keychain = { aliases: kept };
  }
  const refs = isRecord(value['onepassword']) ? value['onepassword']['refs'] : undefined;
  if (isRecord(refs)) {
    const kept: Record<string, string> = {};
    for (const [name, ref] of Object.entries(refs)) {
      if (isSecretName(name) && typeof ref === 'string' && OP_REFERENCE.test(ref)) kept[name] = ref;
    }
    out.onepassword = { refs: kept };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Backends (private: `value` never leaves this module)
// ---------------------------------------------------------------------------

type Source =
  | { backend: 'keychain' | 'env'; value: () => Promise<string | null> }
  | { backend: 'phantom-secrets'; transport: string }
  | { backend: '1password'; op: string; reference: string };

interface Context {
  home: string | undefined;
  config: PoolSecretsConfig;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  cwd: string;
  now: () => number;
  security: SecurityRunner;
  injectedSecurity: boolean;
  spawn: typeof nodeSpawn;
  fetch: typeof fetch;
  secretsTransport: NonNullable<SecretBrokerDeps['secretsTransport']>;
  findBinary: NonNullable<SecretBrokerDeps['findBinary']>;
}

/** Production runner: argv only, no shell, a bare environment, bounded time and output. */
const defaultSecurity: SecurityRunner = (args, stdin, timeoutMs) => new Promise(resolve => {
  let stdout = '';
  let settled = false;
  let timedOut = false;
  const finish = (code: number | null): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve({ code, stdout, timedOut });
  };
  let child: ReturnType<typeof nodeSpawn>;
  try {
    child = nodeSpawn(SECURITY_BIN, args, {
      env: { PATH: '/usr/bin:/bin', HOME: process.env['HOME'] ?? '' },
      stdio: [stdin === null ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    });
  } catch {
    resolve({ code: null, stdout: '', timedOut: false });
    return;
  }
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    finish(null);
  }, timeoutMs);
  timer.unref?.();
  child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < 16 * 1024) stdout += chunk.toString('utf8'); });
  child.on('error', () => finish(null));
  child.on('close', code => finish(code));
  if (stdin !== null) {
    child.stdin?.on('error', () => { /* EPIPE after exit */ });
    child.stdin?.end(stdin);
  }
});

function defaultFindBinary(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const directory of (env['PATH'] ?? '/usr/bin:/bin').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

function contextOf(deps: SecretBrokerDeps): Context {
  return {
    home: deps.home,
    config: deps.config ?? {},
    env: deps.env ?? process.env,
    platform: deps.platform ?? process.platform,
    cwd: deps.cwd ?? process.cwd(),
    now: deps.now ?? Date.now,
    security: deps.security ?? defaultSecurity,
    injectedSecurity: deps.security !== undefined,
    spawn: deps.spawn ?? nodeSpawn,
    fetch: deps.fetch ?? ((...args) => fetch(...args)),
    secretsTransport: deps.secretsTransport ?? (options => secretsExecTransport(options)),
    findBinary: deps.findBinary ?? defaultFindBinary,
  };
}

const keychainItemOf = (name: string, ctx: Context): KeychainItem =>
  ctx.config.keychain?.aliases?.[name] ?? { service: KEYCHAIN_SERVICE, account: name };

const keychainSelector = (item: KeychainItem): string[] =>
  ['-s', item.service, ...(item.account === undefined ? [] : ['-a', item.account])];

/** Attributes only: this never reads the secret and never raises a Keychain dialog. */
async function keychainHolds(item: KeychainItem, ctx: Context): Promise<boolean> {
  if (ctx.platform !== 'darwin') return false;
  const probe = await ctx.security(['find-generic-password', ...keychainSelector(item)], null, 3_000);
  return !probe.timedOut && probe.code === 0;
}

/** The one read path: the shared prompt-guarded reader (breaker, group kill, dialog cleanup). */
async function keychainValue(item: KeychainItem, ctx: Context): Promise<string | null> {
  const result = await readKeychainSecret(item, {
    platform: ctx.platform,
    ...(ctx.injectedSecurity ? { run: (args: string[], timeoutMs: number) => ctx.security(args, null, timeoutMs) } : {}),
  });
  return result.ok && result.value.length > 0 ? result.value : null;
}

/** Names the Phantom Secrets project at `cwd` holds. `phantom list` prints names, never values. */
function phantomSecretsHolds(transport: string, name: string, ctx: Context): Promise<boolean> {
  return new Promise(resolve => {
    let out = '';
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = ctx.spawn(transport, ['list', '--json'], { cwd: ctx.cwd, env: ctx.env, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 5_000);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => { if (out.length < 256 * 1024) out += chunk.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', code => { clearTimeout(timer); resolve(code === 0 && out.includes(`"${name}"`)); });
  });
}

async function sourceIn(backend: SecretBackendId, name: string, ctx: Context): Promise<Source | null> {
  switch (backend) {
    // grok-vault names live in the Keychain once provisioned; the vault itself is never called.
    case 'grok-vault':
    case 'keychain': {
      const item = keychainItemOf(name, ctx);
      return await keychainHolds(item, ctx) ? { backend: 'keychain', value: () => keychainValue(item, ctx) } : null;
    }
    case 'phantom-secrets': {
      let transport: string | undefined;
      // Discovery can be denied or refused (sealed job): that reads as "not held here".
      try { transport = ctx.secretsTransport({ cwd: ctx.cwd, env: ctx.env }); } catch { return null; }
      return transport !== undefined && await phantomSecretsHolds(transport, name, ctx) ? { backend, transport } : null;
    }
    case '1password': {
      const reference = ctx.config.onepassword?.refs?.[name];
      const op = reference === undefined ? undefined : ctx.findBinary('op', ctx.env);
      return reference !== undefined && op !== undefined ? { backend, op, reference } : null;
    }
    case 'env': {
      const present = (): string | null => {
        const value = ctx.env[name];
        return typeof value === 'string' && value.trim().length > 0 && !PLACEHOLDER.test(value.trim()) ? value : null;
      };
      return present() !== null ? { backend, value: async () => present() } : null;
    }
  }
}

async function locate(ref: SecretRef, ctx: Context): Promise<Source | null> {
  if (!isSecretName(ref.name)) return null;
  const order = ref.backend !== undefined ? [ref.backend] : ctx.config.backends ?? DEFAULT_SECRET_BACKENDS;
  for (const backend of order) {
    const source = await sourceIn(backend, ref.name, ctx).catch(() => null);
    if (source !== null) return source;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scrubbing
// ---------------------------------------------------------------------------

const clean = (text: string, known: readonly string[]): string => scrubSecrets(redactKnownValues(text, known));

/**
 * Every reader's output passes through here before it is stored, logged or
 * shown: string fields of readings and of a `{state, needs}` result are scrubbed.
 */
export function scrubReaderOutput<T extends PoolReading[] | { state: PoolState; needs: string } | string>(output: T): T {
  if (typeof output === 'string') return scrubSecrets(output) as T;
  const scrubFields = <R extends object>(row: R): R =>
    Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'string' ? scrubSecrets(value) : value])) as R;
  return (Array.isArray(output) ? output.map(scrubFields) : scrubFields(output)) as T;
}

/**
 * Line-buffered scrubber for a child's output stream. Whole lines are scrubbed
 * with the injected values known; a line longer than the buffer is flushed in
 * pieces, holding back a tail so a value is not cut at the seam.
 */
function scrubbedSink(known: readonly string[], sink: (text: string) => void): { push(chunk: Buffer): void; end(): void } {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const drain = (): void => {
    const cut = pending.lastIndexOf('\n');
    if (cut >= 0) {
      sink(clean(pending.slice(0, cut + 1), known));
      pending = pending.slice(cut + 1);
    } else if (pending.length > 8 * LINE_HOLD) {
      sink(clean(pending.slice(0, -LINE_HOLD), known));
      pending = pending.slice(-LINE_HOLD);
    }
  };
  return {
    push(chunk) { pending += decoder.write(chunk); drain(); },
    end() {
      pending += decoder.end();
      if (pending.length > 0) sink(clean(pending, known));
      pending = '';
    },
  };
}

// ---------------------------------------------------------------------------
// Broker
// ---------------------------------------------------------------------------

export interface BrokerRunOptions {
  /** `env` handles from `inject`. Each one becomes a variable of the child. */
  handles: readonly SecretHandle[];
  cwd?: string;
  /** Base environment for the child. Default: the broker's parent environment. */
  env?: NodeJS.ProcessEnv;
  stdin?: 'ignore' | 'inherit';
  timeoutMs?: number;
  /** Receive scrubbed output as it arrives instead of collecting it in the result. */
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
  /** Pass SIGINT and SIGTERM on to the child (for `phm secrets exec`). */
  forwardSignals?: boolean;
}

export interface BrokerRunResult { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

export interface BrokerRequestInit {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface BrokerResponse { status: number; ok: boolean; headers: Record<string, string>; text: string }

export interface SecretBroker {
  readonly grantee: string;
  /** Whether some backend holds the secret. Says nothing about grants. */
  has(ref: SecretRef): Promise<boolean>;
  /** Which backend holds it, or null. */
  backendOf(ref: SecretRef): Promise<SecretBackendId | null>;
  /** Everyone granted this secret. */
  grants(ref: SecretRef): Promise<string[]>;
  /**
   * A handle for delivering the secret into a child env variable or a request
   * header. `target` is the variable name (default: the secret name) or the
   * header, optionally with a scheme: `x-api-key`, `Authorization: Bearer`.
   * Null when this grantee has no grant, no backend holds the secret, or the
   * backend cannot deliver that way. The handle carries no value.
   */
  inject(ref: SecretRef, into: 'env' | 'header' | { into: 'env' | 'header' }, target?: string): Promise<SecretHandle | null>;
  /** Why `inject` would refuse, as a fixed one-line fix, or null when it would succeed. */
  needs(ref: SecretRef): Promise<string | null>;
  /** Spawn a child (argv, no shell) with the handles in its environment. Output comes back scrubbed. */
  run(command: string, args: readonly string[], options: BrokerRunOptions): Promise<BrokerRunResult>;
  /** Send a request with the handles as headers. https only (http on loopback); redirects are refused. */
  request(url: string, init: BrokerRequestInit, handles: readonly SecretHandle[]): Promise<BrokerResponse>;
}

/** The grantee string for a pool reader: `reader:<pool>.<kind>`. */
export const readerGrantee = (poolId: string, kind: string): string => `reader:${poolId}.${kind}`;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A broker bound to one grantee. It satisfies `ReaderSecrets` for a pool reader's context. */
export function createSecretBroker(grantee: string, deps: SecretBrokerDeps = {}): SecretBroker {
  if (!isGrantee(grantee)) throw new SecretRefusal('A grantee is lane:<id>, connector:<id> or reader:<pool>.<kind>.');
  const ctx = contextOf(deps);
  const issued = new WeakMap<SecretHandle, SecretRef>();

  const granted = async (name: string): Promise<boolean> =>
    (await readGrants(ctx.home)).grants[name]?.includes(grantee) === true;

  /** Re-check the grant and re-find the secret at use time, so a revoke takes effect at once. */
  const redeem = async (handle: SecretHandle, into: 'env' | 'header'): Promise<Source> => {
    const ref = issued.get(handle);
    if (ref === undefined || handle.into !== into) throw new SecretRefusal(`That handle was not issued by this broker for ${into} injection.`);
    if (!await granted(ref.name)) throw new SecretRefusal(`${grantee} has no grant for ${ref.name}.`);
    const source = await locate(ref, ctx);
    if (source === null) throw new SecretRefusal(`${ref.name} is not in any configured secret backend.`);
    return source;
  };

  const audit = (handle: SecretHandle, backend: SecretBackendId): Promise<void> =>
    appendSecretAudit({ name: handle.name, grantee, ts: new Date(ctx.now()).toISOString(), into: handle.into, backend }, ctx.home);

  const valueOf = async (source: Extract<Source, { value: unknown }>, name: string): Promise<string> => {
    const value = await source.value();
    if (value === null) throw new SecretRefusal(`${name} could not be read from the ${source.backend} backend.`);
    return value;
  };

  const broker: SecretBroker = {
    grantee,
    has: async ref => (await locate(ref, ctx)) !== null,
    backendOf: async ref => (await locate(ref, ctx))?.backend ?? null,
    grants: async ref => (await readGrants(ctx.home)).grants[ref.name] ?? [],

    async inject(ref, into, target) {
      const mode = typeof into === 'string' ? into : into.into;
      const wanted = target ?? (mode === 'env' ? ref.name : '');
      if (!isSecretName(ref.name) || !(mode === 'env' ? ENV_TARGET : HEADER_TARGET).test(wanted)) return null;
      if (!await granted(ref.name)) return null;
      const source = await locate(ref, ctx);
      if (source === null) return null;
      // A wrapping backend resolves the value inside the child: it cannot build a header,
      // and Phantom Secrets injects under the secret's own name only.
      if (mode === 'header' && !('value' in source)) return null;
      if (source.backend === 'phantom-secrets' && wanted !== ref.name) return null;
      const handle: SecretHandle = Object.freeze({ name: ref.name, into: mode, target: wanted });
      issued.set(handle, { ...ref });
      return handle;
    },

    async needs(ref) {
      if (!isSecretName(ref.name)) return 'secret names look like OPENAI_API_KEY';
      if (!await granted(ref.name)) return `grant it: phm secrets grant ${ref.name} ${grantee}`;
      if (await locate(ref, ctx) === null) return `store it: phm secrets import --from env ${ref.name}`;
      return null;
    },

    async run(command, args, options) {
      // Same rule as the Secrets exec transport: a host vault cannot choose a sealed job's identity.
      if (hasLocusJobEnv() || hasInheritedLocusSession() || ctx.env['LOCUS_SESSION_ID'] !== undefined) {
        throw new SecretRefusal('Locus sealed jobs cannot use the secret broker.');
      }
      const env: NodeJS.ProcessEnv = { ...(options.env ?? ctx.env) };
      const known: string[] = [];
      const audits: Array<[SecretHandle, SecretBackendId]> = [];
      let argv = [command, ...args];
      let wrapSecrets: string | undefined;
      let wrapOp: string | undefined;
      for (const handle of options.handles) {
        const source = await redeem(handle, 'env');
        if (source.backend === 'phantom-secrets') wrapSecrets = source.transport;
        else if (source.backend === '1password') { wrapOp = source.op; env[handle.target] = source.reference; }
        else { const value = await valueOf(source, handle.name); env[handle.target] = value; known.push(value); }
        audits.push([handle, source.backend]);
      }
      // Wrappers take the command after `--`: values stay out of argv on every path.
      if (wrapSecrets !== undefined) argv = [wrapSecrets, 'exec', '--', ...argv];
      if (wrapOp !== undefined) argv = [wrapOp, 'run', '--', ...argv];
      // Recorded before launch: a use that cannot be audited does not happen.
      for (const [handle, backend] of audits) await audit(handle, backend);

      return new Promise<BrokerRunResult>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const out = scrubbedSink(known, options.onStdout ?? (text => { if (stdout.length < CAPTURE_MAX) stdout += text; }));
        const err = scrubbedSink(known, options.onStderr ?? (text => { if (stderr.length < CAPTURE_MAX) stderr += text; }));
        let child: ReturnType<typeof nodeSpawn>;
        try {
          child = ctx.spawn(argv[0]!, argv.slice(1), {
            cwd: options.cwd ?? ctx.cwd, env, shell: false,
            stdio: [options.stdin ?? 'ignore', 'pipe', 'pipe'],
          });
        } catch {
          reject(new SecretRefusal('The command could not be started.'));
          return;
        }
        const relay = (signal: NodeJS.Signals) => (): void => { try { child.kill(signal); } catch { /* gone */ } };
        const onInt = relay('SIGINT');
        const onTerm = relay('SIGTERM');
        if (options.forwardSignals) { process.on('SIGINT', onInt); process.on('SIGTERM', onTerm); }
        const timer = options.timeoutMs === undefined ? undefined : setTimeout(relay('SIGKILL'), options.timeoutMs);
        timer?.unref?.();
        const settle = (): void => {
          clearTimeout(timer);
          if (options.forwardSignals) { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); }
        };
        child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
        child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
        child.on('error', () => { settle(); reject(new SecretRefusal('The command could not be started.')); });
        child.on('close', (code, signal) => {
          settle();
          out.end();
          err.end();
          resolve({ code, signal, stdout, stderr });
        });
      });
    },

    async request(url, init, handles) {
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new SecretRefusal('The request URL is not valid.'); }
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname))) {
        throw new SecretRefusal('Secrets are sent over https only.');
      }
      const headers = new Headers(init.headers);
      const known: string[] = [];
      const audits: Array<[SecretHandle, SecretBackendId]> = [];
      for (const handle of handles) {
        const source = await redeem(handle, 'header');
        if (!('value' in source)) throw new SecretRefusal(`${handle.name} cannot be sent as a header from the ${source.backend} backend.`);
        const [, name, scheme] = HEADER_TARGET.exec(handle.target)!;
        if (headers.has(name!)) throw new SecretRefusal(`The ${name} header is set by the broker.`);
        const value = await valueOf(source, handle.name);
        headers.set(name!, scheme === undefined ? value : `${scheme} ${value}`);
        known.push(value);
        audits.push([handle, source.backend]);
      }
      for (const [handle, backend] of audits) await audit(handle, backend);
      let response: Response;
      let body: string;
      try {
        response = await ctx.fetch(parsed, {
          method: init.method ?? 'GET', headers, redirect: 'error',
          ...(init.body === undefined ? {} : { body: init.body }),
          signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
        });
        body = (await response.text()).slice(0, RESPONSE_MAX);
      } catch {
        // Fixed text: a transport error can quote the request it failed to send.
        throw new SecretRefusal('The request failed.');
      }
      const seen: Record<string, string> = {};
      response.headers.forEach((value, key) => { seen[key] = clean(value, known); });
      return { status: response.status, ok: response.ok, headers: seen, text: clean(body, known) };
    },
  };
  return broker;
}

// ---------------------------------------------------------------------------
// Provisioning, listing and the exec helper behind `phm secrets`
// ---------------------------------------------------------------------------

export interface ImportOptions {
  /** `env`: the value of NAME in the current process. `stdin`: text the caller read from a pipe. */
  from: 'env' | 'stdin';
  /** Store under a different name than the source variable. */
  as?: string;
  stdin?: string;
}

/**
 * Store a secret in the Keychain (service `phantom`, account = name). This is
 * the bridge for vaults the broker never calls at run time, such as the Grok
 * Bot vault: run with the value in the environment, once. The value travels to
 * /usr/bin/security on stdin only, never in argv, and is not echoed.
 */
export async function importSecret(name: string, options: ImportOptions, deps: SecretBrokerDeps = {}): Promise<{ name: string; backend: 'keychain' }> {
  const ctx = contextOf(deps);
  const stored = options.as ?? name;
  if (!isSecretName(name) || !isSecretName(stored)) throw new SecretRefusal('Secret names look like OPENAI_API_KEY: capitals, digits and underscores.');
  if (ctx.platform !== 'darwin') throw new SecretRefusal('Importing needs the macOS Keychain; on this machine use the env, phantom-secrets or 1password backend.');
  if (ctx.config.keychain?.aliases?.[stored] !== undefined) {
    throw new SecretRefusal(`${stored} is aliased to an existing Keychain item; remove the alias from pools.secrets.keychain.aliases to import a new value.`);
  }
  const value = (options.from === 'env' ? ctx.env[name] ?? '' : options.stdin ?? '').trim();
  if (value.length === 0) {
    throw new SecretRefusal(options.from === 'env' ? `${name} is not set in this environment.` : 'No value arrived on stdin.');
  }
  if (PLACEHOLDER.test(value)) throw new SecretRefusal(`${name} holds a Phantom Secrets placeholder, not a key.`);
  if (!IMPORTABLE_VALUE.test(value)) {
    throw new SecretRefusal(`${name} has characters or a length this importer does not pass to the Keychain (8 to 4096 of A-Z a-z 0-9 _ . ~ + / = : @ % -).`);
  }
  const item: KeychainItem = { service: KEYCHAIN_SERVICE, account: stored };
  const command = [
    'add-generic-password', '-U', ...keychainSelector(item),
    '-l', `phantom-${stored}`,
    '-T', SECURITY_BIN, // readable by /usr/bin/security without a dialog, by nothing else
    '-w', value,
  ].join(' ');
  const result = await ctx.security(['-i'], `${command}\n`, 10_000);
  if (result.timedOut || result.code !== 0) throw new SecretRefusal(`The Keychain did not accept ${stored}.`);
  // Interactive mode does not always fail loudly: confirm the item, and its value when it can be read.
  if (!await keychainHolds(item, ctx)) throw new SecretRefusal(`The Keychain did not keep ${stored}.`);
  const readBack = await readKeychainSecret(item, {
    platform: ctx.platform,
    ...(ctx.injectedSecurity ? { run: (args: string[], timeoutMs: number) => ctx.security(args, null, timeoutMs) } : {}),
  });
  if (readBack.ok && readBack.value !== value) throw new SecretRefusal(`The Keychain did not keep ${stored}.`);
  return { name: stored, backend: 'keychain' };
}

export interface SecretListing {
  schema: 'secrets.list.v1';
  backends: SecretBackendId[];
  /** Set when grants.json was refused; every secret then reads as ungranted. */
  problem?: string;
  secrets: Array<{ name: string; backend: SecretBackendId | null; grantees: string[]; lastUsed: string | null }>;
}

/** Every known secret name with its backend, grantees and last use. Never a value. */
export async function listSecrets(deps: SecretBrokerDeps = {}): Promise<SecretListing> {
  const ctx = contextOf(deps);
  const [{ grants, problem }, used] = await Promise.all([readGrants(ctx.home), lastUsed(ctx.home)]);
  const names = new Set([
    ...Object.keys(grants), ...Object.keys(used),
    ...Object.keys(ctx.config.keychain?.aliases ?? {}), ...Object.keys(ctx.config.onepassword?.refs ?? {}),
  ]);
  const secrets = await Promise.all([...names].sort().map(async name => ({
    name,
    backend: (await locate({ name }, ctx))?.backend ?? null,
    grantees: grants[name] ?? [],
    lastUsed: used[name] ?? null,
  })));
  return {
    schema: 'secrets.list.v1',
    backends: [...(ctx.config.backends ?? DEFAULT_SECRET_BACKENDS)],
    ...(problem === undefined ? {} : { problem }),
    secrets,
  };
}

export interface ExecOptions {
  /** Inject only these names. Default: every secret granted to the grantee. */
  only?: readonly string[];
  cwd?: string;
  onStdout: (text: string) => void;
  onStderr: (text: string) => void;
}

/**
 * Run a command with every secret granted to `grantee` in its environment.
 * This is the one helper a fleet launch script calls for key delivery:
 * `phm secrets exec --grant lane:<id> -- <cmd>`. It refuses, before launching
 * anything, when nothing is granted or a granted secret is in no backend.
 */
export async function execWithSecrets(
  grantee: string, command: string, args: readonly string[], options: ExecOptions, deps: SecretBrokerDeps = {},
): Promise<{ code: number; injected: string[] }> {
  const broker = createSecretBroker(grantee, deps);
  const { grants, problem } = await readGrants(deps.home);
  if (problem !== undefined) throw new SecretRefusal(problem);
  const names = Object.keys(grants).filter(name => grants[name]!.includes(grantee)).sort();
  const wanted = options.only === undefined ? names : options.only.filter(name => names.includes(name));
  const missing = options.only?.find(name => !names.includes(name));
  if (missing !== undefined) throw new SecretRefusal(`${grantee} has no grant for ${isSecretName(missing) ? missing : 'that name'}.`);
  if (wanted.length === 0) throw new SecretRefusal(`No secrets are granted to ${grantee}. Grant one: phm secrets grant <NAME> ${grantee}`);
  const handles: SecretHandle[] = [];
  for (const name of wanted) {
    const handle = await broker.inject({ name }, 'env');
    if (handle === null) throw new SecretRefusal(`${name} cannot be injected: ${await broker.needs({ name }) ?? 'its backend cannot deliver into an environment'}.`);
    handles.push(handle);
  }
  const result = await broker.run(command, args, {
    handles, stdin: 'inherit', forwardSignals: true,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    onStdout: options.onStdout, onStderr: options.onStderr,
  });
  return { code: result.code ?? (result.signal === null ? 1 : 128), injected: wanted };
}
