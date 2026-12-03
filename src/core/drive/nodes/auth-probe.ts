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

/** Ask this machine's own GitHub CLI whether it is logged in, and whether a
 * gh binary resolved at all. Only the exit status is read: output is
 * discarded and no token is read, copied, logged or sent anywhere.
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
  const result = run(binary ?? 'gh', ['auth', 'status'], { stdio: 'ignore', timeout: 5_000 });
  if (result.error === undefined && result.status !== null) return result.status === 0 ? 'ok' : 'missing';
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

/** Ask this machine's own GitHub CLI whether it is logged in. Only the exit status is read:
 * output is discarded and no token is read, copied, logged or sent anywhere. A missing
 * `gh` is 'unknown' (not 'missing') so a node without the CLI is not mistaken for a logged-out one.
 * probeGhAuth's 'absent' collapses to 'unknown' here: node records validate
 * NodeAuth's three states and a beat's auth field has no absence verdict to carry. */
export function probeLocalAuth(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): NodeAuth {
  return nodeAuthOf(probeGhAuth(run, deps));
}
