/** `phm org` - declarative co-founder org model. Thin: logic lives in src/core/org/org.ts. */
import type { FleetOrgTree } from '../core/fleet/org-tree.js';
import type { ResourceView } from '../core/fabric/resource-view.js';
import { refuseUsage } from './errors.js';
import {
  droppedJoinLanes,
  formatOrgJoinCommand,
  initOrg,
  joinDeliveryNote,
  joinDrift,
  joinOrg,
  joinRecordPath,
  joinsDir,
  leaveOrg,
  loadOrg,
  loadQueue,
  openJoinLanes,
  orgFile,
  parseOrgAgentSpecs,
  parseOrgLaneSpecs,
  planOrg,
  readJoins,
  OrgError,
  OrgNotConfiguredError,
  type JoinDrift,
  type LaneBudget,
} from '../core/org/org.js';

const ORG_USAGE = `Usage: phm org [--json] [--text] [--minutes N]
       phm org <show|join|plan|init|leave> [--file <org.toml>] [--json]
  (no verb)                     The live organization as a fleet.org.v1 JSON tree: the leader, its planners (executor,
                                Core orchestrator, main guardian, comms), each lane, each job with tier, age and goal.
                                Every node has a provider, a model, a state (running, idle, held, done, unknown) and what it
                                is doing in plain words. Lanes add running, target, queued and pool usage. A job whose
                                publish record has a RESULT line is done, not running.
                                JSON adds "groups": the Map's "By org" tree (fleet.org-groups.v1: leader, lanes, jobs, Guardian,
                                Loops, unassigned), or null when the live map could not be read.
                                JSON is the default (--json says so explicitly); --text prints it for people.
                                --minutes N sets the message window (1..1440, default 60).
                                A fact no source reported is null in JSON and "unknown" in text, never 0.
  show                          The org: members, agents, machines, lanes, shares and reporting lines
  join --member <id> --machine <id> [--lane <lane>[=<share>]]...
                                Run on your own machine. Opts in only the lanes you name (share can only be lowered).
                                A re-join replaces this machine's opt-ins; dropped lanes are listed. Nothing is sent
                                and no provider auth is read; sign in to your own CLIs here.
  plan [--queue <jobs.json>]    Propose queue assignments and agent roles within each member's contributed limits
                                Skips team planning when no org.toml is configured; the skip names the
                                probed file and how to get one.
  init --member <id> --machine <id> [--name <name>] [--lane <lane>[=<share>]]... [--agent <id>:<lane>]...
                                Write a starter org.toml (default ~/.ashlr/org.toml, or --file)
                                declaring <member> as leader (founder) of a new org on <machine>.
                                A bare --lane declares share 100; =<share> sets 0-100. Each --agent
                                declares an implementer agent on <machine> for one of the --lane
                                contributions, reporting to the founder; without one phm org plan
                                can assign nothing. Refuses to overwrite an existing file. Add
                                members, agents and lanes by editing the file; nothing is sent
                                and no auth is read.
  leave --member <id> --machine <id>
                                Run on the computer holding the join record (or the leader's, for a
                                copied one). Removes this computer's <member>.<machine>.json opt-in so
                                phm org show/plan here stop counting it; works without org.toml. If
                                the record was already delivered to another joins directory, run the same
                                leave there too. Re-joining later starts a fresh record.
Default file: ~/.ashlr/org.toml (create one with init, or use a copy of the leader's file). Guide: docs/AGENT-NETWORK.md#team-org

  With --json every failure prints {"schema":"org.error.v1","command","error":{"code","message"}}
  on stdout (code: usage | rejected | error) instead of "phm org: ..." on stderr; exit codes are unchanged.`;

function take(args: string[], name: string): string[] {
  const out: string[] = [];
  const inline = `${name}=`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // --flag=value spells the same flag as --flag value, the form the node
    // pool and fleet parsers already take. The value runs to the end of the
    // token, so --lane=devin=20 keeps the '=' inside its own value.
    if (arg.startsWith(inline)) {
      const v = arg.slice(inline.length);
      if (v === '') throw new OrgError(`${name} needs a value.`);
      out.push(v);
      args.splice(i--, 1);
      continue;
    }
    if (arg !== name) continue;
    const v = args[i + 1];
    // A flag where the value belongs — or an empty one — is a missing value,
    // never a value.
    if (v === undefined || v === '' || v.startsWith('--')) throw new OrgError(`${name} needs a value.`);
    out.push(v);
    args.splice(i, 2);
    i--;
  }
  return out;
}

/** Flags that take exactly one value refuse a repeat instead of silently keeping the first. */
function one(args: string[], name: string): string | undefined {
  const values = take(args, name);
  if (values.length > 1) throw new OrgError(`${name} was given more than once.`);
  return values[0];
}

/** --lane takes <lane> or <lane>=<share>; a comma separates lanes too, the same
 * list spelling --caps uses, so `--lane a,b` and `--lane a --lane b` opt in
 * identically. Lane ids and shares never contain a comma, so the split is
 * unambiguous; each item still parses (and refuses) on its own, so a stray
 * comma lands on the empty-name error rather than being silently dropped. */
