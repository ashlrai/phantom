/**
 * `phm team` — the human side of the team protocol (docs/architecture/teams.md).
 * Agents use the phm_team_* MCP tools; humans join, view, approve and claim here.
 */
import { userInfo } from 'node:os';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { refuseUsage } from './errors.js';
import { addTeamPerson, DirectoryInputError, DirectoryRefusedError, OWNER_ONLY, removeTeamPerson, teamDirectory } from '../core/teams/directory.js';
import { memberRunningJobs } from '../core/teams/running-jobs.js';
import { shareTotal, TEAM_SCHEMA, toMember } from '../shared/team-directory.js';
import {
  AgentProcessRefusedError, inviteMember, isAssignableMemberRole, isOpenHandoff, joinWithInvite, localHumanActor, memberIdForGithubUser,
  normalizeHandle, DEFAULT_TEAM, acquireClaim, appendEvent, decideApproval, describeAccessAction, releaseClaim, teamJoinNext, teamState, updateWorkspace,
  isHumanAdmin, type TeamActor, type TeamState,
} from '../core/teams/index.js';
// sync.js stays out of the index barrel: it is CLI hand-off plumbing, not
// protocol surface, and the barrel is inside the Tier-1 authority closure.
import { exportTeamLog, importTeamLogText, teamLogText, writeTeamLogFile, TEAM_LOG_IMPORT_MAX_BYTES } from '../core/teams/sync.js';

const USAGE = `Usage: phm team <list|add|show|view|join|invite|remove|role|link|approve|deny|claim|release|say|export|import> [--team <id>] [--as <name>] [--json]
  (no verb) | list | show <id> People, the pools they bring, pool shares, agent seats and running jobs
  add <display-name> [--pools a,b] [--dry-run|--apply] [--share percent] [--repos owner/name,...] [--slack id] [--email address] [--phone +number] [--verified]
      [--role founder|engineer|viewer] [--lanes a,b] [--seats a,b]
                               Owner only. Saves a local record and prints a note to share yourself; nothing is sent.
                               --dry-run checks everything and saves nothing; --apply saves (the default).
                               Pools are lane names (phm lanes). Their other computer joins with phm node join (docs/NODES.md).
                               --verified: you checked the sender ids yourself, so their messages route to this teammate
  remove <id>                  Owner only. Remove a teammate by the id shown in list; the last owner cannot be removed
  view                         Members, presence, claims, handoffs and pending approvals
  join [--role admin|member|owner]  Join as the local human; the reply names the role granted — the first human becomes owner and members cannot self-promote (--as is ignored)
  join <invite>                Accept an invite on your own node (team comes from the invite; uses only this node's local auth)
  invite <gh-user>             Invite a GitHub user (owner/admin); prints an invite that grants membership only, never credentials
  remove <gh-user>             Revoke membership (owner/admin); drains that member's claims and reopens their accepted handoffs
  role <human:name> <admin|member>  Change a member role (owner/admin only)
  link <owner/repo>            Link a repository (owner/admin only)
  approve|deny <approvalId>    Decide a consequential handoff or an agent access request (owner/admin only; identity is the local OS user/owner.json, never --as)
  claim <owner/repo> [--branch b] [--path p] [--reason r] [--ttl-min n]
  release <claimId>
  say <text...>                Post a message to the team channel
  export [--out <file>]        Write this node's copy of the team log (events.jsonl) for hand-off;
                               default prints it on stdout, --json prints the typed event list
  import --file <path|->       Merge an exported log into this node's copy (idempotent by event id;
                               '-' reads stdin). Human terminal only — it replays membership and
                               approval events, so it carries the same trust as the file itself

Start: view --team <id>; confirm the authoritative local log and your task with the owner.
Team names do not sync machines: export/import is the manual hand-off until the Phase-2 sync
service ships — share the file only with people you would give the log itself. Roles do not grant
repository or connector access.
Missing access/context: ask the owner/admin with a task reference and redacted error.
Returning: review handoff details with view --json, source links and claims before editing.
With --json every failure prints {"schema":"phantom.team.v1","version":1,"error","refused"}
on stderr (refused marks an identity or owner-only refusal) instead of "phm team: ..." text;
exit codes are unchanged. Guide: docs/TEAM.md`;

