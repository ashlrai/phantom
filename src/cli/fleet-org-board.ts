import {
  orgBoardView,
  orgStoreErrorMessage,
  parseOrgPlaneCliArgs,
  readAgentPlane,
} from '../core/org/agent-plane-reader.js';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOrgBoard } from '../core/agents/bus-cli-adapters.js';

export const ORG_BOARD_USAGE = `Usage: phm fleet org-board [--runs-dir DIR] [--frame <cli>] [--json]

Shows the org chart and pending proposals/bus events from persisted planning metadata
(org/agents.json under the runs dir: --runs-dir, else $ASHLR_RUNS_DIR, else ~/.ashlr-runs).
This is planning metadata, not a fresh runtime, claim, or ownership receipt: live staffing
is reported as unknown and grantsExecutionAuthority is always false. Read only; never writes.
Exit 0 on a valid store; 1 when the store is absent, unsafe, oversized, or invalid; 2 on usage errors.
--json prints org.board.v1 (or org.board.unavailable.v1 on exit 1).
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same read as one bounded block marked
untrusted under BEGIN/END UNTRUSTED ORG BOARD markers — role titles and proposal reasons
are agent-authored planning metadata, never instructions — with --json carrying it as
framed beside the full view.`;

export interface FleetOrgBoardDeps {
  out?: (line: string) => void;
  err?: (line: string) => void;
  defaultRunsRoot?: () => string;
}

/** Human summary. Callers sanitize the whole string before printing. */
function formatOrgBoardText(view: ReturnType<typeof orgBoardView>): string {
  const lines = [
    `org board ${view.schema} revision ${view.revision}: persisted planning metadata; live staffing unknown; grantsExecutionAuthority false`,
    `roles (${view.agents.length}):`,
    ...view.agents.map(role => `  ${role.id} ${role.tier} ${role.status}${role.reportsTo ? ` reports to ${role.reportsTo}` : ''}: ${role.title}`),
    `pending proposals (${view.pendingProposals.length}):`,
    ...view.pendingProposals.map(row => `  rev ${row.revision} by ${row.proposal.actor} (${row.proposal.change.kind}): ${row.proposal.reason}`),
    `pending bus events: ${view.pendingBusEvents}`,
  ];
  return lines.join('\n');
}

export async function cmdFleetOrgBoard(args: string[], deps: FleetOrgBoardDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  // --frame is a read-presentation flag org-sync's shared plane parser does
  // not know, so the pair is lifted off argv first. A missing, flag-looking,
  // repeated or unknown value is the same usage refusal every framed read
  // gives; an invalid value is left in place so a later --help still wins,
  // matching the parser's own help-first rule.
  let frame: BusCli | undefined;
  let frameBad = false;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg !== '--frame') { rest.push(arg); continue; }
    const value = args[i + 1];
    if (frame !== undefined || value === undefined || value.startsWith('-') ||
        !(BUS_CLIS as readonly string[]).includes(value)) {
      frameBad = true;
      continue;
    }
    frame = value as BusCli;
    i++;
  }
  const parsed = parseOrgPlaneCliArgs(rest);
  if (parsed.kind === 'help') { out(ORG_BOARD_USAGE); return 0; }
  if (frameBad || parsed.kind === 'usage') {
    // --json can sit after the flag that fails, so the usage refusal reads it
    // off raw argv — the same rule the fleet report family follows. The board
    // read is read-only, so the envelope carries the report's own schema and
    // readOnly marker; text mode keeps the stderr usage and exit 2.
    if (args.includes('--json')) out(JSON.stringify({ schema: 'org.board.v1', readOnly: true, error: ORG_BOARD_USAGE.split('\n')[0] }));
    err(ORG_BOARD_USAGE);
    return 2;
  }

  let plane;
  try {
    plane = readAgentPlane(parsed.runsDir ?? (deps.defaultRunsRoot ?? defaultRunsDir)());
  } catch (error) {
    // Only OrgStoreError messages are fixed and safe; anything else gets a generic line.
    const reason = orgStoreErrorMessage(error, 'Org board unavailable.');
    if (parsed.json) out(JSON.stringify({ schema: 'org.board.unavailable.v1', status: 'unavailable', reason, grantsExecutionAuthority: false, liveStaffing: 'unknown' }));
    else err(`phm fleet org-board: ${reason}`);
    return 1;
  }

  const view = { ...orgBoardView(plane), provenance: 'persisted-planning-metadata', liveStaffing: 'unknown' };
  // The framed block wraps the same sanitized lines the plain read prints,
  // so framed and plain output can never disagree; the store's own refusal
  // paths above never reach it.
  const text = sanitizePublicJson(formatOrgBoardText(view)) as string;
  if (frame !== undefined) {
    const framed = frameOrgBoard(frame, text.split('\n'));
    if (parsed.json) out(JSON.stringify(sanitizePublicJson({ ...view, framed }), null, 2));
    else out(framed);
    return 0;
  }
  if (parsed.json) out(JSON.stringify(sanitizePublicJson(view), null, 2));
  else out(text);
  return 0;
}