function takeLanes(args: string[]): string[] {
  return take(args, '--lane').flatMap((s) => s.split(',').map((part) => part.trim()));
}

/** Once every known flag is taken nothing may remain: a stray word or an unknown
 * flag is refused, never ignored — a typo must not read as "no lanes" or "no queue". */
function noLeftovers(args: string[]): void {
  if (args.length) throw new OrgError(`Unexpected argument${args.length === 1 ? '' : 's'} ${args.map((a) => `'${a}'`).join(' ')}. Run: phm org --help`);
}

/** The team-org verbs that only read org.toml and the joins directory — show
 * and plan mutate nothing (init, join and leave do), so their --json replies
 * carry `readOnly: true` on the success and error envelopes, the same marker
 * the sibling node-fleet and fleet lane reports use, so a --json consumer
 * tells a report from an actionable reply without keeping a verb table. The
 * bare `phm org` live tree is a different fleet.org.v1 projection, not one of
 * these point-in-time reports. */
const ORG_READ_ONLY: ReadonlySet<string> = new Set(['show', 'plan']);

/** Argument-shape failures: exit 2. Under --json the caller gets the parseable
 * envelope on stdout; text mode keeps the full usage on stderr. */
function orgUsage(json: boolean, command: string, args: readonly string[], message?: string): number {
  if (json) {
    console.log(JSON.stringify({ schema: 'org.error.v1', command, ...(ORG_READ_ONLY.has(command) ? { readOnly: true } : {}), error: { code: 'usage', message: `${message ?? 'Invalid org arguments'}. Run: phm org --help` } }));
    return 2;
  }
  return refuseUsage('org', args, ORG_USAGE, message ? { reason: `${message}. Run \`phm org --help\` for the accepted forms.` } : {});
}

/** The self-serve pointer set org's not-configured surfaces share. org.toml
 *  is the team-org file: a machine with none has no org leader to copy it
 *  from, but it can still contribute code, offer compute and find work
 *  through the surfaces the contributor plan names — the same pointer set
 *  `phm node contributor`'s answers carry, so a first run that lands on
 *  `phm org join`/`show`/`plan` learns the works-today paths instead of
 *  dead-ending on "get a copy from your org leader". `suffix` is the prose
 *  half `message` embeds; `fields` is the structured half a --json consumer
 *  reads without parsing prose — the same field names `phm fleet supply`'s
 *  unreadable-metrics report and the contributor plan carry, sourced from
 *  the same CONTRIBUTOR_* constants so a drifted command spelling fails in
 *  one place. The command spellings come from contributor.ts's canonical
 *  constants; the import is lazy because that module pulls the node router's
 *  graph, which org's TOML verbs have no other use for (the same deferral
 *  fleet-supply.ts makes), and a load failure degrades to no suffix and no
 *  fields rather than masking the org guidance itself. */
async function contributorSelfServe(): Promise<{
  suffix: string;
  fields: {
    repo: string; repoUrl: string; workDiscovery: string; readiness: string;
    nodeJoin: string; guide: string; guideUrl: string;
  };
} | null> {
  try {
    const c = await import('../core/drive/nodes/contributor.js');
    return {
      suffix: ` Not part of a team org? This machine can still contribute without one: \`${c.CONTRIBUTOR_WORK_COMMAND}\` lists the open starter work, \`${c.CONTRIBUTOR_READINESS_COMMAND}\` reports this machine's contributor readiness and \`${c.CONTRIBUTOR_NODE_JOIN_COMMAND}\` offers its compute in a local scope it creates — credentials never pooled (${c.CONTRIBUTOR_GUIDE}).`,
      fields: {
        repo: c.CONTRIBUTOR_REPO,
        repoUrl: c.CONTRIBUTOR_REPO_URL,
        workDiscovery: c.CONTRIBUTOR_WORK_COMMAND,
        readiness: c.CONTRIBUTOR_READINESS_COMMAND,
        nodeJoin: c.CONTRIBUTOR_NODE_JOIN_COMMAND,
        guide: c.CONTRIBUTOR_GUIDE,
        guideUrl: `${c.CONTRIBUTOR_REPO_URL}/blob/master/${c.CONTRIBUTOR_GUIDE}`,
      },
    };
  } catch { return null; }
}

/** Operational and validation failures: exit 1. OrgError is the org model
 * refusing the request (bad member, machine, lane, share, file or queue);
 * anything else is an operational failure. Messages are fixed operator-facing
 * strings — no argument values or file contents are echoed.
 * OrgNotConfiguredError is the one refusal that is not a refusal of the
 * request: no org.toml exists to validate against, so join/show report
 * 'not-configured' — the same state plan's skip carries — instead of
 * 'rejected', which a --json consumer reads as "the org refused this". `file`
 * names the org.toml path probed (the --file override when given), the field
 * plan's not-configured answer already exposes. */