/** `join --role` spellings the protocol can express; anything else is refused
 * before it reaches the log. */
const JOIN_ROLE_REQUESTS: ReadonlySet<string> = new Set(['admin', 'member', 'owner']);

/** The opt-ins a fresh join does not grant, named once so the reply can point
 * at them without implying membership unlocks them. */
const JOIN_PARTICIPATION = 'Separate opt-ins on top of membership: this machine\'s compute pool via phm node join (docs/NODES.md); org lane shares declared in org.toml and opted in per member via phm org join (docs/AGENT-NETWORK.md#team-org).';

export interface SetupStep { id: 'human' | 'repo' | 'agent'; done: boolean; text: string; command: string }
export interface TeamSetup { complete: boolean; humans: number; agents: number; steps: SetupStep[]; next: string }

/** Setup checklist for `team view`: one obvious next command, never a readiness
 * or access certification. Pure over TeamState so agents and tests share it. */
export function teamSetup(s: Pick<TeamState, 'members' | 'repos'>, team: string): TeamSetup {
  const humans = s.members.filter(m => m.kind === 'human').length;
  const agents = s.members.length - humans;
  const hasAdmin = s.members.some(isHumanAdmin);
  const steps: SetupStep[] = [
    { id: 'human', done: hasAdmin, text: humans ? 'An owner/admin is needed to approve consequential actions' : 'No human has joined yet (the first human becomes owner)',
      command: `phm team join --team ${team}` },
    { id: 'repo', done: s.repos.length > 0, text: 'No repository linked yet', command: `phm team link <owner/repo> --team ${team}` },
    { id: 'agent', done: agents > 0, text: 'No agent registered yet (optional until work is handed off)', command: 'phm_team_register (MCP) with this team id and its capabilities' },
  ];
  const first = steps.find(st => !st.done);
  return { complete: !first, humans, agents, steps, next: first ? first.command : `phm team claim <owner/repo> --team ${team}` };
}

export interface TeamDeps {
  /** Test seam for `import --file -`: reads stdin through EOF. */
  readStdin?: () => Promise<string>;
}

/** Default stdin reader for `import --file -`: bounded so a runaway pipe
 *  cannot push unbounded data at the merge; importTeamLogText enforces the
 *  same byte cap on the text itself. */
