/**
 * Anonymous install / weekly-active ping (docs/TELEMETRY.md).
 *
 * Separate from the local-first metrics store in ./telemetry.ts: this sends
 * exactly one tiny record so AshlrAI can count real installs instead of npm
 * downloads, which are dominated by our own machines, CI and mirrors.
 *
 * Sent fields (and nothing else): schema, event, tool, version, os, arch,
 * env (dev|ci), internal, install_id (random UUID made on first run).
 * Never sent: paths, repo names, hostnames, usernames, commands, args, env
 * values, tokens. IPs are not stored (the ashlr.ai ingest strips them).
 *
 * Opt out: ASHLR_TELEMETRY=0 (or false/off/no), DO_NOT_TRACK=1, or
 * `"disabled": true` in $ASHLR_HOME/usage-telemetry.json.
 * Fleet / founder machines: ASHLR_INTERNAL=1 or `"internal": true` in that file,
 * and any GitHub Actions run owned by ashlrai, are tagged internal and excluded
 * from public counts.
 *
 * The send itself runs in a detached re-entry of this binary: an in-flight
 * fetch holds the event loop open, which charged every cold command up to the
 * full network timeout for a ping meant to outlive it. The parent decides and
 * throttles locally, spawns the sender, and exits; the sender posts with a
 * 1.5s timeout and owns the delivered bookkeeping.
 *
 * Never throws, at most one network call per week per install.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundledIntoSingleFileBinary } from '../resources/probe-helper-invocation.js';
import { isRecord } from '../util/is-record.js';

export const USAGE_PING_ENDPOINT = 'https://ashlr.ai/api/telemetry';
export const USAGE_ACTIVE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const USAGE_RETRY_INTERVAL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 1500;

/**
 * Internal re-entry flag for the detached sender process. Operand-free and
 * absent from command parsing, help output and completions — the same contract
 * as PROBE_HELPER_FLAGS, reachable only as the entire argv of a re-invocation.
 */
export const USAGE_PING_SEND_FLAG = '--_usage-ping-send';
/** Env keys that carry the send across the process boundary (never argv). */
export const USAGE_PING_PAYLOAD_ENV = 'ASHLR_USAGE_PING_PAYLOAD';
export const USAGE_PING_STATE_ENV = 'ASHLR_USAGE_PING_STATE';

export interface UsageState {
  installId?: string;
  installSentAt?: string;
  lastActiveAt?: string;
  noticeShownAt?: string;
  lastAttemptAt?: string;
  disabled?: boolean;
  internal?: boolean;
}

export interface UsagePayload {
  schema: 1;
  event: 'install' | 'active';
  tool: string;
  version: string;
  os: string;
  arch: string;
  env: 'dev' | 'ci';
  internal: boolean;
  install_id: string;
}

export interface UsagePingDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /**
   * Test seam: when present the send runs inline through this function instead
   * of the detached sender process, so assertions see the request and this
   * call writes the delivered bookkeeping itself.
   */
  fetch?: typeof fetch;
  /** Test seam for the detached-sender path: replaces the spawn. */
  spawnSender?: (payload: UsagePayload, stateFile: string) => boolean;
  stateFile?: string;
  stderr?: { isTTY?: boolean; write: (s: string) => unknown };
  platform?: string;
  arch?: string;
}

const FALSEY = new Set(['0', 'false', 'off', 'no', 'disabled']);
const CI_VARS = ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'CODEBUILD_BUILD_ID', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'DRONE', 'VERCEL', 'NETLIFY'];

export function usageStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['ASHLR_HOME'];
  const home = typeof configured === 'string' && configured.trim() !== '' && isAbsolute(configured)
    ? configured : join(homedir(), '.ashlr');
  return join(home, 'usage-telemetry.json');
}

export function telemetryDisabledByEnv(env: NodeJS.ProcessEnv): boolean {
  const t = env['ASHLR_TELEMETRY']?.trim().toLowerCase();
  if (t !== undefined && FALSEY.has(t)) return true;
  const dnt = env['DO_NOT_TRACK']?.trim().toLowerCase();
  if (dnt !== undefined && dnt !== '' && !FALSEY.has(dnt)) return true;
  // Test runners never phone home.
  if (env['VITEST'] || env['NODE_ENV'] === 'test') return true;
  return false;
}

export function isCi(env: NodeJS.ProcessEnv): boolean {
  return CI_VARS.some((k) => {
    const v = env[k];
    return v !== undefined && v !== '' && !FALSEY.has(v.toLowerCase());
  });
}

