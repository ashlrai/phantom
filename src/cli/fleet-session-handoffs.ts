/**
 * Read-only session-handoff journal reads — the same
 * `readAgentBusSessionHandoff`/`readAgentBusSessionHandoffs`
 * projections `phm checkpoint handoff show|list`, the isolated fleet
 * server's `fleet_session_handoff`/`fleet_session_handoffs` and the
 * native `ashlr_agent_bus_session_handoff`/`ashlr_agent_bus_session_handoffs`
 * MCP tools serve, so the surfaces can never disagree. An open
 * session-handoff checkpoint is resumable work: `agents bus work mine`'s
 * `sessions` section and the unified comms inbox's `session-handoff`
 * source already rank every open journal as pending items — job, lane,
 * repo, signal, state and HEAD — but neither carries the packet itself,
 * and the inbox's deep links name `phm checkpoint handoff show|list`,
 * spellings an agent confined to `ashlr fleet` could not run. This verb
 * is the journal read itself on the fleet surface: `list` answers "which
 * checkpoints across this computer's journals await resume or failover"
 * with the identical `state`/`job`/`lane`/`repo`/`signal`/`pressure`/
 * `capabilities`/`model`/`tier`/`needs`/`since`/`before`/`key` filter
 * grammar `phm checkpoint handoff list` flags and both MCP arg parsers
 * share, and `show <job>` answers "where did that worker stop" with the
 * latest validated revision's checkpoint projection — goal, plan, files
 * touched, decisions, evidence, next action, lane, model, tier, needs
 * and `repoState.head`. Every value validates through
 * `parseAgentBusSessionHandoffsArgs`/`parseAgentBusSessionHandoffArgs`,
 * the same validators the MCP tools run — the CLI positional and the MCP
 * `job`/filter arguments can never disagree on the `handoffId` grammar or
 * a filter's meaning. The runs root stays server-owned: the shared reads
 * resolve `~/.ashlr-runs` under the process home exactly as the fleet
 * tools have always done, so there is no `--root`, `--runs-dir`, `--home`
 * or clock flag a caller could retarget — `phm checkpoint handoff`'s
 * `<runs-dir>` positional and `save|plan|failover|resume` writes stay on
 * their own spellings, and a write-looking token is a usage error here,
 * never a silently dropped argument. Output is the same document the MCP
 * tools return — `{v, authority, asOf, note}` plus the
 * `session-handoff.list.v1`/checkpoint payload with `status` keeping the
 * journal's own honesty (`ok`/`missing` verified-absent on list,
 * `ok`/`none` verified-absent on show, `unavailable` with a fixed reason
 * — never an invented empty index or checkpoint, never raw parser or IO
 * diagnostics) — so `--json` prints it verbatim; `show --frame <cli>`
 * prints the checkpoint as one bounded untrusted block under the shared
 * SESSION HANDOFF markers (a never-completing or absent read frames
 * nothing — `list` projects no authored text, so it takes no frame, the
 * same rule `phm checkpoint handoff list` keeps) with `--json` carrying
 * it as `framed` beside the full document. Checkpoint goal, plan,
 * decisions, evidence and next-action fields are agent-authored untrusted
 * data the caller interprets — the `repoState.root` absolute host path
 * and opaque `contextDigest` stay dropped exactly as the fleet server has
 * always dropped them — and the reads grant no claim, resume, failover,
 * merge, push, spend or dispatch authority. Exit 0 read, 1 unavailable,
 * 2 usage.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameSessionHandoff } from '../core/agents/bus-cli-adapters.js';
import {
  parseAgentBusSessionHandoffArgs, parseAgentBusSessionHandoffsArgs,
  readAgentBusSessionHandoff, readAgentBusSessionHandoffs,
} from '../core/agents/session-handoff-mcp.js';

const usage = `Usage: ashlr fleet session-handoffs list [--state open|completed] [--job <id>] [--lane <id>] [--repo <owner/name>] [--signal <kind>] [--pressure] [--capabilities <id>]... [--model <id>] [--tier <fast|mid|work|frontier>] [--needs <id>]... [--since <15m|2h|1d|ISO|epoch-ms>] [--before <15m|2h|1d|ISO|epoch-ms>] [--key <claimKey>] [--json]
Usage: ashlr fleet session-handoffs show <job> [--frame <cli>] [--json]
The read-only checkpoint-journal verbs only — save, plan, failover, resume
and the runs-dir positional stay on \`phm checkpoint handoff\`. list takes
the identical filter grammar the CLI flags and both MCP arg parsers share:
--state open|completed, --job/--lane handoff ids, --repo an owner/name slug
(case-insensitive), --signal one wire kind, --pressure the same
handoffPressure verdict planSessionFailover applies, --capabilities a
repeatable capability id set (a checkpoint matches when every need it
declares is covered — the planSessionResume admission rule), --model the
recorded model id, --tier fast|mid|work|frontier matched against the
entry's minTier, --needs a repeatable need id set (the dual: which
checkpoints a capability is blocking), --since/--before the shared
[since, before) window on each entry's revision time and --key a v2 claim
key (repo:, path:, queue: or pr:) overlapping the checkpoint's
queue:<job>/repo:<repo> resume claim keys. list projects no authored text,
so it takes no --frame; show validates <job> through the same handoffId
grammar and --frame <cli> (${BUS_CLIS.join(', ')}) prints the checkpoint
as one bounded untrusted block under BEGIN/END UNTRUSTED SESSION HANDOFF
markers. The runs root stays server-owned (~/.ashlr-runs) — no --root,
--runs-dir or clock retarget.`;

/** The read ops — every other first token is a usage error. */
const OPS = new Set(['list', 'show']);
/** The list verb's repeatable value flags — each occurrence accumulates. */
const LIST_REPEAT_FLAGS = new Set(['--capabilities', '--needs']);
/** The list verb's single-occurrence value flags. */
const LIST_VALUE_FLAGS = new Set([
  '--state', '--job', '--lane', '--repo', '--signal', '--model', '--tier',
  '--since', '--before', '--key',
]);
/** The show verb's one value flag — every other option is a usage error. */
const SHOW_VALUE_FLAGS = new Set(['--frame']);