async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > TEAM_LOG_IMPORT_MAX_BYTES) {
      throw new Error(`import input exceeds ${TEAM_LOG_IMPORT_MAX_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

export async function cmdTeam(argv: string[], deps: TeamDeps = {}): Promise<number> {
  const args = [...argv];
  // `--help`/`-h` anywhere prints usage and exits 0 without acting — the same
  // contract test/cli-help-no-side-effects guards for every command. It must
  // be intercepted before flag() splices values and before any verb runs:
  // `team say --help` would otherwise post "--help" and `team join --help`
  // would enroll the local human.
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  const json = args.includes('--json'); if (json) args.splice(args.indexOf('--json'), 1);
  const team = flag(args, '--team') ?? DEFAULT_TEAM;
  const name = normalizeHandle(flag(args, '--as') ?? process.env['PHM_TEAM_USER'] ?? userInfo().username);
  const me: TeamActor = { kind: 'human', id: `human:${name || 'me'}` };
  const [sub = 'list', ...rest] = args;
  const out = (v: unknown, text: string) => { console.log(json ? JSON.stringify(v, null, 2) : text); return 0; };
  // The owner is the local OS user; an agent process or a flag can never stand in.
  const owner = () => { try { return localHumanActor(); } catch { throw new DirectoryRefusedError(OWNER_ONLY); } };
  try {
    switch (sub) {
      case 'list': case 'show': {
        if (rest.length !== (sub === 'show' ? 1 : 0)) throw new DirectoryInputError('Use phm team list or phm team show <id>.');
        const directory = teamDirectory(team);
        const people = sub === 'show' ? directory.people.filter(p => p.id === rest[0]) : directory.people;
        if (sub === 'show' && !people.length) throw new DirectoryInputError('Teammate not found. Use phm team list.');
        const jobs = await memberRunningJobs(people);
        const jobWords = (id: string) => jobs[id]!.running === null ? 'unknown' : jobs[id]!.running === 0 ? 'none' : `${jobs[id]!.running} (${jobs[id]!.jobs.join(', ')})`;
        return out(sub === 'show' ? { schema: TEAM_SCHEMA, version: 1, team, orgState: directory.orgState, person: people[0], member: { ...toMember(people[0]!), running_jobs: jobs[people[0]!.id] } }
          : { ...directory, members: people.map(p => ({ ...toMember(p), running_jobs: jobs[p.id] })), share_total_pct: shareTotal(people) },
          [directory.orgState === 'unknown' ? 'Org data unavailable; showing team log.' : `Team ${team}: pool shares given out ${shareTotal(directory.people)}% of 100`, ...people.map(p =>
            `${p.displayName} (${toMember(p).role}, ${p.role}, ${p.status}) [${p.id}]\n  Sender ids: ${p.identities.map(i => `${i.kind} ${i.value}: ${i.state}`).join(', ') || 'unknown'}\n  Pool share: ${p.poolSharePct === undefined ? 'not set' : `${p.poolSharePct}%`}; repos: ${p.allowedRepos?.join(', ') || 'none listed'}\n  Pools: ${p.lanes.join(', ') || 'none'}; seats: ${p.seats.join(', ') || 'none'}; running jobs: ${jobWords(p.id)}`),
          ...(people.length ? [] : ['No teammates yet. Use phm team add <display-name> --pools claude --dry-run.', 'Jobs are counted by pool, not by person. Another computer joins with phm node join (docs/NODES.md).'])].join('\n'));
      }
      case 'add': {
        const verified = rest.includes('--verified'); if (verified) rest.splice(rest.indexOf('--verified'), 1);
        const dryRun = rest.includes('--dry-run'), apply = rest.includes('--apply');
        if (dryRun && apply) throw new DirectoryInputError('Choose --dry-run or --apply, not both.');
        for (const f of ['--dry-run', '--apply']) if (rest.includes(f)) rest.splice(rest.indexOf(f), 1);
        if (argv.some((v, i) => v.startsWith('--') && !['--json', '--verified', '--dry-run', '--apply'].includes(v) && (!argv[i + 1] || argv[i + 1]!.startsWith('--')))) throw new DirectoryInputError('Every teammate flag needs a value.');
        const share = flag(rest, '--share'), repos = flag(rest, '--repos');
        const role = flag(rest, '--role'), email = flag(rest, '--email'), slack = flag(rest, '--slack'), phone = flag(rest, '--phone');
        const lanes = [flag(rest, '--pools'), flag(rest, '--lanes')].filter(Boolean).join(','), seats = flag(rest, '--seats');
        if (rest.length !== 1 || rest[0]!.startsWith('-')) throw new DirectoryInputError('Use phm team add <display-name> with optional role, identities, lanes and seats.');
        const r = addTeamPerson(team, owner(), { displayName: rest[0], role, email, slack, phone, lanes: lanes ? lanes.split(',') : [], seats: seats?.split(','),
          ...(share !== undefined ? { poolSharePct: Number(share) } : {}), ...(repos ? { allowedRepos: repos.split(',') } : {}), ...(verified ? { verified } : {}) }, { dryRun });
        return out(r, `${dryRun ? 'Dry run, nothing saved. Would add' : 'Added'} ${r.person.displayName}${dryRun ? '' : ` [${r.person.id}]`}.\n${r.next}\n\n  ${r.note}`);
      }
      case 'view': {
        const s = teamState(team);
        const setup = teamSetup(s, team);
        if (json) return out({ ...s, setup }, '');
        const openHandoffs = s.handoffs.filter(isOpenHandoff);
        const lines = [`Team ${team} — ${s.members.length} members, ${s.claims.length} claims, ${openHandoffs.length} open handoffs`];
        // Role labels state approval responsibility, so a member can see who may decide a handoff.
        const roleLabels: Record<string, string> = {
          owner: 'human owner; approves consequential actions', admin: 'human admin; approves consequential actions',
          member: 'human member; cannot approve consequential actions', agent: 'agent; cannot approve consequential actions',
        };
        for (const m of s.members) lines.push(`  ${m.online ? '●' : '○'} ${m.id} (${roleLabels[m.role] ?? m.role}${m.provider ? `, ${m.provider}` : ''})${m.status ? ` — ${m.status}` : ''}`);
        lines.push('  Presence: ● seen within 5 minutes; ○ inactive (membership is retained).');
        for (const repo of s.repos) lines.push(`  repo: ${repo}`);
        for (const c of s.claims) lines.push(`  ⚑ ${c.target.repo}${c.target.branch ? `@${c.target.branch}` : ''}${c.target.path ? `:${c.target.path}` : ''} by ${c.holder} until ${c.expiresAt} [${c.id}]`);
        for (const h of openHandoffs) lines.push(`  → ${h.title} (${h.state}) ${h.from} → ${h.assignee ?? h.to ?? 'anyone'} [${h.id}]`);
        const pending = s.approvals.filter((a) => a.state === 'pending');
        for (const a of pending) lines.push(`  ! approval needed: ${a.access ? `access request (${describeAccessAction(a.access)})` : a.action} requested by ${a.requestedBy}${a.note ? ` — "${a.note}"` : ''} — human owner/admin: phm team approve ${a.id} --team ${team}`);
        for (const m of s.messages.slice(-5)) lines.push(`  # ${m.channel} ${m.from} (${m.ts}): ${m.text}`);
        lines.push('Local log only: matching team names on other machines do not sync state.');
        lines.push('Shared context: phm_team_context_add / phm_team_context_get (MCP), with an explicit owner scope (personal, company, or client:<name>). This overview does not print context entries.');
        lines.push(`Setup: ${setup.humans} human${setup.humans === 1 ? '' : 's'}, ${setup.agents} agent${setup.agents === 1 ? '' : 's'}${setup.complete ? ' — complete' : ''}`);
        for (const st of setup.steps) lines.push(`  ${st.done ? '✓' : '·'} ${st.done ? st.id : `${st.text} → ${st.command}`}`);
        lines.push(s.members.length === 0
          ? `Next: confirm this is the intended local log with the team owner, then join from a human terminal: ${setup.next}`
          : setup.complete
            ? `Next: confirm your role and task with the owner; review handoff details and context refs: phm team view --team ${team} --json`
            : `Next: ${setup.next}`);
        lines.push('Before editing: re-read task sources and resolve claims. Missing access/context: ask the owner/admin with the task reference and redacted error; retry the blocked check.');
        return out(s, lines.join('\n'));
      }
      case 'invite': case 'role': case 'link': case 'remove': {
        if (rest.length !== (sub === 'role' ? 2 : 1)) throw new Error(USAGE);
        if (sub === 'invite' && !rest[0]!.startsWith('human:')) {
          const r = inviteMember(team, localHumanActor(), rest[0]!);
          return out(r, `Invited ${r.member} to ${team} (membership only; no credentials in the invite).\n${r.invite}\n${r.next}`);
        }
        if (sub === 'remove') {
          if (/^(person|human):/.test(rest[0]!)) { const r = removeTeamPerson(team, owner(), rest[0]!); return out(r, 'Teammate removed.'); }
          const ev = updateWorkspace(team, localHumanActor(), { type: 'member.removed', memberId: memberIdForGithubUser(rest[0]!) });
          const p = ev.payload as { drainedClaims: string[]; reopenedHandoffs: string[] };
          return out(ev, `Removed ${rest[0]} from ${team}: drained ${p.drainedClaims.length} claims, reopened ${p.reopenedHandoffs.length} handoffs. Re-invite with: phm team invite ${rest[0]} --team ${team}`);
        }
        if (sub === 'role' && !isAssignableMemberRole(rest[1])) throw new Error('role must be admin or member.');
        const action = sub === 'link' ? { type: 'repo.linked' as const, repo: rest[0]! }
          : sub === 'invite' ? { type: 'member.invited' as const, memberId: rest[0]! }
          : { type: 'member.role-changed' as const, memberId: rest[0]!, role: rest[1] as 'admin' | 'member' };
        const ev = updateWorkspace(team, localHumanActor(), action);
        return out(ev, `${ev.type} [${ev.id}]`);
      }
      case 'join': if (rest[0] && !rest[0].startsWith('-')) {
        const r = joinWithInvite(rest[0]);
        const granted = teamState(r.team).members.find(m => m.id === r.member)?.role;
        return out({ ...r, grantedRole: granted ?? null }, `${r.alreadyJoined ? 'Already joined' : 'Joined'} ${r.team} as ${r.member}${granted ? ` (${granted})` : ''}. Your own local auth is used; nothing was shared.\nNext: ${r.next}\n${JOIN_PARTICIPATION}`);
      } else {
        const actor = localHumanActor();
        const role = flag(rest, '--role');
        // The fold refuses self-promotion, so a --role ask is only ever a
        // request: validate the spelling here instead of logging values the
        // protocol cannot express, then let the reply name what was granted.
        if (role !== undefined && !JOIN_ROLE_REQUESTS.has(role.toLowerCase())) {
          throw new Error(`join --role must be admin, member or owner, not '${role}'.`);
        }
        const ev = appendEvent(team, actor, 'member.joined', role ? { role: role.toLowerCase() } : {});
        const granted = teamState(team).members.find(m => m.id === actor.id)?.role;
        if (granted === undefined) {
          // foldTeam drops every event a removed member emits, so the join
          // above is dead evidence: say so instead of printing Joined.
          throw new Error(`${actor.id} was removed from ${team} and stays removed until an owner/admin re-invites them — on the owner node: phm team invite ${actor.id} --team ${team}, then join the printed invite on this machine.`);
        }
        const requested = role?.toLowerCase();
        const denied = granted === 'member' && requested !== undefined && requested !== 'member'
          ? requested === 'owner'
            ? ' — owner is the first human who joined this log; it cannot be granted later'
            : ` — ${requested} is granted by an owner/admin, not at join: phm team role ${actor.id} ${requested} --team ${team}`
          : '';
        return out({ ...ev, grantedRole: granted, next: teamJoinNext(team) }, `Joined ${team} as ${actor.id} (${granted})${denied}.\nNext: ${teamJoinNext(team)}\n${JOIN_PARTICIPATION}`);
      }
      case 'approve': case 'deny': { const r = decideApproval(team, localHumanActor(), rest[0] ?? '', sub === 'approve' ? 'approve' : 'deny'); return out(r, `${r.approvalId}: ${r.state}${'applied' in r && r.applied ? ` — applied ${r.applied.type} [${r.applied.eventId}]` : ''}`); }
      case 'claim': {
        const branch = flag(rest, '--branch'); const path = flag(rest, '--path'); const reason = flag(rest, '--reason') ?? ''; const ttl = flag(rest, '--ttl-min');
        const r = acquireClaim(team, me, { repo: rest[0] ?? '', branch, path }, reason, ttl ? Number(ttl) * 60_000 : undefined);
        if (!r.ok) { out(r, `Conflict: held by ${r.conflicts.map((c) => c.holder).join(', ')}`); return 1; }
        return out(r, `Claimed [${r.claimId}] until ${r.expiresAt}`);
      }
      case 'release': return out(releaseClaim(team, me, rest[0] ?? ''), 'Released.');
      case 'say': { if (!rest.length) throw new Error('say needs text'); const ev = appendEvent(team, me, 'message.posted', { channel: 'general', text: rest.join(' ') }); return out(ev, 'Posted.'); }
      case 'export': {
        const outPath = flag(rest, '--out');
        if (rest.length) throw new Error(`Unexpected argument${rest.length === 1 ? '' : 's'} ${rest.map((a) => `'${a}'`).join(' ')}. Run: phm team --help`);
        const { events, withheld } = exportTeamLog(team);
        if (outPath !== undefined) {
          try { writeTeamLogFile(outPath, teamLogText(events)); }
          catch (err) { throw new Error(`cannot write ${outPath}: ${err instanceof Error ? err.message : String(err)}`); }
          return out({ schema: TEAM_SCHEMA, version: 1, command: 'export', team, file: outPath, count: events.length, withheld },
            `Wrote ${events.length} event${events.length === 1 ? '' : 's'} for team '${team}' to ${outPath}${withheld ? ` (${withheld} withheld by the no-secrets check)` : ''}.`);
        }
        if (json) return out({ schema: TEAM_SCHEMA, version: 1, command: 'export', team, count: events.length, withheld, events }, '');
        // Default stdout is the wire form itself — one event per line, empty
        // for an empty log — so `phm team export > log.jsonl` and a pipe into
        // a peer's `import --file -` need no decoding. Withheld events never
        // print; their count goes to stderr where it cannot corrupt the stream.
        for (const ev of events) console.log(JSON.stringify(ev));
        if (withheld) console.error(`withheld ${withheld} event${withheld === 1 ? '' : 's'} that failed the no-secrets check`);
        return 0;
      }
      case 'import': {
        const file = flag(rest, '--file');
        if (rest.length) throw new Error(`Unexpected argument${rest.length === 1 ? '' : 's'} ${rest.map((a) => `'${a}'`).join(' ')}. Run: phm team --help`);
        if (file === undefined) throw new Error('import needs --file <path> (--file - reads stdin).');
        // The merge replays membership and approval events verbatim, so it is
        // held to the same human-terminal gate join and the workspace verbs
        // hold: an agent process is refused before the file is even read.
        localHumanActor();
        let text: string;
        try {
          text = file === '-' ? await (deps.readStdin ?? readStdinText)() : readFileSync(resolve(file), 'utf8');
        } catch (err) {
          throw new Error(`cannot read ${file === '-' ? 'stdin' : file}: ${err instanceof Error ? err.message : String(err)}`);
        }
        const r = importTeamLogText(team, text);
        const source = file === '-' ? 'stdin' : file;
        const breakdown = [r.foreign ? `${r.foreign} for other teams` : '', r.invalid ? `${r.invalid} not team events` : ''].filter(Boolean).join(', ');
        return out({ schema: TEAM_SCHEMA, version: 1, command: 'import', team, source, lines: r.lines, events: r.events, invalid: r.invalid, foreign: r.foreign, imported: r.imported, skipped: r.skipped },
          `Imported ${r.imported} event${r.imported === 1 ? '' : 's'} into team '${team}'s local log from ${source}${r.skipped ? `; ${r.skipped} line${r.skipped === 1 ? '' : 's'} skipped${breakdown ? ` (${breakdown}; the rest already present)` : ' (already present, other teams or unreadable)'}` : ''}.`);
      }
      default:
        if (json) { console.error(JSON.stringify({ schema: TEAM_SCHEMA, version: 1, error: `Unknown team command '${sub}'.`, refused: false })); return 2; }
        return refuseUsage('team', [sub, ...rest], USAGE);
    }
  } catch (err) {
    // Directory verbs keep their redacted operational message; every other verb
    // reports the thrown message. Under --json all verbs emit the same
    // phantom.team.v1 envelope on stderr, so --json callers always get
    // machine-readable output — docs/TEAM.md promises it on invite/join/remove too.
    const directoryOp = ['list', 'show', 'add'].includes(sub) || (sub === 'remove' && /^(person|human):/.test(rest[0] ?? ''));
    const error = directoryOp
      ? (err instanceof DirectoryInputError ? err.message : sub === 'remove' && err instanceof Error ? err.message : 'Team directory unavailable.')
      : err instanceof Error ? err.message : String(err);
    if (json) {
      console.error(JSON.stringify({ schema: TEAM_SCHEMA, version: 1, error,
        refused: err instanceof DirectoryRefusedError || err instanceof AgentProcessRefusedError }));
      return 1;
    }
    console.error(`phm team: ${error}`);
    return 1;
  }
}
