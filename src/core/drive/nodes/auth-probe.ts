import { spawnSync } from 'node:child_process';
import type { NodeAuth } from './state.js';
import { binaryCandidates, executableFile, type ProviderBinaryDeps } from './provider-binary.js';

/** The gh verdict a readiness read can report: probeLocalAuth's three states
 * plus 'absent' — no gh binary resolved at an allowlisted install path or on
 * PATH, so there is nothing to sign in (the same state providerSignIn reports
 * for a provider CLI with no binary). Node records keep NodeAuth's three
 * states; only reads that can act on the difference — the contributor status
 * clause and the join reply's ghSignIn, which name the install fix outright —
 * report 'absent'. */
export type GhAuthVerdict = NodeAuth | 'absent';

/** `gh auth status --json hosts` output bound: the reply is one small
 *  document — a few hundred bytes per configured account — so anything past
 *  this is a check that could not complete, never a verdict. */
const GH_AUTH_MAX_BUFFER = 1024 * 1024;

/** gh's `--json hosts` entry states that prove the stored credential is
 *  dead — gh rejected it or already removed it, and only `gh auth login`
 *  restores sign-in. `refresh_expired` is gh's own removed-credential
 *  state; an `error` entry whose message is an HTTP 401 or the login
 *  lookup's bad-credentials answer is the same verdict. Every other failure
 *  — a 403 rate limit or SSO denial, a 5xx, a DNS, refused or reset
 *  connect, a TLS error, a timeout — leaves the token's validity unproven,
 *  so it can never read as signed-out. */
function ghAuthEntryIsDead(state: unknown, error: unknown): boolean {
  if (state === 'refresh_expired') return true;
  if (state !== 'error' || typeof error !== 'string') return false;
  return /\bHTTP 401\b/i.test(error) || /bad credentials|requires authentication/i.test(error);
}

/** Reduce one `gh auth status --json hosts` body to the verdict. gh exits 0
 *  for every per-account auth issue in --json mode — only a fatal error
 *  (an unreadable config, a flag an old gh does not know) exits non-zero —
 *  so the JSON body, not the exit status, carries the state. `{"hosts":{}}`
 *  is gh's own "not logged into any GitHub hosts" shape and the one body
 *  that proves signed-out outright → 'missing'. Every entry 'success' →
 *  'ok'. A failed entry reads 'missing' only when its state or error proves
 *  the credential dead; any failure that cannot prove that — a transport
 *  or TLS error, a timeout, a 403, an unrecognized shape — leaves the check
 *  incomplete → 'unknown', never a guessed signed-out. Only the verdict
 *  leaves the probe: `login`, `tokenSource` and the rest of each entry stay
 *  inside it, and the token itself is never serialized without --show-token,
 *  which is never passed. */
function ghAuthHostsVerdict(stdout: unknown): GhAuthVerdict {
  let parsed: unknown;
  try { parsed = JSON.parse(String(stdout ?? '')); } catch { return 'unknown'; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
  const hosts = (parsed as Record<string, unknown>)['hosts'];
  if (hosts === null || typeof hosts !== 'object' || Array.isArray(hosts)) return 'unknown';
  const entries: unknown[] = [];
  for (const value of Object.values(hosts)) {
    if (Array.isArray(value)) entries.push(...value);
    else entries.push(value);
  }
  if (entries.length === 0) return 'missing';
  let failed = false;
  let unproven = false;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) { failed = true; unproven = true; continue; }
    const record = entry as Record<string, unknown>;
    if (record['state'] === 'success') continue;
    failed = true;
    if (!ghAuthEntryIsDead(record['state'], record['error'])) unproven = true;
  }
  if (!failed) return 'ok';
  return unproven ? 'unknown' : 'missing';
}

/** Ask this machine's own GitHub CLI whether it is logged in, and whether a
 * gh binary resolved at all. `gh auth status` validates every configured
 * account's token against the API, so its verdict lives in the --json
 * per-account states, not the exit code — a transport failure reads the
 * same "token is invalid" a dead credential does in the human report
 * (cli/cli#12891), while --json keeps the real error on each entry.
 * probeGhAuth reports 'missing' only when gh proves no usable login —
 * zero configured accounts or every failed entry a dead credential — and
 * 'unknown' when the check itself could not complete: a killed or timed-out
 * probe, a fatal gh error, an unparseable body, or any per-account failure
 * that is not provably auth-dead. No token is read, copied, logged or sent
 * anywhere: --show-token is never passed and only the verdict leaves.
 *
 * The binary resolves through the same allowlisted install locations the
 * provider CLIs use: a machine whose environment strips PATH — a sandboxed
 * agent session or a launchd context — still finds an installed `gh` and
 * reports its real login verdict instead of 'unknown'. When no allowlisted
 * binary exists the bare name is spawned, so a `gh` installed somewhere
 * PATH-only keeps working exactly as before — and an ENOENT there is the one
 * case absence is provable: PATH found nothing and the allowlist found
 * nothing, so the verdict is 'absent', not 'unknown'. Every other failure —
 * a resolved binary that would not spawn, a timeout, a signal kill leaving
 * status null — keeps the check unproven and stays 'unknown', never a
 * guessed verdict either way. */
export function probeGhAuth(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): GhAuthVerdict {
  const executable = deps.executable ?? executableFile;
  const binary = binaryCandidates('gh', deps).find(path => executable(path));
  const result = run(binary ?? 'gh', ['auth', 'status', '--json', 'hosts'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
    maxBuffer: GH_AUTH_MAX_BUFFER,
  });
  if (result.error === undefined && result.status !== null) {
    // A clean exit's body carries the verdict; a non-zero exit is a fatal
    // gh error (or a gh too old for --json), never an auth state.
    return result.status === 0 ? ghAuthHostsVerdict(result.stdout) : 'unknown';
  }
  const enoent = result.error !== undefined && (result.error as NodeJS.ErrnoException).code === 'ENOENT';
  return binary === undefined && enoent ? 'absent' : 'unknown';
}

/** The NodeAuth a GhAuthVerdict stores or routes as: 'absent' collapses to
 * 'unknown' because node records validate NodeAuth's three states and a
 * beat's auth field has no absence verdict to carry. Surfaces that only read
 * and report — contributor status, the join reply's ghSignIn — keep the wide
 * verdict instead. */
export function nodeAuthOf(verdict: GhAuthVerdict): NodeAuth {
  return verdict === 'absent' ? 'unknown' : verdict;
}

/** Ask this machine's own GitHub CLI whether it is logged in. The --json
 * per-account states carry the verdict probeGhAuth classifies; output beyond
 * the verdict is discarded and no token is read, copied, logged or sent
 * anywhere. A missing `gh` is 'unknown' (not 'missing') so a node without
 * the CLI is not mistaken for a logged-out one. probeGhAuth's 'absent'
 * collapses to 'unknown' here: node records validate NodeAuth's three states
 * and a beat's auth field has no absence verdict to carry. */
export function probeLocalAuth(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): NodeAuth {
  return nodeAuthOf(probeGhAuth(run, deps));
}