export function isInternal(env: NodeJS.ProcessEnv, state: UsageState): boolean {
  const flag = env['ASHLR_INTERNAL']?.trim().toLowerCase();
  if (flag !== undefined && flag !== '' && !FALSEY.has(flag)) return true;
  if (env['GITHUB_REPOSITORY_OWNER']?.toLowerCase() === 'ashlrai') return true;
  return state.internal === true;
}

const token = (v: string) => (/^[a-z0-9_]{1,16}$/.test(v) ? v : 'other');
const version = (v: string) => (/^[0-9A-Za-z.+-]{1,40}$/.test(v) ? v : 'unknown');

function readState(file: string): UsageState {
  try {
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as UsageState : {};
  } catch {
    return {};
  }
}

function writeState(file: string, state: UsageState): boolean {
  try {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export const USAGE_NOTICE =
  'phm sends an anonymous install/weekly-active ping (tool, version, OS, arch, CI or not, random ID; ' +
  'no paths, repos, IPs or personal data). Opt out: ASHLR_TELEMETRY=0 or DO_NOT_TRACK=1. ' +
  'Details: https://github.com/ashlrai/phantom/blob/master/docs/TELEMETRY.md\n';

/** Decide what (if anything) to send. Pure apart from reading `state`. */
export function planUsagePing(state: UsageState, now: Date): 'install' | 'active' | null {
  if (!state.installSentAt) return 'install';
  const last = Date.parse(state.lastActiveAt ?? state.installSentAt);
  if (!Number.isFinite(last) || now.getTime() - last >= USAGE_ACTIVE_INTERVAL_MS) return 'active';
  return null;
}

/**
 * Best-effort ping. Resolves to the payload delivered (for tests) or null.
 * Callers should not await it on a hot path; it never rejects.
 */
export async function maybeSendUsagePing(tool: string, toolVersion: string, deps: UsagePingDeps = {}): Promise<UsagePayload | null> {
  try {
    const env = deps.env ?? process.env;
    if (telemetryDisabledByEnv(env)) return null;
    const file = deps.stateFile ?? usageStateFile(env);
    const state = readState(file);
    if (state.disabled === true) return null;
    const now = (deps.now ?? (() => new Date()))();
    const event = planUsagePing(state, now);
    if (!event) return null;

    const next: UsageState = { ...state, installId: state.installId ?? randomUUID() };
    const stderr = deps.stderr ?? process.stderr;
    if (!next.noticeShownAt && stderr.isTTY) {
      stderr.write(USAGE_NOTICE);
      next.noticeShownAt = now.toISOString();
    }
    // Persist the install id and attempt time first: if state cannot be
    // written, send nothing, so an unwritable home can never turn into a ping
    // on every run. Failed or interrupted sends retry at most hourly.
    const lastAttempt = Date.parse(state.lastAttemptAt ?? '');
    if (Number.isFinite(lastAttempt) && now.getTime() - lastAttempt < USAGE_RETRY_INTERVAL_MS) return null;
    next.lastAttemptAt = now.toISOString();
    if (!writeState(file, next)) return null;

    const payload: UsagePayload = {
      schema: 1,
      event,
      tool,
      version: version(toolVersion),
      os: token(deps.platform ?? process.platform),
      arch: token(deps.arch ?? process.arch),
      env: isCi(env) ? 'ci' : 'dev',
      internal: isInternal(env, state),
      install_id: next.installId!,
    };
    const endpoint = env['ASHLR_TELEMETRY_ENDPOINT']?.trim() || USAGE_PING_ENDPOINT;
    if (deps.fetch !== undefined) {
      const res = await deps.fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }).catch(() => null);
      if (!res || res.status >= 500) return null;
      // Delivered (or permanently rejected): record it so the next ping is a week away.
      if (event === 'install') next.installSentAt = now.toISOString();
      next.lastActiveAt = now.toISOString();
      writeState(file, next);
      return payload;
    }
    // Production path: a detached sender owns the POST and the delivered
    // bookkeeping, so a command never waits on the network to exit. The
    // lastAttemptAt row above already throttles a lost send to one retry an
    // hour — the same bound an inline failure produced.
    const send = deps.spawnSender ?? ((p, f) => spawnUsagePingSender(p, f));
    return send(payload, file) ? payload : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Detached sender process
// ---------------------------------------------------------------------------

/**
 * Build the argv that runs the usage-ping sender for the current runtime.
 * `moduleUrl` is usage-ping's own import.meta.url — the same three-way split
 * as probeHelperArgv: tsx sources go through the tsx loader, bundled
 * single-file binaries re-enter on the flag, and compiled trees spawn the
 * sibling process module by path.
 */
export function usagePingSendArgv(moduleUrl: string): string[] {
  if (moduleUrl.endsWith('/usage-ping.ts')) {
    const loader = pathToFileURL(createRequire(moduleUrl).resolve('tsx/esm/api')).href;
    const source = new URL('./usage-ping-send-process.ts', moduleUrl).href;
    return [process.execPath, '--input-type=module', '--eval',
      `import { register } from ${JSON.stringify(loader)}; register(); await import(${JSON.stringify(source)});`];
  }
  if (bundledIntoSingleFileBinary(moduleUrl)) return [process.execPath, USAGE_PING_SEND_FLAG];
  return [process.execPath, fileURLToPath(new URL('./usage-ping-send-process.js', moduleUrl))];
}

/**
 * Environment the sender process needs: nothing secret-shaped, nothing the
 * send does not use. HOME/TMPDIRS and the Windows runtime variables keep the
 * child booting; CA and proxy variables keep the POST reachable behind
 * corporate egress; the opt-out variables let the sender re-check them (the
 * parent already decided, but a stale payload must not outlive an opt-out);
 * ASHLR_TELEMETRY_ENDPOINT keeps a configured override honored in the child.
 * PAYLOAD and STATE carry the send across the boundary.
 */
const CHILD_ENV_PASSTHROUGH: readonly string[] = [
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'PATHEXT', 'ComSpec', 'OS',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'APPDATA', 'LOCALAPPDATA', 'USERNAME',
  'TMPDIR', 'TMP', 'TEMP', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME',
  'NODE_COMPILE_CACHE', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'ASHLR_HOME', 'ASHLR_VERSION', 'ASHLR_TELEMETRY_ENDPOINT',
  'ASHLR_TELEMETRY', 'DO_NOT_TRACK', 'VITEST', 'NODE_ENV',
];

export function usagePingChildEnv(
  payload: UsagePayload,
  stateFile: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_PASSTHROUGH) {
    const value = env[key];
    if (value !== undefined) child[key] = value;
  }
  child[USAGE_PING_PAYLOAD_ENV] = JSON.stringify(payload);
  child[USAGE_PING_STATE_ENV] = stateFile;
  return child;
}

/**
 * Spawn the detached sender and let it go: `detached` + `unref` + ignored
 * stdio means it keeps no handle of ours and we keep none of its — the
 * command's process exits as soon as its own work drains, and the sender
 * finishes the POST in the background. A spawn failure reports `false` so the
 * caller leaves the last-attempt throttle in place and moves on.
 */
export function spawnUsagePingSender(payload: UsagePayload, stateFile: string): boolean {
  try {
    const argv = usagePingSendArgv(import.meta.url);
    const child = spawn(argv[0]!, argv.slice(1), {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: usagePingChildEnv(payload, stateFile),
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Strict shape check on the payload that crossed the process boundary. */
function isUsagePayload(value: unknown): value is UsagePayload {
  return isRecord(value) && value.schema === 1 &&
    (value.event === 'install' || value.event === 'active') &&
    typeof value.tool === 'string' && typeof value.version === 'string' &&
    typeof value.os === 'string' && typeof value.arch === 'string' &&
    (value.env === 'dev' || value.env === 'ci') &&
    typeof value.internal === 'boolean' && typeof value.install_id === 'string';
}

/**
 * Sender-side entry: read the payload and state path the parent placed in the
 * environment, POST with the same timeout the inline sender used, and on
 * delivery record installSentAt/lastActiveAt — merged onto the current state
 * so rows the parent or a later run wrote survive. Exit code only; never
 * throws (a sender that fails silently retries at the parent's hourly bound).
 */
export async function usagePingSendMain(
  env: NodeJS.ProcessEnv = process.env,
  doFetch: typeof fetch = fetch,
): Promise<number> {
  try {
    if (telemetryDisabledByEnv(env)) return 0;
    const raw = env[USAGE_PING_PAYLOAD_ENV];
    const stateFile = env[USAGE_PING_STATE_ENV];
    if (!raw || !stateFile || !isAbsolute(stateFile)) return 2;
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return 2; }
    if (!isUsagePayload(payload)) return 2;
    const endpoint = env['ASHLR_TELEMETRY_ENDPOINT']?.trim() || USAGE_PING_ENDPOINT;
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => null);
    if (!res || res.status >= 500) return 1;
    const now = new Date().toISOString();
    const current = readState(stateFile);
    const next: UsageState = {
      ...current,
      installId: current.installId ?? payload.install_id,
      lastActiveAt: now,
    };
    if (payload.event === 'install') next.installSentAt = now;
    writeState(stateFile, next);
    return 0;
  } catch {
    return 1;
  }
}
