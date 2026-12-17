/**
 * `phm sessions`: the tree of every fleet agent session (no verb), one session's
 * live log (tail; cmdJobTail in job.ts), one session as a conversation (thread), every
 * session as a short conversation (threads), words looked for in every
 * session's whole conversation (find), MCP gateway
 * sessions (list, revoke) and resumable agent sessions (create, show, resume,
 * terminate; list shows both kinds). Thin handler: logic lives in
 * src/core/fleet/live-sessions.ts, src/core/gateway-sessions.ts and
 * src/core/agents/session.ts.
 */
import { parseArgs } from 'node:util';
import { frameSessionTranscript, getBusCliAdapter, type BusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { listGatewaySessions, revokeGatewaySession } from '../core/gateway-sessions.js';
import {
  AgentSessionError, createAgentSession, getAgentSession, listAgentSessions, resumeAgentSession, terminateAgentSession,
  type AgentSession, type SessionErrorCode,
} from '../core/agents/session.js';
import { renderLiveSessionsText, SESSION_FILTER_RE } from '../core/fleet/live-sessions.js';
import { readLiveSessions } from '../core/fleet/live-sessions-read.js';
import { getFleetSessions } from '../core/fleet/runs-sessions.js';
import { renderSessionThreadText, SESSION_ID_RE, type SessionThreadDepth, type SessionThreadV1 } from '../core/fleet/session-thread.js';
import { readSessionThread } from '../core/fleet/session-thread-read.js';
import { renderSessionThreadsText, type SessionThreadsV1 } from '../core/fleet/session-threads.js';
import { readSessionFind, readSessionThreads } from '../core/fleet/session-threads-read.js';
import { FIND_QUERY_CHARS, findWords, renderSessionFindText, type SessionFindV1 } from '../core/fleet/session-find.js';
import { reconcileSessions, renderSessionReconciliation } from '../core/fleet/session-reconciliation.js';
import { scrubSecrets } from '../core/util/scrub-secrets.js';
import { cliErrorMessage, reportCliError } from './errors.js';

const USAGE = `Usage:
  phm sessions [--lane <lane>] [--repo <repo>] [--json] [--live] [--frame <cli>]
                                      Every agent session as one tree: leader, workers,
                                      subagents. Each row: model, repo, state, when it last
                                      spoke (quiet after 10 min) and its last message.
                                      Finished ones stay an hour; --live shows only running
                                      ones. Read only.
  phm sessions tail <id> [--follow] [--lines N] [--json] [--frame <cli>]
                                      What one session is doing now: its last 200 log lines,
                                      redacted; --follow streams new ones (one JSON object
                                      per line with --json). Exit 2 for an unknown id.
  phm sessions thread <id> [--all] [--json] [--frame <cli>]
                                      One session as a conversation: a summary, then its brief,
                                      recorded steps, commands, changed files, notes, the bus
                                      messages about it and its last message. The id is
                                      leader, a job id or a subagent id. It shows the newest
                                      few of each; --all shows the earlier ones the same
                                      records hold. Read only; exit 2 for an unknown id.
  phm sessions threads [--lane <lane>] [--repo <repo>] [--live] [--json] [--frame <cli>]
                                      Every session as a short conversation on one screen:
                                      its summary and its newest 3 messages, yours included,
                                      leader first. Up to 40 sessions, running ones before
                                      ended ones. Read only; exit 1
                                      when the session list could not be read.
  phm sessions find <words> [--lane <lane>] [--repo <repo>] [--live] [--json] [--frame <cli>]
                                      The sessions whose whole conversation holds every
                                      word, with the messages that hold one. Looks through
                                      what thread <id> --all shows, in up to 120
                                      sessions. Read only; exit 1 when the session list
                                      could not be read.
  phm sessions list [--json]          Show gateway sessions and agent sessions
  phm sessions reconcile [--json]     Check local runs: live, finished or unknown. Read only.
  phm sessions revoke <id> [--json]   Block a gateway session's next tool call
  phm sessions create --agent <id> --agent-version <n> --environment <id> --job <queue-job-id> [--dir <queue-directory>] [--json]
                                      Start an agent session; the queue job is turn 1
  phm sessions show <sesn_id> [--json]
                                      Status, turns and the full event log
  phm sessions resume <sesn_id> [--scope <text>] [--acceptance <text>] [--json]
                                      Queue the next turn (--scope is required when idle;
                                      omit it to retry a blocked turn)
  phm sessions terminate <sesn_id> [--reason <text>] [--json]
                                      End an agent session; its queue jobs are untouched
--frame <cli> on the tree, thread, threads and find prints the same read as one
bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT SESSION
TRANSCRIPT markers — the same frame the bus reads produce, under its own
markers so a session block can never pass for a bus page — with --json
carrying it as framed beside the full projection and the cut stated when the
32 KiB bound clips the page. tail takes --frame too: the same bounded page
its plain read prints, under BEGIN/END UNTRUSTED JOB LOG TAIL markers with
--json carrying it as framed on the status record; --follow streams and
takes no frame. <cli> is claude, codex, devin, cursor or grok.
Agent session statuses: idle, running, rescheduling, terminated. See docs/SESSIONS.md.
`;

const AGENT_VERBS: Record<string, string[]> = {
  create: ['agent', 'agent-version', 'environment', 'job', 'dir'],
  show: [],
  resume: ['scope', 'acceptance'],
  terminate: ['reason'],
};

function sessionUsageError(message: string, command: string, error?: unknown): 2 {
  reportCliError(scrubSecrets(`${message}\nFix: ${command}`), error);
  return 2;
}

function sessionParseError(command: string, error: unknown): 2 {
  // Node may quote caller-supplied arguments in the first line.
  const reason = error instanceof Error ? error.message.split(/\r?\n/, 1)[0] : 'Invalid arguments.';
  return sessionUsageError(reason, `Run \`phm ${command} --help\` for the accepted arguments.`, error);
}

function validateSessionFilters(command: string, values: { lane?: string; repo?: string }): boolean {
  for (const [key, example] of [['lane', 'claude'], ['repo', 'phantom']] as const) {
    const value = values[key];
    if (value !== undefined && !SESSION_FILTER_RE.test(value)) {
      sessionUsageError(
        `--${key} needs a name starting with a letter or digit, using at most 80 letters, digits, dots, underscores or hyphens.`,
        `Use a name, for example \`phm ${command} --${key} ${example}\`.`,
      );
      return false;
    }
  }
  return true;
}

/**
 * `--frame <cli>` resolves through the same adapter table every bus read uses.
 * parseArgs keeps only the last value on a repeat, so the raw args are counted
 * here; a repeated flag or an unknown cli name is a usage error decided before
 * any store read. `adapter` stays undefined when the flag is absent.
 */
function resolveSessionFrame(command: string, args: readonly string[], frame: string | undefined): { ok: true; adapter?: BusCliAdapter } | { ok: false } {
  const fix = `Pass one supported CLI, for example \`phm ${command} --frame codex\`.`;
  if (args.filter(arg => arg === '--frame' || arg.startsWith('--frame=')).length > 1) {
    sessionUsageError('--frame was passed more than once. Each transcript uses one CLI format.', fix);
    return { ok: false };
  }
  if (frame === undefined) return { ok: true };
  const adapter = getBusCliAdapter(frame);
  if (adapter === undefined) {
    sessionUsageError(`Unsupported --frame value. Supported CLIs are ${BUS_CLIS.join(', ')}.`, fix);
    return { ok: false };
  }
  return { ok: true, adapter };
}

function sessionLine(s: AgentSession): string {
  const last = s.turns.at(-1);
  return `${s.id}  ${s.status.padEnd(12)}  ${s.agent.id} v${s.agent.version}  env ${s.environmentId}  turn ${s.turns.length}${last ? ` ${last.jobId} ${last.queueStatus}` : ''}`;
}

const exitFor = (code: SessionErrorCode): number => (code === 'invalid-id' || code === 'invalid' ? 2 : 1);

async function runAgentVerb(verb: string, args: string[], json: boolean): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args, allowPositionals: true, strict: true,
      options: { json: { type: 'boolean' }, ...Object.fromEntries(AGENT_VERBS[verb].map(key => [key, { type: 'string' as const }])) },
    }));
  } catch (error) {
    return sessionParseError(`sessions ${verb}`, error);
  }
  if (positionals.length !== (verb === 'create' ? 0 : 1)) {
    if (verb === 'create') return sessionUsageError('The create verb takes named options for the agent, environment and job.', 'Run `phm sessions create --help` for the required flags.');
    return sessionUsageError(`The ${verb} verb needs exactly one agent session ID.`, 'Run `phm sessions list` and pass one of the sesn_ IDs.');
  }
  const str = (key: string): string | undefined => (typeof values[key] === 'string' ? values[key] as string : undefined);
  try {
    if (verb === 'create') {
      const missing = ['agent', 'agent-version', 'environment', 'job'].filter(key => !str(key)?.trim());
      if (missing.length) throw new AgentSessionError('invalid', `Session creation needs values for ${missing.map(key => `--${key}`).join(', ')}.`);
      const version = str('agent-version')!;
      const session = await createAgentSession({
        agentId: str('agent')!, agentVersion: /^\d+$/.test(version) ? Number(version) : NaN,
        environmentId: str('environment')!, jobId: str('job')!, queueDir: str('dir'),
      });
      if (json) console.log(JSON.stringify({ ok: true, session }));
      else console.log(`Created ${session.id} (${session.status}). Turn 1 is job ${session.turns[0].jobId}.`);
      return 0;
    }
    const id = positionals[0];
    if (verb === 'show') {
      const { session, events } = await getAgentSession(id);
      if (json) { console.log(JSON.stringify({ session, events })); return 0; }
      console.log(sessionLine(session));
      for (const turn of session.turns) console.log(`  turn ${turn.turn}  ${turn.jobId}  ${turn.queueStatus}  (${turn.source}, ${turn.queuedAt})`);
      if (session.terminatedAt) console.log(`  terminated ${session.terminatedAt}${session.terminationReason ? `: ${session.terminationReason}` : ''}`);
      if (session.queueError) console.log(`  queue unreadable, showing last observation: ${session.queueError}`);
      if (session.skippedLines) console.log(`  ${session.skippedLines} unreadable log line(s) skipped`);
      return 0;
    }
    if (verb === 'resume') {
      const { session, job } = await resumeAgentSession(id, { scope: str('scope'), acceptance: str('acceptance') });
      if (json) console.log(JSON.stringify({ ok: true, session, job }));
      else console.log(`Queued turn ${session.turns.length} of ${session.id} as job ${job.id}. Status: ${session.status}.`);
      return 0;
    }
    const { session, alreadyTerminated } = await terminateAgentSession(id, { reason: str('reason') });
    if (json) console.log(JSON.stringify({ ok: true, alreadyTerminated, session }));
    else console.log(alreadyTerminated ? `${session.id} was already terminated.` : `Terminated ${session.id}. Its queue jobs are unchanged.`);
    return 0;
  } catch (error) {
    const code: SessionErrorCode | 'error' = error instanceof AgentSessionError ? error.code : 'error';
    const message = cliErrorMessage(error);
    if (json) console.log(JSON.stringify({ ok: false, reason: code, error: message }));
    else {
      let fix = '';
      if (code === 'invalid-id') fix = 'Run `phm sessions list` and pass one of the sesn_ IDs.';
      if (code === 'invalid' && verb === 'create') fix = 'Run `phm sessions create --help` for the required values.';
      if (code === 'running' && verb === 'resume') fix = `Check the current turn with \`phm sessions show ${positionals[0]}\` before retrying.`;
      reportCliError(fix ? `${message}\nFix: ${fix}` : message, error);
    }
    return code === 'error' ? 1 : exitFor(code);
  }
}

