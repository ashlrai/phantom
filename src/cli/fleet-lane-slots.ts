import { buildFleetLiveSnapshot } from '../core/verse/fleet-live-api.js';
import { STALE_STANDING_TICK_REASON } from '../core/fleet/fleet-types.js';
import { brandBadge, terminalColor } from '../core/brand/registry.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { readFleetLiveReplica, refreshFleetReplicaOnRead, stampLocalFleetSnapshot } from '../core/fleet/fleet-replica.js';

const usage = `Usage: phm fleet lane-slots [--json]
Read current standing lane slots, even during mirror prep. Unobserved capacity is unknown.`;

/** The Fleet screen's slot observation, through the same API projection. */
export async function cmdFleetLaneSlots(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  // Every sibling lane report names the refused shape on stderr; a silent
  // exit 2 leaves a first-run operator or agent guessing which flag broke.
  // --json can sit after the flag that fails, so the refusal reads it off raw
  // argv — the same rule the sibling fleet report family follows.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.lane-slots.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage); return 2;
  }
  await refreshFleetReplicaOnRead();
  const replica = readFleetLiveReplica();
  const local = replica ? null : await buildFleetLiveSnapshot();
  const snapshot = replica ?? stampLocalFleetSnapshot(local!.snapshot);
  const laneSlotsObserved = local ? local.laneSlotsObserved : snapshot.laneSlotsObserved;
  const lanes = snapshot.lanes.map(lane => ({ ...lane,
    slots: laneSlotsObserved === false || lane.capReason === STALE_STANDING_TICK_REASON ? null : lane.slots,
  }));
  const result = sanitizePublicJson({ schema: 'fleet.lane-slots.v1', readOnly: true, source: snapshot.source, lanes });
  const color = terminalColor();
  console.log(args.includes('--json') ? JSON.stringify(result)
    : [
      ...(snapshot.source ? [`Source: ${snapshot.source.machine ?? 'unknown'}, as of ${snapshot.source.asOf ?? 'unknown'}.`] : []),
      ...lanes.map(lane => `${brandBadge(lane.lane, color)}${lane.lane}: ${lane.slots ?? 'unknown'} slots, ${lane.busy ?? 'unknown'} working${snapshot.source && lane.capReason ? ` — ${lane.capReason}` : ''}`),
    ].join('\n'));
  return 0;
}