async function orgFailure(json: boolean, command: string, err: unknown, file?: string): Promise<number> {
  let message = err instanceof Error ? err.message : String(err);
  const notConfigured = err instanceof OrgNotConfiguredError;
  // Resolved once so the prose suffix and the structured fields can never
  // drift: plan's not-configured answer carries the same pointer set, and
  // join/show's error envelope does too — top level, the same placement
  // node-fleet's refused-join pointers and plan's answer use — so a --json
  // consumer that lands on the entry-point verbs first acts on the
  // works-today paths without parsing `error.message` prose.
  const selfServe = notConfigured ? await contributorSelfServe() : null;
  if (selfServe !== null) message += selfServe.suffix;
  if (json) {
    console.log(JSON.stringify({ schema: 'org.error.v1', command,
      ...(ORG_READ_ONLY.has(command) ? { readOnly: true } : {}),
      ...(selfServe?.fields ?? {}),
      error: { code: notConfigured ? 'not-configured' : err instanceof OrgError ? 'rejected' : 'error',
        message, ...(notConfigured && file !== undefined ? { file } : {}) } }));
    return 1;
  }
  console.error(`phm org: ${message}`);
  return 1;
}

/** Why a budgeted lane's usage reads unknown, and the org.toml fix when one
 * exists. planOrg resolves `pool` as the contribution's declared pool or the
 * POOL_OF lane alias, then matches it against the pools the machine's
 * resource view carries — so "usage unknown" is three different states, not
 * one: no pool resolved at all (declare `pool` on the contribution), a
 * resolved name the view does not carry (a typo, or a pool name that exists
 * in another telemetry system but never reaches this planner — the view only
 * ever projects its own pool set), and a carried pool with no fresh reading
 * (leader-side telemetry, nothing to fix in org.toml). `view` null means the
 * resource view itself could not be read, which leaves every pool name
 * unverifiable — the cause says so rather than guessing which. */
function budgetUsageVerdict(b: LaneBudget, view: ResourceView | null): { cause: string; fix: string | null } {
  if (b.pool === null) {
    const pools = view === null ? '' : ` — the planner reads ${view.pools.map((p) => p.pool).join(', ')} on this machine`;
    return { cause: 'no pool declared on the contribution',
      fix: `add pool = "<pool>" to it in org.toml to read real usage/reset telemetry${pools}` };
  }
  if (view !== null && !view.pools.some((p) => p.pool === b.pool)) {
    return { cause: `pool '${b.pool}' is not one the resource view carries`,
      fix: `fix the pool name in org.toml — the planner reads ${view.pools.map((p) => p.pool).join(', ')}` };
  }
  return { cause: view === null ? 'the resource view could not be read' : `no fresh reading on ${b.pool}`, fix: null };
}

/** One honest line per budgeted lane: the assignable share and what produced
 * it. `usage: 'known'` carries real pool headroom and reset urgency; 'unknown'
 * is the conservative assumption planOrg falls back to, never a fabricated
 * reading — the same fields --json already exposes under `budgets`. The
 * parenthetical names which unknown it is; the matching `! usage:` note
 * printed under the budget lines carries the org.toml fix when one exists.
 * Text only — --json consumers already read `pool` and `usage` off each
 * budget and derive the same verdicts. */
function budgetLine(b: LaneBudget, view: ResourceView | null): string {
  const id = `${b.member}/${b.lane}`;
  const share = `share ${b.share}`;
  const pool = b.pool === null ? '' : ` on ${b.pool}`;
  if (b.usage === 'known') {
    const headroom = b.headroomPct === null ? 'unknown headroom' : `${Math.round(b.headroomPct * 10) / 10}% headroom`;
    const reset = b.hoursToReset === null ? '' : `, resets in ${b.hoursToReset}h`;
    return `  budget ${id}: ${b.budgetPct}% assignable (${headroom}${pool} × ${share}${reset})`;
  }
  const { cause } = budgetUsageVerdict(b, view);
  // The resolved pool already sits inside `cause` for every unknown except a
  // null view, so the ` on <pool>` suffix stays only there.
  const suffix = b.pool === null || view !== null ? '' : pool;
  return `  budget ${id}: ${b.budgetPct}% assignable (usage unknown — ${cause}; conservative headroom assumed × ${share}${suffix})`;
}

/** One line per join record that drifted from org.toml: what the file no longer
 *  declares and whether the record still counts. The remedy differs per issue —
 *  `phm org leave` revokes the whole record, re-declaring in org.toml keeps it,
 *  and a stale lane entry is dropped by re-joining on that machine — so each
 *  clause names its own fix instead of one blanket command. Member and machine
 *  ids are schema-validated tokens, safe to inline like the held-line fixes. */
function joinDriftLine(d: JoinDrift): string {
  const parts: string[] = [];
  if (d.issues.includes('member')) {
    parts.push(`org.toml declares no member '${d.member}' — the record counts nowhere in show/plan; revoke it with: phm org leave --member ${d.member} --machine ${d.machine}`);
  }
  if (d.issues.includes('machine')) {
    parts.push(`org.toml declares no machine '${d.machine}' under ${d.member} — the opt-in still counts toward ${d.member}'s lanes; revoke it with: phm org leave --member ${d.member} --machine ${d.machine}, or re-declare the machine`);
  }
  if (d.issues.includes('lane')) {
    const names = d.undeclaredLanes.map((l) => `'${l}'`).join(', ');
    const plural = d.undeclaredLanes.length > 1;
    parts.push(`lane${plural ? 's' : ''} ${names} ${plural ? 'are' : 'is'} not declared under ${d.member} — that share counts nowhere; re-declare ${plural ? 'them' : 'it'} in org.toml or re-join on that machine without ${plural ? 'them' : 'it'}`);
  }
  return `  ! join record ${d.member}.${d.machine}: ${parts.join('; ')}`;
}