/** `phm sessions [--lane L] [--repo R] [--json] [--live]`: the session tree. The reader is injectable for tests. */
export async function cmdLiveSessions(args: string[], read: typeof readLiveSessions = readLiveSessions): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { process.stdout.write(USAGE); return 0; }
  let values: { json?: boolean; live?: boolean; lane?: string; repo?: string; frame?: string };
  try {
    ({ values } = parseArgs({ args, strict: true, allowPositionals: false,
      options: { json: { type: 'boolean' }, live: { type: 'boolean' }, lane: { type: 'string' }, repo: { type: 'string' }, frame: { type: 'string' } } }));
  } catch (error) {
    return sessionParseError('sessions', error);
  }
  if (!validateSessionFilters('sessions', values)) return 2;
  const frame = resolveSessionFrame('sessions', args, values.frame);
  if (!frame.ok) return 2;
  const list = await read({ lane: values.lane ?? null, repo: values.repo ?? null, ...(values.live ? { live: true } : {}) });
  if (frame.adapter !== undefined) {
    const framed = frameSessionTranscript(frame.adapter.cli, renderLiveSessionsText(list).split('\n'));
    console.log(values.json ? JSON.stringify({ ...list, framed }, null, 2) : framed);
  } else {
    console.log(values.json ? JSON.stringify(list, null, 2) : renderLiveSessionsText(list));
  }
  return 0;
}