/** The read results are `unknown` documents — the CLI reads only `status`
 * for its exit verdict and prints the document verbatim. */
interface SessionHandoffRead {
  status?: string;
}

export async function cmdFleetSessionHandoffs(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape fleet bots and the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps
  // the prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'session-handoffs', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet session-handoffs --help' } }));
    console.error(usage); return 2;
  };
  const [op, ...rest] = args;
  if (op === undefined || !OPS.has(op)) return invalid();
  let json = false;
  let frame: string | undefined;
  let job: string | undefined;
  // The list filter record `parseSessionHandoffListArgs` validates —
  // repeatable flags accumulate, every scalar keeps one occurrence.
  const filter: Record<string, unknown> = {};
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) {
      // One positional job id, and only on `show` — a second positional
      // or one on `list` is a usage error, never a dropped arg.
      if (job !== undefined || op !== 'show') return invalid();
      job = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (op === 'list') {
      if (flag === '--pressure') {
        // The bare boolean flag only — --pressure=<value> is a usage
        // error, the same surface `phm checkpoint handoff list` keeps.
        if (equal > 0 || seen.has(flag)) return invalid();
        seen.add(flag);
        filter.pressure = true;
        continue;
      }
      if (LIST_REPEAT_FLAGS.has(flag)) {
        let value: string;
        if (equal > 0) value = token.slice(equal + 1);
        else {
          const next = rest[++i];
          if (next === undefined || next.startsWith('-')) return invalid();
          value = next;
        }
        if (value === '') return invalid();
        const prior = filter[flag.slice(2)];
        filter[flag.slice(2)] = [...(Array.isArray(prior) ? prior : []), value];
        continue;
      }
      if (LIST_VALUE_FLAGS.has(flag) && !seen.has(flag)) {
        let value: string;
        if (equal > 0) value = token.slice(equal + 1);
        else {
          const next = rest[++i];
          if (next === undefined || next.startsWith('-')) return invalid();
          value = next;
        }
        if (value === '') return invalid();
        seen.add(flag);
        filter[flag.slice(2)] = value;
        continue;
      }
      return invalid();
    }
    // `show` takes --frame only — the list filters, --pressure and every
    // other option are usage errors here, never silently dropped.
    if (!SHOW_VALUE_FLAGS.has(flag) || frame !== undefined) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = rest[++i];
      if (next === undefined || next.startsWith('-')) return invalid();
      value = next;
    }
    if (value === '') return invalid();
    frame = value;
  }
  if (op === 'show' && job === undefined) return invalid();
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();

  if (op === 'list') {
    // Both verbs validate through the same parsers the MCP tools run —
    // the CLI flags and the MCP `job`/filter arguments can never
    // disagree on the handoffId grammar or a filter's value rules.
    const parsed = parseAgentBusSessionHandoffsArgs(filter);
    if (parsed === null) return invalid();
    const result = readAgentBusSessionHandoffs(parsed) as SessionHandoffRead;
    // A read that cannot complete answers its own `unavailable` verdict —
    // `missing` is the verified-absent store, `ok` the real index; neither
    // frames anything because list projects no authored text.
    if (json) console.log(JSON.stringify(result));
    else console.log(JSON.stringify(result, null, 2));
    return result.status === 'unavailable' ? 1 : 0;
  }

  const parsed = parseAgentBusSessionHandoffArgs({ job });
  if (parsed === null) return invalid();
  const result = readAgentBusSessionHandoff(parsed) as SessionHandoffRead;
  // Only a live checkpoint carries agent-authored text worth framing —
  // `none` (verified-absent) and `unavailable` frame nothing, the same
  // discipline every fleet read keeps.
  const cli = frame as BusCli | undefined;
  const framed = cli === undefined || result.status !== 'ok' ? undefined
    : frameSessionHandoff(cli, JSON.stringify(result, null, 2).split('\n'));
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(JSON.stringify(result, null, 2));
  return result.status === 'unavailable' ? 1 : 0;
}