/** Bare `phm org`: the live tree the Fleet map draws. Reads only; the builder is src/core/fleet/org-tree.ts. */
async function liveOrg(args: string[]): Promise<number> {
  const asText = args.includes('--text'), asJson = args.includes('--json');
  // --minutes takes its value the same two ways the subcommand flags do:
  // `--minutes N` consumes the next token, `--minutes=N` carries it inline.
  const at = args.findIndex((a) => a === '--minutes' || a.startsWith('--minutes='));
  const inlineMinutes = at >= 0 && args[at]!.startsWith('--minutes=');
  const minutesArg = at < 0 ? undefined
    : inlineMinutes ? args[at]!.slice('--minutes='.length)
    : args[at + 1];
  const rest = args.filter((arg, i) => arg !== '--text' && arg !== '--json' &&
    i !== at && (inlineMinutes || at < 0 || i !== at + 1));
  if (rest.length || (at >= 0 && minutesArg === undefined)) return orgUsage(asJson, 'org', args);
  const [{ readFleetOrgMap }, { mapWindowMinutesOrNull }, { renderOrgTreeText }, { sanitizePublicJson }] = await Promise.all([
    import('../core/verse/fleet-org-map-api.js'), import('../core/fleet/org-map.js'), import('../core/fleet/org-tree.js'), import('../core/util/public-json.js')]);
  // A window that is not a whole number of minutes in range is bad usage (exit 2),
  // the same refusal --window and --minutes give on the fleet verbs — never the
  // operational 'error' a thrown mapWindowMinutes would surface as.
  const minutes = mapWindowMinutesOrNull(minutesArg);
  if (minutes === null) return orgUsage(asJson, 'org', args, '--minutes must be a whole number from 1 to 1440, e.g. `phm org --minutes 60`');
  // `groups` is the tree the Map's "By org" view draws (fleet.org-groups.v1: leader, lanes, jobs, guardian, loops, unassigned).
  // It is a second projection over the same fleet sources through the live map,
  // so on the JSON path it starts alongside the org-map read — the two source
  // passes overlap instead of adding their waits. An unreadable live map is
  // null, not an empty tree, and does not fail the rest; --text never fetches it.
  const mapPromise = readFleetOrgMap(minutes);
  const groupsPromise = asText ? null : import('../core/verse/fleet-org-groups-api.js')
    .then(({ readFleetOrgGroups }) => readFleetOrgGroups())
    .then(value => sanitizePublicJson(value), () => null);
  // Sanitizing keeps the shape; it only rewrites home paths and secret-shaped strings.
  const tree = sanitizePublicJson((await mapPromise).tree) as FleetOrgTree;
  if (asText) { console.log(renderOrgTreeText(tree)); return 0; }
  console.log(JSON.stringify({ ...tree, groups: await groupsPromise }, null, 2));
  return 0;
}