/**
 * `phm sessions thread <id> [--all] [--json]`: one session as a conversation. `--all` asks for depth `full` (the read is
 * given a second argument only then). Exit 0 read, 1 sessions unreadable, 2 usage or unknown id.
 */
export async function cmdSessionThread(args: string[],
  read: (id: string, depth?: SessionThreadDepth) => Promise<SessionThreadV1> = (id, depth) => readSessionThread(id, { depth })): Promise<number> {
  let values: { json?: boolean; all?: boolean; frame?: string }, positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { json: { type: 'boolean' }, all: { type: 'boolean' }, frame: { type: 'string' } } }));
  } catch (error) {
    return sessionParseError('sessions thread', error);
  }
  const id = positionals[0];
  if (positionals.length !== 1 || id === undefined || !SESSION_ID_RE.test(id)) {
    return sessionUsageError('The thread verb needs one valid session ID.', 'Run `phm sessions` for IDs, or run `phm sessions thread leader` for the leader.');
  }
  const frame = resolveSessionFrame('sessions thread leader', args, values.frame);
  if (!frame.ok) return 2;
  const thread = values.all ? await read(id, 'full') : await read(id);
  if (frame.adapter !== undefined) {
    const framed = frameSessionTranscript(frame.adapter.cli, renderSessionThreadText(thread).split('\n'));
    console.log(values.json ? JSON.stringify({ ...thread, framed }, null, 2) : framed);
    return thread.session ? 0 : thread.sources.sessions === 'unavailable' ? 1 : 2;
  }
  if (thread.session) { console.log(values.json ? JSON.stringify(thread, null, 2) : renderSessionThreadText(thread)); return 0; }
  const unreadable = thread.sources.sessions === 'unavailable';
  if (values.json) console.log(JSON.stringify(thread, null, 2));
  else process.stderr.write(`${thread.gaps.join('\n')}${unreadable ? '' : '\nSee every session: phm sessions'}\n`);
  return unreadable ? 1 : 2;
}

