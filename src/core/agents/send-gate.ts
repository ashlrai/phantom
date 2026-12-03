/** Fail-closed gates for local probes and outbound agent sends. Never delivers. */
import { join } from 'node:path';
import { realHome } from '../real-home.js';
import { isPaused, probePauseState } from '../comms/pause.js';
import { killSwitchOn, readKillSwitch } from '../sandbox/policy.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  parseCommsConfirmation, parseTeamIdentities, checkSendPolicy,
  type ChannelId, type DeliverResult, type TeamIdentity,
} from './channel-policy.js';

export function localWriteGate(): DeliverResult | null {
  if (killSwitchOn()) return { status: 'refused', reason: 'Kill switch is on.' };
  if (isPaused()) return { status: 'refused', reason: 'Communications are paused.' };
  return null;
}

/** The inspection verdict behind `localWriteGate`, kept instead of collapsed
 * into its boolean projections: `agents bus status`'s `sendGate` section and
 * `agents bus work mine`'s `sendGate` section both report it, so an agent can
 * tell a real kill/pause decision from a source it could not read — both
 * refuse sends, but only one is a decision someone made. Each gate keeps its
 * own inspection verdict rather than collapsing into the other's: an
 * uninspectable KILL sentinel is not a pause, and an unreadable pause.json is
 * not an armed kill switch. Reads the same `realHome()` paths the send path
 * resolves — never a caller's `root` override — and never throws, writes or
 * logs. */
export interface LocalWriteGateProbe {
  /** 'open' neither gate blocks, 'blocked' at least one gate provably
   * refuses (kill active or pause set), 'unknown' no gate provably blocks
   * but at least one source could not be inspected — the send path still
   * fails closed on both, so unknown is never open. */
  state: 'open' | 'blocked' | 'unknown';
  /** Kill-switch sentinel (`readKillSwitch`, the same read `killSwitchOn`
   * projects onto its boolean): 'active' the sentinel is present,
   * 'inactive' proven absent, 'unknown' uninspectable or unsafe — the send
   * gate treats anything but 'inactive' as on. `reason` is the read's own
   * verdict ('present', 'missing', 'uninspectable', 'unsafe'). */
  kill: { state: 'active' | 'inactive' | 'unknown'; reason: string };
  /** Comms soft-pause flag (`probePauseState`, the same inspection
   * `isPaused` fails closed on): 'paused' a valid flag is set, 'clear' the
   * file was inspected and holds no pause, 'unknown' the file could not be
   * inspected — the send gate treats it as paused. `since` is the recorded
   * pause start (epoch ms) when the flag carried one; `reason` is the
   * fail-closed cause when unknown — fixed phrases only, never a path or
   * file contents. */
  pause: { state: 'paused' | 'clear' | 'unknown'; since: number | null; reason: string | null };
}

/** Compose the two gate inspections into the verdict `localWriteGate`
 * enforces. Both readers are total by contract, but each keeps its own try
 * so one throwing probe cannot hide the other's verdict — and an
 * uninspectable source reports unknown, matching the fail-closed rule the
 * send path itself applies (killSwitchOn treats anything but 'inactive' as
 * on, isPaused treats anything but a clean read as paused). 'blocked'
 * needs a positive verdict — kill 'active' or pause 'paused'; an 'unknown'
 * sub-state alone leaves the top level 'unknown' because the send path
 * refuses without the probe being able to say which gate or why it is
 * really engaged. */
export function probeLocalWriteGate(): LocalWriteGateProbe {
  let kill: LocalWriteGateProbe['kill'];
  try {
    const read = readKillSwitch();
    kill = { state: read.state, reason: read.reason };
  } catch {
    kill = { state: 'unknown', reason: 'uninspectable' };
  }
  let pause: LocalWriteGateProbe['pause'];
  try {
    pause = probePauseState();
  } catch {
    pause = { state: 'unknown', since: null, reason: 'could not be checked' };
  }
  const killBlocks = kill.state !== 'inactive';
  const pauseBlocks = pause.state !== 'clear';
  return {
    state: !killBlocks && !pauseBlocks ? 'open'
      : kill.state === 'active' || pause.state === 'paused' ? 'blocked' : 'unknown',
    kill, pause,
  };
}

export function readLocalSendPolicy(): { teamIdentities: TeamIdentity[]; confirmedByMason: boolean } {
  const home = realHome();
  if (!home) return { teamIdentities: [], confirmedByMason: false };
  const directory = join(home, '.ashlr');
  const read = (name: string): string => {
    const result = readStableRegularFile(join(directory, name), {
      anchorPath: directory, maxFileBytes: 64 * 1024, remainingBytes: 64 * 1024,
    });
    return result.ok ? result.text : '';
  };
  return {
    teamIdentities: parseTeamIdentities(read('agent-network.toml')),
    confirmedByMason: parseCommsConfirmation(read('comms.toml')),
  };
}

/** Policy, pause, kill, and secret-shaped text. A null result means the send may proceed. */
export function outboundGate(input: {
  channel: ChannelId;
  recipientId: string;
  text?: string;
  teamIdentities?: readonly TeamIdentity[];
  confirmedByMason?: boolean;
  external?: boolean;
}): DeliverResult | null {
  const blocked = localWriteGate();
  if (blocked) return blocked;
  if (input.text !== undefined && scrubSecrets(input.text) !== input.text) {
    return { status: 'refused', reason: 'Message text is not sendable.' };
  }
  const loaded = input.teamIdentities === undefined || input.confirmedByMason === undefined
    ? readLocalSendPolicy() : null;
  const decision = checkSendPolicy({
    channel: input.channel,
    recipients: [input.recipientId],
    teamIdentities: input.teamIdentities ?? loaded!.teamIdentities,
    confirmedByMason: input.confirmedByMason ?? loaded!.confirmedByMason,
    external: input.external === true,
  });
  return decision.status === 'sent' ? null : decision;
}