export async function cmdOrg(argv: string[]): Promise<number> {
  const args = [...argv];
  if (args.includes('--help') || args.includes('-h')) { console.log(ORG_USAGE); return 0; }
  // `--json` is a boolean flag and a standalone `--json` token can never be a
  // flag value (values starting with `--` are refused), so argv alone proves
  // the caller asked for JSON even when parsing fails first.
  const json = args.includes('--json');
  if (!args.some((arg, i) => !arg.startsWith('-') && args[i - 1] !== '--minutes' && args[i - 1] !== '--file')) {
    try { return await liveOrg(args); } catch (err) { return await orgFailure(json, 'org', err); }
  }
  if (json) args.splice(args.indexOf('--json'), 1);
  const print = (v: unknown, text: string) => { console.log(json ? JSON.stringify(v, null, 2) : text); return 0; };
  let command = 'org';
  // `file` is hoisted so the not-configured plan catch can name the org.toml
  // that was probed — including a --file override — the same path join and
  // show report when they refuse. It stays undefined until line one of the
  // try assigns it, and OrgNotConfiguredError can only come from loadOrg(file)
  // after that assignment, so the catch always sees the resolved path.
  let file: string | undefined;
  try {
    file = one(args, '--file') ?? orgFile();
    const [sub, ...rest] = args;
    if (sub !== 'show' && sub !== 'join' && sub !== 'plan' && sub !== 'init' && sub !== 'leave') {
      // Text mode derives the reason (with the nearest verb); --json keeps its envelope message.
      return orgUsage(json, 'org', args, json && typeof sub === 'string' && !sub.startsWith('-') ? `Unknown org command '${sub}'` : undefined);
    }
    command = sub;
    if (sub === 'init') {
      const member = one(rest, '--member'), machine = one(rest, '--machine'), name = one(rest, '--name');
      const laneArgs = takeLanes(rest);
      const agentArgs = take(rest, '--agent');
      noLeftovers(rest);
      if (!member || !machine) throw new OrgError('init needs --member and --machine.');
      // Same flag shape as join's --lane, except a bare lane declares the full share (100)
      // and the share itself is bounded by the schema's 0-100, not a prior declaration.
      const lanes = parseOrgLaneSpecs(laneArgs, { defaultShare: 100 });
      // --agent takes <id>:<lane>; the schema allows one lane per agent id, so a
      // repeated id is refused here with the same shape as a repeated --lane.
      const agents = parseOrgAgentSpecs(agentArgs);
      const r = initOrg({ member, machine, ...(name === undefined ? {} : { name }), lanes, agents }, file);
      const m = r.org.members[0]!;
      const laneText = m.contributions.length ? m.contributions.map((c) => `${c.lane} ${c.share}%`).join(', ') : 'none';
      const agentText = m.agents.length ? `, agents ${m.agents.map((a) => `${a.id} (${a.roles.join('/')} on ${a.lane})`).join(', ')}` : '';
      const joinHint = `${formatOrgJoinCommand(m.id, m.machines[0]!.id, m.contributions.map((c) => c.lane))} --json`;
      // `next` carries the same opt-in command text mode prints: init declares
      // the lanes but opts this machine into none, so without the join the
      // machine's lanes all read "not opted in" at plan time. JSON consumers
      // get the runnable command instead of having to re-run in text mode.
      return print({ schema: 'org.init.v1', file: r.file, leader: r.org.leader, member: m.id, machine: m.machines[0]!.id, lanes: m.contributions, agents: m.agents, next: joinHint },
        `Wrote ${r.file}: ${r.org.leader} leads ${m.name} on ${m.machines[0]!.id} with lanes ${laneText}${agentText}.\nEdit the file to add members, agents and lanes. Each machine opts in with:\n  ${joinHint}\nThe leader plans with: phm org plan --json`);
    }
    if (sub === 'leave') {
      const member = one(rest, '--member'), machine = one(rest, '--machine');
      noLeftovers(rest);
      if (member === undefined || machine === undefined) {
        // The record file is <member>.<machine>.json under this computer's joins
        // directory, so the records it already holds are exactly the ids leave can
        // act on — name them rather than sending a first run to org.toml for ids
        // this verb never reads (leaveOrg works without a configured org).
        const held = readJoins().map((j) => `${j.member}.${j.machine}`);
        const missing = member === undefined && machine === undefined ? '--member and --machine'
          : member === undefined ? '--member' : '--machine';
        const hint = held.length ? ` This computer's joins directory holds: ${held.join(', ')}.` : ' This computer\'s joins directory holds no join records.';
        throw new OrgError(`leave needs ${missing}.${hint} Run: phm org leave --member <id> --machine <id>`);
      }
      const r = leaveOrg({ member, machine });
      const laneText = r.lanes.length ? ` (was opted into ${r.lanes.map((l) => `${l.lane} ${l.share}%`).join(', ')})` : '';
      // The record is per-computer: removing this copy stops `phm org show`/`plan`
      // run HERE from counting it, but a copy already delivered into another
      // joins directory still counts there until the same leave runs on that
      // computer (or the file is deleted). joinDeliveryNote names the forward
      // copy step; leave names the reverse so a --json consumer is not left
      // believing one removal revoked every copy.
      const rejoin = formatOrgJoinCommand(r.member, r.machine, r.lanes);
      const text = r.left
        ? `${r.member} left on ${r.machine}${laneText} — removed ${r.recordFile}.\nThis removes the record on this computer only. If it was already copied into a joins directory the leader reads, run the same leave there (or delete ${r.member}.${r.machine}.json) for the org to stop counting this machine.\nRe-join later with: ${rejoin}`
        : `No join record for ${r.member}/${r.machine} on this computer (${r.recordFile} absent) — nothing to leave.`;
      return print({ schema: 'org.leave.v1', member: r.member, machine: r.machine, recordFile: r.recordFile, left: r.left, lanes: r.lanes,
        ...(r.left ? { next: `Re-join later with: ${rejoin}` } : {}) }, text);
    }
    const queueFile = sub === 'plan' ? one(rest, '--queue') : undefined;
    if (sub === 'plan') noLeftovers(rest);
    // show and join take their flags before org.toml is probed — the same
    // order plan, init and leave keep — so a malformed invocation is refused
    // on the arguments alone and a missing org file never masks the usage
    // error. join's member/machine checks still run after the load: they
    // name what the file declares.
    if (sub === 'show') noLeftovers(rest);
    const joinArgs = sub === 'join'
      ? { member: one(rest, '--member'), machine: one(rest, '--machine'), laneArgs: takeLanes(rest) }
      : null;
    if (joinArgs !== null) noLeftovers(rest);
    const org = loadOrg(file);
    if (sub === 'show') {
      const joins = readJoins();
      // Records copied here before an org.toml edit can name members, machines
      // or lanes the file no longer declares; show/plan match only what still
      // matches, so the drift is reported rather than silently absorbed.
      const drift = joinDrift(org, joins);
      const lines = [`Org (leader ${org.leader})`];
      for (const m of org.members) {
        lines.push(`  ${m.name}${m.nickname ? ` "${m.nickname}"` : ''} [${m.id}] ${m.role}`);
        for (const c of m.contributions) {
          // Opt-in counts only the join records this machine holds; naming the
          // machines behind it keeps a member's partial view (its own records
          // only) from reading as the org's admitted set.
          const machines = [...new Set(joins.filter((j) => j.member === m.id && j.lanes.some((l) => l.lane === c.lane)).map((j) => j.machine))].sort();
          lines.push(`    lane ${c.lane}: ${c.share}% declared, ${machines.length ? `opted in on ${machines.join(', ')}` : 'not opted in'}`);
        }
        for (const a of m.agents) lines.push(`    agent ${a.id} (${a.lane} on ${a.machine}; ${a.roles.join('/')}) reports to ${a.reports_to ?? 'nobody'}`);
      }
      lines.push(`Opt-in counts join records held on this machine (${joinsDir()}); each machine sees only its own joins directory.`);
      for (const d of drift) lines.push(joinDriftLine(d));
      return print({ schema: 'org.show.v1', readOnly: true, file, org, joins, joinDrift: drift, joinsDir: joinsDir() }, lines.join('\n'));
    }
    if (joinArgs !== null) {
      const { member, machine, laneArgs } = joinArgs;
      if (!member || !machine) {
        // --machine asserts which of the member's declared computers this join
        // records, so it stays explicit — but the refusal can still hand back
        // the runnable command when org.toml leaves exactly one choice, and
        // name the declared machines or members when it does not.
        const row = member === undefined ? undefined : org.members.find((m) => m.id === member);
        if (machine === undefined && row?.machines.length === 1) {
          const fix = formatOrgJoinCommand(member!, row.machines[0]!.id, laneArgs);
          throw new OrgError(`join needs --machine: ${member} declares one machine — run: ${fix}`);
        }
        const missing = member === undefined && machine === undefined ? '--member and --machine'
          : member === undefined ? '--member' : '--machine';
        // member is the identity the join asserts, and org.toml is the only
        // place machine ids are declared (`phm org show` lists members, not
        // machines), so a missing --member names the member→machine pairs the
        // file holds. When the org declares exactly one member on one machine —
        // or --machine was given and exactly one member declares that id — the
        // runnable command is unambiguous and printed like the --machine fix.
        if (member === undefined) {
          if (machine === undefined && org.members.length === 1 && org.members[0]!.machines.length === 1) {
            const only = org.members[0]!;
            throw new OrgError(`join needs ${missing} — this org.toml declares one member on one machine; run: ${formatOrgJoinCommand(only.id, only.machines[0]!.id, laneArgs)}`);
          }
          if (machine !== undefined) {
            const owners = org.members.filter((m) => m.machines.some((x) => x.id === machine));
            if (owners.length === 1) {
              throw new OrgError(`join needs --member — '${machine}' is declared under ${owners[0]!.id}; run: ${formatOrgJoinCommand(owners[0]!.id, machine, laneArgs)}`);
            }
          }
          const declared = org.members.map((m) => `${m.id} (${m.machines.map((x) => x.id).join(', ') || 'no machines'})`).join(', ');
          const undeclared = machine !== undefined && !org.members.some((m) => m.machines.some((x) => x.id === machine))
            ? ` Machine '${machine}' is not declared under any member.` : '';
          const ask = machine === undefined ? 'Pass --member <id> and --machine <id>.' : 'Pass --member <id>.';
          throw new OrgError(`join needs ${missing}. This org.toml declares: ${declared}.${undeclared} ${ask}`);
        }
        const detail = row === undefined
          ? ` Unknown member ${member}. This org.toml declares: ${org.members.map((m) => m.id).join(', ')}.`
          : row.machines.length === 0 ? ` ${member} declares no machines in org.toml; ask the leader to add one before join.`
          : ` ${member} declares machines: ${row.machines.map((x) => x.id).join(', ')} — pass --machine <id>.`;
        throw new OrgError(`join needs ${missing}.${detail}`);
      }
      // --lane takes <lane> or <lane>=<share>; a second '=', an empty name or a
      // non-numeric share is a usage error, and the same lane is never repeated.
      const optIn = parseOrgLaneSpecs(laneArgs);
      // Read the machine's current record before joinOrg replaces it, so a re-join that
      // stops naming a lane reports the opt-out instead of dropping it silently.
      const prior = readJoins().find((j) => j.member === member && j.machine === machine);
      const r = joinOrg(org, { member, machine, optIn });
      const recordFile = joinRecordPath(r.member, r.machine);
      const dropped = droppedJoinLanes(prior, r);
      const droppedNote = dropped.length
        ? `This machine no longer opts in: ${dropped.map((l) => `${l.lane} (was ${l.share}%)`).join(', ')}. Name the lane again with --lane to restore it.\n`
        : '';
      // Declared lanes this record has not opted into — a join with no --lane
      // contributes nothing, and a partial one leaves the rest unnamed. The
      // re-join hint keeps every current opt-in at its recorded share and adds
      // each open lane at the declared share a bare --lane grants, because a
      // re-join replaces the whole record: a bare "--lane <new>" would silently
      // drop the rest. Ids, lane names and shares are schema-validated tokens,
      // safe to inline like joinHintCommand's profile values.
      const open = openJoinLanes(org, r);
      // A lane the re-join just dropped is already named by droppedNote; listing
      // it again under "Not opted in" would announce the same lane twice. It
      // still belongs in the re-join command — that record replaces this one,
      // so every open lane must be named to keep it.
      const droppedIds = new Set(dropped.map((l) => l.lane));
      const openFresh = open.filter((l) => !droppedIds.has(l.lane));
      const openNote = open.length
        ? (openFresh.length
            ? `Not opted in on this machine: ${openFresh.map((l) => `${l.lane} (declared ${l.share}%)`).join(', ')}. `
            : '') +
          `Opt in by re-joining — it replaces this record, so name every lane to keep: ` +
          `${formatOrgJoinCommand(r.member, r.machine, [...r.lanes, ...open.map((l) => l.lane)])}.\n`
        : '';
      // The step that makes the opt-in count is delivering the record file to
      // a joins directory `phm org show`/`plan` reads — a path on another
      // machine this command cannot know for a member, so the instruction
      // names the step rather than a runnable command, with the leader's
      // declared machine(s) resolved from org.toml so "the leader's joins
      // directory" lands on a named computer instead of an id the member has
      // to look up. A leader self-join already sits in a leader joins
      // directory, so joinDeliveryNote says the opt-in counts here instead
      // of naming this machine's own directory as the copy destination.
      // `next` is the same follow-up slot org.init uses; JSON consumers get
      // it instead of having to re-run in text mode.
      const next = joinDeliveryNote(org, r, recordFile);
      return print({ schema: 'org.join.v1', record: r, dir: joinsDir(), recordFile, droppedLanes: dropped, availableLanes: open, next }, `${r.member} joined on ${r.machine} with ${r.lanes.length ? r.lanes.map((l) => `${l.lane} ${l.share}%`).join(', ') : 'no lanes (nothing contributed)'}.\n${droppedNote}${openNote}Record: ${recordFile}\nSign in to your own provider CLIs on this machine; nothing was sent and no auth was read. ${next}`);
    }
    const queue = queueFile ? loadQueue(queueFile) : [];
    let view = null;
    try { view = await (await import('../core/fabric/resource-view-store.js')).readResourceView(); } catch { /* unknown usage is planned conservatively */ }
    const [{ readFleetResourcePlan }, { runsRoot }] = await Promise.all([
      import('../core/usage/resource-live/fleet-plan.js'), import('../core/fleet/ledger-lines.js'),
    ]);
    const now = new Date();
    const capacity = await readFleetResourcePlan(runsRoot(), now.getTime()).catch(() => null);
    const joins = readJoins();
    // The same drift show reports: a record org.toml no longer fully declares
    // can still fund budgets (undeclared machine) or count nowhere (undeclared
    // member/lane), and the plan must not absorb either silently.
    const drift = joinDrift(org, joins);
    const plan = planOrg(org, joins, view, queue, now, capacity?.lanes);
    // Text mode names each held lane and the join that opts it in; the JSON plan
    // already carries the same held rows, so --json consumers lose nothing.
    // A re-join replaces the machine's whole record, so a fix naming only the
    // held lane would drop the opt-ins that record already carries. When this
    // machine holds an unambiguous record for the member — the single declared
    // machine's own, or the member's only record on a declared machine — the
    // fix keeps its opted-in lanes at their recorded shares and adds the held
    // lane, the same command join's own open-lane note prints. Lanes the member
    // no longer declares stay out: joinOrg would refuse them.
    const heldLines = plan.held.map((h) => {
      const member = org.members.find((m) => m.id === h.member);
      const machines = member?.machines.map((x) => x.id) ?? [];
      const declared = new Set(member?.contributions.map((c) => c.lane) ?? []);
      const memberRecords = joins.filter((j) => j.member === h.member && machines.includes(j.machine));
      const record = machines.length === 1 ? memberRecords.find((j) => j.machine === machines[0])
        : memberRecords.length === 1 ? memberRecords[0] : undefined;
      const machineArg = record?.machine ?? (machines.length === 1 ? machines[0]! : machines.length ? `<${machines.join('|')}>` : null);
      if (machineArg === null) return `  held ${h.member}/${h.lane}: ${h.reason} — add a machine for this member in org.toml before join`;
      const kept = (record?.lanes ?? []).filter((l) => l.lane !== h.lane && declared.has(l.lane));
      return `  held ${h.member}/${h.lane}: ${h.reason} — on that member's machine run: ${formatOrgJoinCommand(h.member, machineArg, [...kept, h.lane])}`;
    });
    // An empty queue makes the headline counts read like a broken org: with no
    // jobs to assign, "0 assigned, 0 unassigned" is the honest answer, not a
    // failure — but only if the output says there was nothing to plan. Name
    // the missing input and the snapshot shape so a first run knows to pass
    // --queue. Text only: --json consumers already see the empty
    // assignments/unassigned arrays and chose whether to pass --queue.
    const queueNote = queue.length === 0
      ? [`Queue empty (${queueFile === undefined ? 'no --queue file given' : `${queueFile} held no jobs`}): pass --queue <jobs.json> ([{"id","priority?","costPct?","lane"?}]) to plan real assignments — the counts above mean there was nothing to plan.`]
      : [];
    // An org-level blocker explains an all-empty plan even when the queue has
    // jobs: per-job `unassigned` reasons name it only for jobs that reached
    // the planner, and an empty queue reaches none — but "0 assigned" on an
    // org that declares no lanes, or whose budgeted lanes have no implementer
    // agent, reads as a quiet org rather than one that cannot assign at all.
    // Every declared contribution lands in budgets or held, so both empty
    // means no member offers a lane; budgets non-empty with no implementer
    // role means lanes are funded but nothing can run them. Text only, like
    // queueNote: --json consumers derive the same state from budgets, held
    // and roles.
    const orgNotes = plan.budgets.length === 0 && plan.held.length === 0
      ? ['No lanes declared in org.toml — `phm org plan` can assign nothing until a member contributes lanes and an implementer agent. Edit org.toml (`phm org init` refuses to overwrite) or remove it and re-run init with --lane/--agent.']
      : plan.budgets.length > 0 && plan.roles.every((r) => r.role !== 'implementer')
        ? [`No implementer agent on the budgeted lanes (${[...new Set(plan.budgets.map((b) => `${b.member}/${b.lane}`))].join(', ')}) — \`phm org plan\` can assign nothing until org.toml declares agents for them; add agents entries (id, lane, machine, roles) by editing the file.`]
        : [];
    // An unknown-usage budget that org.toml can fix gets its remediation here,
    // the same `! ` note shape the org-level blockers use: no pool resolved
    // means declaring `pool` on the contribution, and a pool name the resource
    // view does not carry means fixing the spelling — both read as a bare
    // "usage unknown" on the budget line without it. A carried pool with no
    // fresh reading has no org.toml fix, so it earns no note.
    const usageNotes = plan.budgets.flatMap((b) => {
      if (b.usage !== 'unknown') return [];
      const { fix } = budgetUsageVerdict(b, view);
      return fix === null ? [] : [`  ! usage: ${b.member}/${b.lane} — ${fix}.`];
    });
    // The plan covers only the join records this machine holds; a member's
    // machine sees a partial org, so say which records counted.
    return print({ readOnly: true, ...plan, joinDrift: drift, joinsDir: joinsDir() }, [`Plan for ${plan.leader}: ${plan.assignments.length} assigned, ${plan.unassigned.length} unassigned, ${plan.held.length} lanes held`,
      ...queueNote,
      // The budgets are the quota-window basis every assignment drew on: JSON
      // carries them per lane, but text mode showed only the outcome, so a
      // leader could not tell a telemetry-backed split from a conservative
      // unknown-usage guess. Name each budgeted lane's assignable share and
      // what produced it before the assignments it funded.
      ...plan.budgets.map((b) => budgetLine(b, view)),
      ...usageNotes,
      ...plan.assignments.map((a) => `  ${a.job} -> ${a.agent} (${a.member}/${a.lane}, ~${a.costPct}%)`),
      ...orgNotes.map((n) => `  ! org: ${n}`),
      ...plan.unassigned.map((u) => `  ! ${u.job}: ${u.reason}`),
      ...drift.map(joinDriftLine),
      ...heldLines,
      `Opt-in counts join records held on this machine (${joinsDir()}); the plan covers only those records.`].join('\n'));
  } catch (err) {
    if (command === 'plan' && err instanceof OrgNotConfiguredError) {
      // A first run on a machine with no org.toml must not dead-end: name the
      // probed file and print the same guidance join/show give — where a copy
      // comes from, how to start a new org, and the self-serve contributor
      // paths a machine with no org leader can still take — instead of a bare
      // skip notice. --json carries it too: a parsing consumer never sees the
      // text line, so `message` holds the same remediation `error.message`
      // gives join/show, and the pointer commands ride as fields beside it —
      // this report is a successful read, so its consumers act on fields,
      // never on prose.
      const selfServe = await contributorSelfServe();
      const message = `${err.message}${selfServe?.suffix ?? ''}`;
      return print({ schema: 'org.plan.v1', readOnly: true, state: 'not-configured', generatedAt: null, leader: null,
        budgets: null, roles: null, assignments: null, unassigned: null, held: null, joinsDir: null,
        file: file ?? orgFile(), message,
        // The same structured contributor pointer set fleet supply's
        // unreadable-metrics report and the contributor surfaces carry —
        // emitted only on this not-configured answer, so a --json consumer
        // acts on the works-today paths without parsing `message` prose.
        ...(selfServe?.fields ?? {}) },
      `Team org not configured; planning skipped. ${message}`);
    }
    // join/show reach here on the same missing org.toml plan special-cases
    // above: orgFailure codes it 'not-configured' (not 'rejected') and names
    // the probed file, so a first run's --json answer says setup is missing
    // rather than that the org refused the request.
    return await orgFailure(json, command, err, file);
  }
}