/** `phm sessions threads [--lane L] [--repo R] [--live] [--json]`: every session as a short conversation. Exit 0 read, 1 sessions unreadable, 2 usage. */
export async function cmdSessionThreads(args: string[],
  read: (filter: { lane: string | null; repo: string | null; live?: boolean }) => Promise<SessionThreadsV1> = filter => readSessionThreads(filter)): Promise<number> {
  let values: { json?: boolean; live?: boolean; lane?: string; repo?: string; frame?: string };
  try {
    ({ values } = parseArgs({ args, strict: true, allowPositionals: false,
      options: { json: { type: 'boolean' }, live: { type: 'boolean' }, lane: { type: 'string' }, repo: { type: 'string' }, frame: { type: 'string' } } }));
  } catch (error) {
    return sessionParseError('sessions threads', error);
  }
  if (!validateSessionFilters('sessions threads', values)) return 2;
  const frame = resolveSessionFrame('sessions threads', args, values.frame);
  if (!frame.ok) return 2;
  const threads = await read({ lane: values.lane ?? null, repo: values.repo ?? null, ...(values.live ? { live: true } : {}) });
  const unreadable = threads.sources.sessions === 'unavailable';
  if (frame.adapter !== undefined) {
    const framed = frameSessionTranscript(frame.adapter.cli, renderSessionThreadsText(threads).split('\n'));
    console.log(values.json ? JSON.stringify({ ...threads, framed }, null, 2) : framed);
  } else if (values.json) console.log(JSON.stringify(threads, null, 2));
  else if (unreadable) process.stderr.write(`${threads.gaps.join('\n')}\n`);
  else console.log(renderSessionThreadsText(threads));
  return unreadable ? 1 : 0;
}

/**
 * `phm sessions find <words> [--lane L] [--repo R] [--live] [--json]`: the sessions whose whole conversation holds every word.
 * Exit 0 read (finding nothing is still a read), 1 sessions unreadable, 2 usage.
 */
export async function cmdSessionFind(args: string[],
  read: (query: string, filter: { lane: string | null; repo: string | null; live?: boolean }) => Promise<SessionFindV1> = (query, filter) => readSessionFind(query, filter)): Promise<number> {
  let values: { json?: boolean; live?: boolean; lane?: string; repo?: string; frame?: string }, positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args, strict: true, allowPositionals: true,
      options: { json: { type: 'boolean' }, live: { type: 'boolean' }, lane: { type: 'string' }, repo: { type: 'string' }, frame: { type: 'string' } } }));
  } catch (error) {
    return sessionParseError('sessions find', error);
  }
  const query = positionals.join(' ');
  if (query.length > FIND_QUERY_CHARS) {
    return sessionUsageError(`The search query exceeds ${FIND_QUERY_CHARS} characters.`, 'Retry with fewer words, for example `phm sessions find rebase`.');
  }
  if (findWords(query).length === 0) {
    return sessionUsageError('The search needs at least one word of two or more characters.', 'Try `phm sessions find rebase`, replacing rebase with your search term.');
  }
  if (!validateSessionFilters('sessions find rebase', values)) return 2;
  const frame = resolveSessionFrame('sessions find rebase', args, values.frame);
  if (!frame.ok) return 2;
  const found = await read(query, { lane: values.lane ?? null, repo: values.repo ?? null, ...(values.live ? { live: true } : {}) });
  const unreadable = found.sources.sessions === 'unavailable';
  if (frame.adapter !== undefined) {
    const framed = frameSessionTranscript(frame.adapter.cli, renderSessionFindText(found).split('\n'));
    console.log(values.json ? JSON.stringify({ ...found, framed }, null, 2) : framed);
  } else if (values.json) console.log(JSON.stringify(found, null, 2));
  else if (unreadable) process.stderr.write(`${found.gaps.join('\n')}\n`);
  else console.log(renderSessionFindText(found));
  return unreadable ? 1 : 0;
}

