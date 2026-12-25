/**
 * Plain-words notes for a pool `phm node join` enrollment reply. The reply
 * already carries `lanes`, `capacity` and `ready`; poolJoinReadinessNote
 * names why a registered-but-not-ready node will sit idle and the one fix,
 * mirroring the standalone join's empty-sign-in note and the worker's
 * `no-local-provider-login` hold — a ready join returns undefined and stays
 * quiet, the same rule the other join notes follow. poolJoinCapsHint and
 * poolJoinCapsNote cover the other first-run gap a join can still have:
 * community agent CLIs installed on the machine that the advertised lanes
 * did not claim — the same installedClis/capsHint pair the standalone join
 * reports, with the explicit re-join command that keeps the probed lanes
 * and adds them.
 */
import type { NodeCapacity } from './capacity.js';

/** Plain words for every hold `readNodeCapacity` can report; an unknown code
 * (a newer writer) falls back to the code itself rather than a guess. */
const HELD_WORDS: Record<string, string> = {
  'memory-unmeasured': 'memory not measured',
  'memory-pressure': 'memory pressure',
  'disk-unmeasured': 'disk not measured',
  'disk-pressure': 'disk pressure',
  'cpu-unmeasured': 'cpu not measured',
  'cpu-pressure': 'cpu pressure',
  'host-slots-unmeasured': 'host job slots not measured',
  'host-slots-exhausted': 'host job slots exhausted',
};

/** The note for a registered-but-not-ready join, or undefined when ready.
 * `options.installedClis` names the community agent CLIs file-presence found
 * on this machine (the same probe the standalone join's `installedClis`
 * reply runs): a member whose only agent tools are aider, gemini or the
 * other measured harnesses still has a way onto the pool — an explicit join
 * advertises exactly the caps it names — so the empty-lanes note names them
 * and prints that command instead of leaving "sign in to codex or claude"
 * as the only offered fix. `options.nodeId` fills the command's required
 * --node; without it the command keeps the <id> placeholder. */
export function poolJoinReadinessNote(lanes: readonly string[], capacity: NodeCapacity,
  options?: { installedClis?: readonly string[]; nodeId?: string }): string | undefined {
  const notes: string[] = [];
  if (lanes.length === 0) {
    const clis = options?.installedClis ?? [];
    const installed = clis.length === 0 ? ''
      : ` Agent CLIs installed on this machine that --caps can advertise: ${clis.join(', ')} — installed is not signed in, so each CLI still needs its own login.`;
    const node = options?.nodeId ?? '<id>';
    const caps = clis.length === 0 ? '<cap[,cap]>' : clis.join(',');
    notes.push(`No codex or claude sign-in and no enabled local model lane was detected on this machine, so the join advertised no capabilities.${installed} ` +
      `An explicit join can advertise any capability name instead: phm node join --node ${node} --caps ${caps} --slots ${capacity.slots} --json. ` +
      'Sign in to a provider CLI or configure a local model lane, then re-run: phm node join --json');
  }
  if (capacity.held !== null) {
    notes.push(`This machine's capacity is held (${capacity.reason ?? HELD_WORDS[capacity.held] ?? capacity.held}), so it takes no work until the hold clears. Re-check with: phm node measure`);
  }
  return notes.length === 0 ? undefined : notes.join(' ');
}

/** The `--caps` value a pool join's explicit re-join uses to keep every lane
 * the enrollment probe advertised and add the installed community CLIs —
 * sorted union under the same `capsHint` field name the standalone join's
 * reply carries. Unlike the standalone hint this list must carry the probed
 * local-model caps too: the pool-side join takes `--caps` verbatim and
 * re-derives nothing, so dropping them would narrow the advertisement.
 * Null when the installed-CLI probe found nothing — there is no hint to give. */
export function poolJoinCapsHint(lanes: readonly string[], installedClis: readonly string[]): string | null {
  return installedClis.length === 0 ? null : [...new Set([...lanes, ...installedClis])].sort().join(',');
}

/** Plain words for the community agent CLIs a registered pool join left
 * unadvertised: file-presence found on this machine while the probed lanes
 * claimed none of them. Returns undefined when there is nothing to add —
 * no installed CLIs, or no probed lanes (the readiness note's empty-lanes
 * branch already names the explicit join in that case, so a second note
 * would print the same command twice). The command keeps the probed lanes
 * because `--caps` replaces the whole advertisement pool-side;
 * `options.nodeId` fills the required --node and `options.slots` the
 * measured --slots, with the same `<id>` fallback the readiness note
 * uses. */
export function poolJoinCapsNote(lanes: readonly string[], installedClis: readonly string[],
  options?: { nodeId?: string; slots?: number }): string | undefined {
  if (lanes.length === 0) return undefined;
  const caps = poolJoinCapsHint(lanes, installedClis);
  if (caps === null) return undefined;
  const node = options?.nodeId ?? '<id>';
  const slots = options?.slots;
  return `Agent CLIs installed on this machine that --caps can advertise: ${installedClis.join(', ')} — installed is not signed in, so each CLI still needs its own login. ` +
    `To advertise them too while keeping the probed lanes: phm node join --node ${node} --caps ${caps}${slots === undefined ? '' : ` --slots ${slots}`} --json`;
}
