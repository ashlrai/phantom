import { spawnSync } from 'node:child_process';
import type { NodeAuth } from './state.js';
import { binaryCandidates, executableFile, type ProviderBinaryDeps } from './provider-binary.js';

/** Ask this machine's own GitHub CLI whether it is logged in. Only the exit status is read:
 * output is discarded and no token is read, copied, logged or sent anywhere. A missing
 * `gh` is 'unknown' (not 'missing') so a node without the CLI is not mistaken for a logged-out one.
 *
 * The binary resolves through the same allowlisted install locations the provider
 * CLIs use, never a bare PATH lookup: a node whose environment strips PATH — a
 * sandboxed agent session or a launchd context — still finds an installed `gh`
 * and reports its real login verdict instead of 'unknown'. When no allowlisted
 * binary exists the bare name is spawned, so a `gh` installed somewhere PATH-only
 * keeps working exactly as before. */
export function probeLocalAuth(run: typeof spawnSync = spawnSync, deps: ProviderBinaryDeps = {}): NodeAuth {
  const executable = deps.executable ?? executableFile;
  const binary = binaryCandidates('gh', deps).find(path => executable(path));
  const result = run(binary ?? 'gh', ['auth', 'status'], { stdio: 'ignore', timeout: 5_000 });
  if (result.error) return 'unknown';
  return result.status === 0 ? 'ok' : 'missing';
}
