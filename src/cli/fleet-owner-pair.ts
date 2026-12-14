/**
 * `ashlr fleet owner-pair` — the iMessage owner-pairing status on the fleet
 * surface: the same `readOwnerPairStatus` projection `phm owner pair
 * status [--json]`, the isolated fleet server's `fleet_owner_pair` and the
 * native `ashlr_comms_owner_pair` tool serve through the one shared
 * adapter, so the surfaces can never disagree. One read-only
 * `owner-pair.status.v1` answers "is Mason's iMessage handle bound, is a
 * pairing invitation still waiting for its YES, or did it expire or
 * stop" — `state` one of `not-paired`, `waiting`, `paired` or `unknown`
 * (unknown when the pairing state file exists but cannot be read or
 * parsed, because a pending YES wait or auto-invite guard it may hide
 * stays unknown and is never reported as `not-paired`; a bound owner
 * still reads `paired` because the binding lives in agent-network.toml,
 * not the state file), the same one plain `line` the CLI prints, `since`
 * and `sent` on a live wait and `confirmed` false when the handle is
 * bound but comms.toml does not confirm it yet. The bound handle surfaces
 * only as its last two characters — never the full handle — and a waiting
 * read reports only how many own handles the pairing text went to. The
 * gap this closes: the unified comms inbox's `owner-pair-waiting` item
 * deep-links `phm owner pair status`, a spelling an agent confined to
 * `ashlr fleet` could not run — `fleet comms-status`'s per-channel
 * adapter rollup reports configured/enabled/halted but not the pairing
 * lifecycle, `fleet channel-health` folds pairing into one bridge
 * verdict, so none answered the pairing question in one call. The owner
 * config dir stays server-owned — `fixedOwnerConfigDir` resolves the
 * real account home and cannot be retargeted by HOME or ASHLR_* variables,
 * the same root `phm owner pair status` and both MCP tools read — and no
 * caller root, path or clock is accepted. `phm owner pair imessage` and
 * `phm owner unpair imessage` stay the human pair writes: pairing needs
 * Mason's YES and this verb starts nothing. Read-only: the projection
 * joins the owner-settings, comms-limits and pairing-state reads, writes
 * nothing, sends nothing, pairs nothing and polls nothing; a throwing
 * read propagates the same way `phm owner pair status` does — never an
 * invented paired or not-paired verdict.
 */
import { fixedOwnerConfigDir } from '../core/comms/owner-channel.js';
import { readOwnerPairStatus, type OwnerPairStatusV1 } from '../core/comms/owner-pair.js';

const usage = `Usage: ashlr fleet owner-pair [--json]

The fleet spelling of \`phm owner pair status\` — the same
readOwnerPairStatus projection the isolated fleet server's
fleet_owner_pair and the native ashlr_comms_owner_pair tools serve, so
the surfaces can never disagree: one owner-pair.status.v1 read
answering whether Mason's iMessage handle is bound, a pairing
invitation is still waiting for its YES, or it expired or stopped.
state is not-paired | waiting | paired | unknown — unknown when the
pairing state file exists but cannot be read or parsed (a pending YES
wait or auto-invite guard it may hide stays unknown, never reported as
not-paired); the default output is the same one plain line \`phm owner
pair status\` prints and --json prints the owner-pair.status.v1 object
verbatim: since/sent on a live wait, confirmed false when the bound
handle is not yet confirmed in comms.toml, the handle masked to its
last two characters. The owner config dir stays server-owned
(fixedOwnerConfigDir — the real account home, never retargeted by
HOME or ASHLR_* variables) and \`phm owner pair imessage\`/\`phm owner
unpair imessage\` stay the human pair writes this read-only verb never
runs. Read-only — it writes nothing, sends nothing, pairs nothing and
polls nothing; exit 0 on a successful read, 2 on usage.`;

export interface FleetOwnerPairDeps {
  /** The status read; tests inject a bound read or a spy. Production resolves the same server-owned root `phm owner pair status` does. */
  status?: () => OwnerPairStatusV1;
  output?: (text: string) => void;
  error?: (text: string) => void;
}

export async function cmdFleetOwnerPair(args: string[], deps: FleetOwnerPairDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs, ahead of the argument check so a
  // help token can never be mistaken for a value.
  if (args.includes('--help') || args.includes('-h')) { output(usage); return 0; }
  // The status read takes no arguments but --json — the same surface
  // `phm owner pair status [--json]` offers; every other token is a
  // usage error. A refused read answers --json with the standard command
  // envelope on stdout — {schemaVersion, command, readOnly,
  // error:{code,message,fix}} — the same shape the dispatcher-gated fleet
  // verbs print, so a --json consumer never parses prose on stderr for
  // the verdict. --json is read off raw argv because the failing token
  // can precede it.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) output(JSON.stringify({ schemaVersion: 1, command: 'owner-pair', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet owner-pair --help' } }));
    error(usage);
    return 2;
  }
  const status = (deps.status ?? (() => readOwnerPairStatus(fixedOwnerConfigDir())))();
  if (args[0] === '--json') output(JSON.stringify(status));
  else output(status.line);
  return 0;
}