export async function cmdReconcileSessions(args: string[], read: typeof getFleetSessions = getFleetSessions): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ args, strict: true, allowPositionals: false, options: { json: { type: 'boolean' } } }));
  } catch (error) { return sessionParseError('sessions reconcile', error); }
  const report = reconcileSessions(await read());
  console.log(values.json ? JSON.stringify(report, null, 2) : renderSessionReconciliation(report));
  return 0;
}

export async function cmdSessions(args: string[]): Promise<number> {
  // No verb: the live list. `--json` alone stays the live list too; `list --json` is the gateway list.
  if (args[0] === undefined || args[0].startsWith('-')) return cmdLiveSessions(args);
  const json = args.includes('--json');
  const rest = args.filter(arg => arg !== '--json');
  const [sub, ...more] = rest;
  if (sub === undefined || sub === '--help' || sub === '-h' || sub === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (more.includes('--help') || more.includes('-h')) { process.stdout.write(USAGE); return 0; }
  if (sub === 'reconcile') return cmdReconcileSessions(args.slice(1));
  if (sub === 'thread') return cmdSessionThread(args.slice(1));
  if (sub === 'threads') return cmdSessionThreads(args.slice(1));
  if (sub === 'find') return cmdSessionFind(args.slice(1));
  if (sub === 'tail') return (await import('./job.js')).cmdJobTail(args.slice(1), {}, 'session');

  if (sub === 'list' && more.length === 0) {
    const sessions = listGatewaySessions();
    const agent = await listAgentSessions().catch((error: unknown) => ({
      sessions: [] as AgentSession[], errors: [{ id: '*', error: error instanceof Error ? error.message : 'Agent sessions unreadable' }],
    }));
    if (json) { console.log(JSON.stringify({ sessions, agentSessions: agent.sessions, agentSessionErrors: agent.errors })); return 0; }
    if (sessions.length === 0) console.log('No gateway sessions yet. Start one with: phm mcp');
    for (const s of sessions) console.log(`${s.id}  ${s.status.padEnd(7)}  ${s.caller}  started ${s.startedAt}`);
    if (agent.sessions.length || agent.errors.length) {
      console.log('Agent sessions:');
      for (const s of agent.sessions) console.log(`  ${sessionLine(s)}`);
      for (const e of agent.errors) console.log(`  ${e.id}  unreadable: ${e.error}`);
    }
    return 0;
  }

  if (sub === 'revoke' && more.length === 1) {
    const result = revokeGatewaySession(more[0]);
    if (!result.ok) {
      if (json) console.log(JSON.stringify({ ok: false, reason: result.reason }));
      else if (result.reason === 'invalid-id') return sessionUsageError('Revoking a gateway session needs a gs_ ID followed by 12 hexadecimal digits.', 'Run `phm sessions list` and pass one of the gs_ IDs.');
      else process.stderr.write(`No session ${more[0]}. See: phm sessions list\n`);
      return result.reason === 'invalid-id' ? 2 : 1;
    }
    if (json) console.log(JSON.stringify({ ok: true, alreadyRevoked: result.alreadyRevoked, session: result.session }));
    else console.log(result.alreadyRevoked ? `${result.session.id} was already revoked.` : `Revoked ${result.session.id}. Its next tool call is blocked.`);
    return 0;
  }

  if (Object.hasOwn(AGENT_VERBS, sub)) return runAgentVerb(sub, rest.slice(1), json);

  if (sub === 'revoke') return sessionUsageError('The revoke verb needs exactly one gateway session ID.', 'Run `phm sessions list` and pass one of the gs_ IDs.');
  if (sub === 'list') return sessionUsageError('The list verb accepts only the --json option.', 'Run `phm sessions list` or `phm sessions list --json`.');
  return sessionUsageError(`Unknown sessions command: ${JSON.stringify(sub)}.`, 'Run `phm sessions --help` for the available commands.');
}
