/**
 * Plain-words readiness note for a pool `phm node join` that registered but
 * reports `ready: false`. The enrollment reply already carries `lanes`,
 * `capacity` and `ready`; this names why the node will sit idle and the one
 * fix, mirroring the standalone join's empty-sign-in note and the worker's
 * `no-local-provider-login` hold. A ready join returns undefined and stays
 * quiet — the same rule the other join notes follow.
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
    notes.push(`This machine's capacity is held (${HELD_WORDS[capacity.held] ?? capacity.held}), so it takes no work until the hold clears. Re-check with: phm node measure`);
  }
  return notes.length === 0 ? undefined : notes.join(' ');
}
