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

/** The one `gh auth status --json hosts` read every gh verdict shares:
 *  binary resolution through the same allowlisted install locations the
 *  provider CLIs use (a PATH-stripped agent session or launchd context
 *  still finds an installed `gh`), then a single bounded spawn. When no
 *  allowlisted binary exists the bare name is spawned, so a `gh` installed
 *  somewhere PATH-only keeps working exactly as before. No token is ever
 *  requested: --show-token is never passed and only the verdicts leave.
 *  Returns the resolved binary (undefined when the bare name was spawned —
 *  the one case a spawn ENOENT proves absence) beside gh's raw result for
 *  the caller's classifier. */
function ghAuthStatus(run: typeof spawnSync, deps: ProviderBinaryDeps) {
  const executable = deps.executable ?? executableFile;
  const binary = binaryCandidates('gh', deps).find(path => executable(path));
  const result = run(binary ?? 'gh', ['auth', 'status', '--json', 'hosts'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
    maxBuffer: GH_AUTH_MAX_BUFFER,
  });
  return { binary, result };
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
  const { binary, result } = ghAuthStatus(run, deps);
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

/** The OAuth-scope verdict a readiness read can report for the credential gh
 * resolves github.com commands to: 'ok' the deciding entry's `scopes` list
 * carries `repo` or `public_repo` — the write scope `gh repo fork`,
 * `gh pr create` and a gh-credential-helper `git push` need on this public
 * repository (`repo` implies `public_repo`; `public_repo` alone covers
 * fork and pull-request writes on public repos), 'missing' the scopes list
 * is proven and carries neither, 'unknown' the check itself could not
 * complete — no deciding credential identifiable, a non-success entry, a
 * scopes field that is absent, empty or not a string (a fine-grained
 * personal access token reports no OAuth scopes at all, so its permissions
 * can be neither confirmed nor ruled out), a malformed body or a probe
 * that could not run — never a verdict either way. */
export type GhScopesVerdict = 'ok' | 'missing' | 'unknown';

/** The scopes that satisfy the fork pull-request path's writes on the
 * public canonical repository: full `repo` (which implies `public_repo`)
 * or `public_repo` alone — GitHub's own scope docs define it as read/write
 * access to public repositories, covering fork creation and pull-request
 * writes without granting private-repository access. */
const GH_WRITE_SCOPES: ReadonlySet<string> = new Set(['repo', 'public_repo']);

/** Reduce one `gh auth status --json hosts` body to the scope verdict for
 * github.com — the only host the contribution path writes to. Each host's
 * entry list can hold several credentials (a GH_TOKEN/GITHUB_TOKEN
 * environment token beside the stored login), and gh marks the one its
 * commands actually resolve `active: true` — the environment token wins
 * over the keyring login, so the stored login's scopes say nothing about
 * what `gh repo fork` will send. The deciding entry is the single active
 * one; a body with no active marker falls back to a single-entry host
 * (its one credential is the answer by construction) and anything else —
 * several entries and none marked, several marked — cannot prove which
 * credential commands use, honestly 'unknown'. Only the verdict leaves
 * the probe: logins, token sources and scope lists stay inside it. */
function ghScopesHostsVerdict(stdout: unknown): GhScopesVerdict {
  let parsed: unknown;
  try { parsed = JSON.parse(String(stdout ?? '')); } catch { return 'unknown'; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
  const hosts = (parsed as Record<string, unknown>)['hosts'];
  if (hosts === null || typeof hosts !== 'object' || Array.isArray(hosts)) return 'unknown';
  const github = (hosts as Record<string, unknown>)['github.com'];
  const entries: unknown[] = Array.isArray(github) ? [...github] : github === undefined || github === null ? [] : [github];
  const records = entries.filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object' && !Array.isArray(e));
  if (records.length !== entries.length) return 'unknown';
  const active = records.filter(e => e['active'] === true);
  let deciding: Record<string, unknown> | null = null;
  if (active.length === 1) deciding = active[0]!;
  else if (active.length === 0 && records.length === 1) deciding = records[0]!;
  if (deciding === null || deciding['state'] !== 'success') return 'unknown';
  const scopes = deciding['scopes'];
  // A missing, empty or non-string scopes field is gh's "this credential
  // reports no OAuth scopes" — the fine-grained-token shape — never a
  // proven absence: 'unknown' stays unknown. A non-empty list IS the
  // proven grant set, so a list without a write scope reads 'missing'.
  if (typeof scopes !== 'string' || scopes.trim().length === 0) return 'unknown';
  const granted = scopes.split(',').map(s => s.trim().toLowerCase()).filter(s => s.length > 0);
  if (granted.length === 0) return 'unknown';
  return granted.some(s => GH_WRITE_SCOPES.has(s)) ? 'ok' : 'missing';
}

/** Ask this machine's own GitHub CLI which OAuth scopes the credential it
 * resolves for github.com carries — the authorization half `gh auth
 * status`'s sign-in verdict cannot see: a token can validate ('ok') yet
 * lack the `repo`/`public_repo` scope `gh repo fork`, `gh pr create` and
 * gh-helper pushes need, and a GH_TOKEN/GITHUB_TOKEN environment token
 * shadows the stored login gh prefers, so the stored login's scopes are
 * not the answer either — the `active` entry is. Runs the same
 * `gh auth status --json hosts` probeGhAuth does through the same
 * allowlisted binary resolution; only the verdict leaves, so no login,
 * token source or scope list is ever reported. Every failure — no binary,
 * a spawn error, a non-zero exit, an unparseable or ambiguous body —
 * degrades to 'unknown', never a verdict: the caller emits the field only
 * beside a working ghAuth 'ok', where 'unknown' reads as the fine-grained
 * -token case it usually is. */
export function probeGhScopes(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): GhScopesVerdict {
  try {
    const { result } = ghAuthStatus(run, deps);
    if (result.error !== undefined || result.status !== 0) return 'unknown';
    return ghScopesHostsVerdict(result.stdout);
  } catch { return 'unknown'; }
}

/** status's one-read gh report: the sign-in verdict and the credential's
 *  scope verdict answered by ONE `gh auth status --json hosts` spawn.
 *  `gh auth status` validates the resolved credential against GitHub's API
 *  on every invocation — the per-verdict probes pay that call twice per
 *  status run when gh is signed in — and both classifiers read the same
 *  `--json hosts` body, so one spawn loses nothing: `auth` keeps
 *  probeGhAuth's classification verbatim (including 'absent' when no gh
 *  binary resolved and PATH found none) and `scopes` keeps probeGhScopes'
 *  (ok/missing only from a successful body, every failure 'unknown'). A
 *  spawn that throws propagates exactly like probeGhAuth — the caller
 *  degrades each field to 'unknown' — while the scope half of a failed
 *  read is 'unknown' by construction, matching probeGhScopes. */
export interface GhAuthScopesReport {
  auth: GhAuthVerdict;
  scopes: GhScopesVerdict;
}

export function probeGhAuthScopes(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): GhAuthScopesReport {
  const { binary, result } = ghAuthStatus(run, deps);
  let auth: GhAuthVerdict;
  if (result.error === undefined && result.status !== null) {
    auth = result.status === 0 ? ghAuthHostsVerdict(result.stdout) : 'unknown';
  } else {
    const enoent = result.error !== undefined && (result.error as NodeJS.ErrnoException).code === 'ENOENT';
    auth = binary === undefined && enoent ? 'absent' : 'unknown';
  }
  const scopes: GhScopesVerdict = result.error === undefined && result.status === 0
    ? ghScopesHostsVerdict(result.stdout)
    : 'unknown';
  return { auth, scopes };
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
