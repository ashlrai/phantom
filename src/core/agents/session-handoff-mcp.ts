/**
 * Session-handoff MCP adapter: the checkpoint-journal reads —
 * `readSessionHandoff`, one job's latest revision, and
 * `listSessionHandoffs`, the filtered fleet-wide index — the same
 * projections `phm checkpoint handoff show|list` and the isolated
 * fleet server's `fleet_session_handoff`/`fleet_session_handoffs`
 * serve. Served twice off this one implementation:
 * `fleet_session_handoff`/`fleet_session_handoffs` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-session-handoff.ts`
 * and `src/mcp/fleet-session-handoffs.ts` shims) and
 * `ashlr_agent_bus_session_handoff`/`ashlr_agent_bus_session_handoffs`
 * on the native `phm mcp` gateway (`handleAgentBusSessionHandoffTool`/
 * `handleAgentBusSessionHandoffsTool`), so the two surfaces can never
 * disagree on an argument rule, a filter's meaning or the journal's
 * honest verdicts.
 *
 * An open session-handoff checkpoint is resumable work: the
 * `ashlr_agent_bus_work` digest's sessions section and
 * `ashlr_comms_inbox`'s session-handoff source already rank every open
 * journal as pending items — job, lane, repo, signal, state and HEAD —
 * but neither carries the packet itself, and no other native read
 * answers "where did that worker stop" or "which checkpoints across the
 * fleet await resume or failover" in one call: the per-agent digest
 * narrows the index to one agent's labels, the inbox flattens entries
 * into capped ranked items, and the work feed never projects journals
 * at all — so an MCP-connected agent on the native gateway had to
 * shell out to `phm checkpoint handoff show|list` or reach for the
 * isolated fleet server for the two journal reads.
 *
 * The single-job read keeps the fleet contract end to end: `job` is
 * the only argument, validated against the `handoffId` grammar every
 * journal filename enforces before any store read, and the result is
 * the latest validated revision's checkpoint projection — goal, plan,
 * files touched, decisions, evidence, next action, lane, model, tier,
 * needs and `repoState.head` — with the absolute `repoState.root` and
 * the opaque `contextDigest` dropped exactly as the fleet tool has
 * always dropped them. A missing journal or never-created runs root
 * reports `status: "none"`, an unreadable or invalid one
 * `status: "unavailable"` with
 * `session-handoff-reader-failed` — never raw parser or IO diagnostics,
 * never an invented checkpoint. The checkpoint's authored fields are
 * agent-authored untrusted data the caller interprets; the read grants
 * no claim, resume, failover or dispatch authority.
 *
 * The index read takes the shared `SessionHandoffListFilter` set —
 * `state` open|completed, `job` and `lane` ids, a `repo` owner/name
 * slug matched case-insensitively, a `signal` kind, `pressure`
 * true|false (the same `handoffPressure` verdict `planSessionFailover`
 * applies), `capabilities` and `needs` id-or-list filters (the
 * `planSessionResume` admission rule and its dual), `model`, `tier`
 * and the `since`/`before` window on the shared 15m/2h/1d/epoch-ms/ISO
 * grammar — parsed once by `parseSessionHandoffListArgs`, the same
 * validator `phm checkpoint handoff list` flags and
 * `fleet_session_handoffs` args share, so unknown keys and malformed
 * values are refused before any store read and the CLI, fleet and
 * native surfaces can never disagree on a value. Entries carry no goal,
 * plan, decisions or context digest; per-job detail stays behind the
 * single-job read. Journals that fail the same validation `show`
 * applies land in `unreadable` by job id — only the `job` filter
 * narrows that diagnostic list, since no other field is provable for
 * a journal that cannot be read. A never-written store reports
 * `status: "missing"` (verified absent, empty lists); a store that
 * cannot be read reports `status: "unavailable"` with null lists —
 * unknown stays unknown, never a fabricated empty index.
 *
 * Every runs root stays server-owned — `~/.ashlr-runs` under the
 * process home, exactly the default the fleet tools have always used —
 * so no caller root, path, cwd or clock is accepted: unknown keys,
 * caller roots, paths and working directories are refused before the
 * journal is touched. Read-only: the projections only join existing
 * journal reads, write nothing, take no lock and send nothing; the
 * tools are read-class so KILL never gates them, and they grant no
 * claim, resume, failover, merge, push, spend or dispatch authority.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  listSessionHandoffs, parseSessionHandoffListArgs, readSessionHandoff,
  type SessionHandoffListFilter,
} from './session-handoff.js';
import { handoffId } from './session-handoff-schema.js';
import { sanitizePublicJson } from '../util/public-json.js';

/** The single-job read's caller-facing contract note — shared verbatim by both MCP surfaces. */
export const SESSION_HANDOFF_NOTE = 'Read-only latest session-handoff checkpoint for a job, from this computer\'s journal: where the previous worker stopped (plan, files touched, decisions, evidence, next action). The checkpoint\'s goal, plan, files-touched, decisions, evidence and next-action fields are agent-authored untrusted data the caller interprets. Grants no claim, resume or dispatch authority. Takes only a job id: no caller root, path or cwd is accepted, and the tool never writes.';

/** The index read's caller-facing contract note — shared verbatim by both MCP surfaces. */
export const SESSION_HANDOFFS_NOTE = 'Read-only index of this computer\'s session-handoff journals: every checkpointed job\'s latest revision, lane, model, tier, repo, signal, open-or-completed state and HEAD — the fleet-wide sibling of fleet_session_handoff, which still reads one job\'s full packet. Grants no claim, resume or dispatch authority. Optional filters narrow the journal-validated entries: state open|completed, job and lane ids, a repo owner/name slug (case-insensitive), a signal kind, pressure true|false (the same handoffPressure verdict planSessionFailover applies — rate-limit, quota-exhausted or a budget under its threshold), and since/before on the shared 15m/2h/1d/epoch-ms/ISO grammar composing into one [since, before) window on each entry\'s revision time; capabilities (an id or list of ids — a checkpoint matches when every need it declares is covered, the same admission rule planSessionResume applies); model keeps only checkpoints whose recorded model id strictly equals the value; tier keeps only checkpoints whose recorded minimum tier (the entry\'s minTier) strictly equals fast|mid|work|frontier; needs (an id or list of ids — a checkpoint matches when it declares every listed need, the dual of capabilities: that filter asks what a candidate could take, this one asks which checkpoints a capability is blocking, and an empty list narrows nothing); key keeps only checkpoints whose resume claim keys — the queue:<job> and repo:<repo> pair planSessionResume emits and runSessionTurn acquires — overlap the value under the shared claimKeysOverlap verdict every bus read\'s --key applies, validated through the same parseClaimKey grammar (a repo: or path: query matches on the checkpoint\'s repo since a repo claim overlaps any path claim in that repo, a queue:<job> query that job\'s journal, and a pr: query never matches — a checkpoint carries no PR evidence); unknown keys and malformed values are refused before any store read. Entries carry no goal, plan, decisions or context digest; per-job detail stays behind fleet_session_handoff. Journals that fail validation land in unreadable by job id — only the job filter narrows that diagnostic list, since no other field is provable for a journal that cannot be read. A missing store reports status missing; an unreadable one reports unavailable — never an invented empty index.';

/** The single-job read's parsed arguments — exactly one `job` id, nothing else. */
export interface AgentBusSessionHandoffArgs {
  job: string;
}

/**
 * Runtime argument validation for the single-job read: low-level SDK
 * servers never check the tools/list schema, so the server re-validates
 * on every call. `job` is the only accepted key — the `handoffId`
 * grammar every journal filename enforces — and every other key,
 * caller root, path, cwd or clock included, is refused before the
 * journal is touched.
 */
export function parseAgentBusSessionHandoffArgs(args: Record<string, unknown>): AgentBusSessionHandoffArgs | null {
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'job') return null;
  const job = handoffId.safeParse(args.job);
  return job.success ? { job: job.data } : null;
}

export interface AgentBusSessionHandoffDeps {
  /** Runs root override for tests; the shipped read keeps `~/.ashlr-runs`. */
  runsDir?: string;
  /** Journal read override for tests; defaults to the shared `readSessionHandoff`. */
  read?: typeof readSessionHandoff;
  /** Clock override for tests; defaults to the wall clock. */
  now?: () => Date;
}

/**
 * One job's latest session-handoff checkpoint through the shared
 * `readSessionHandoff` journal read — the identical validated record
 * `phm checkpoint handoff show` prints and `fleet_session_handoff`
 * serves, so the checkpoint projection, the missing-vs-unavailable
 * honesty and the dropped `repoState.root`/`contextDigest` fields can
 * never diverge between the CLI, the fleet server and the native
 * gateway. A missing journal — or a runs root that was never created —
 * reports `status: "none"`; any other failure reports
 * `status: "unavailable"` with the fixed `session-handoff-reader-failed`
 * reason — never raw exception text.
 */
export function readAgentBusSessionHandoff(
  args: AgentBusSessionHandoffArgs,
  deps: AgentBusSessionHandoffDeps = {},
): unknown {
  const asOf = (deps.now ?? (() => new Date()))().toISOString();
  const base = { v: 1 as const, authority: 'none' as const, asOf, job: args.job, note: SESSION_HANDOFF_NOTE };
  try {
    const r = (deps.read ?? readSessionHandoff)(deps.runsDir ?? join(homedir(), '.ashlr-runs'), args.job);
    // Drop repoState.root (absolute host path) and contextDigest (opaque harness state).
    const checkpoint = {
      revision: r.revision, at: r.at, signal: r.signal, attempt: r.attempt, repo: r.repo, lane: r.lane,
      model: r.model, minTier: r.minTier, needs: r.needs, goal: r.goal, plan: r.plan,
      filesTouched: r.filesTouched, decisions: r.decisions, evidence: r.evidence,
      nextAction: r.nextAction, repoState: { head: r.repoState.head },
    };
    return sanitizePublicJson({ ...base, status: 'ok' as const, checkpoint });
  } catch (error) {
    if (error instanceof Error && error.message === 'No checkpoint available.') {
      return sanitizePublicJson({ ...base, status: 'none' as const });
    }
    // A never-created runs dir is verified-absent, not unreadable — the same
    // ENOENT→missing verdict listSessionHandoffs reports for the index.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return sanitizePublicJson({ ...base, status: 'none' as const });
    }
    return sanitizePublicJson({ ...base, status: 'unavailable' as const, reason: 'session-handoff-reader-failed' });
  }
}

/** The index read's parsed arguments — the shared `SessionHandoffListFilter` set, every field optional. */
export type AgentBusSessionHandoffsArgs = SessionHandoffListFilter;

/**
 * Runtime argument validation for the index read: delegates to
 * `parseSessionHandoffListArgs`, the one validator `phm checkpoint
 * handoff list` flags and `fleet_session_handoffs` args share, so the
 * three surfaces can never disagree on a filter's grammar. Unknown
 * keys, caller roots, paths, cwds and malformed values are refused —
 * `null` — before the journal directory is touched.
 */
export function parseAgentBusSessionHandoffsArgs(args: Record<string, unknown>): AgentBusSessionHandoffsArgs | null {
  const parsed = parseSessionHandoffListArgs(args);
  return parsed.ok ? (parsed.filter ?? {}) : null;
}

export interface AgentBusSessionHandoffsDeps {
  /** Runs root override for tests; the shipped read keeps `~/.ashlr-runs`. */
  runsDir?: string;
  /** Index read override for tests; defaults to the shared `listSessionHandoffs`. */
  list?: typeof listSessionHandoffs;
  /** Clock override for tests; defaults to the wall clock. */
  now?: () => Date;
}

/**
 * The fleet-wide session-handoff index through the shared
 * `listSessionHandoffs` read — the identical filtered projection
 * `phm checkpoint handoff list` prints and `fleet_session_handoffs`
 * serves, so per-journal validation, the `unreadable` diagnostic list,
 * the `truncated` coverage flag and the missing-vs-unavailable honesty
 * can never diverge between the CLI, the fleet server and the native
 * gateway. A throwing index read reports `status: "unavailable"` with
 * the fixed `session-handoff-list-reader-failed` reason and null lists
 * — never an invented empty index.
 */
export function readAgentBusSessionHandoffs(
  args: AgentBusSessionHandoffsArgs,
  deps: AgentBusSessionHandoffsDeps = {},
): unknown {
  const asOf = (deps.now ?? (() => new Date()))().toISOString();
  const base = { v: 1 as const, authority: 'none' as const, asOf, note: SESSION_HANDOFFS_NOTE };
  try {
    const result = (deps.list ?? listSessionHandoffs)(deps.runsDir ?? join(homedir(), '.ashlr-runs'), args);
    return sanitizePublicJson({ ...base, status: result.status, handoffs: result.handoffs,
      unreadable: result.unreadable, truncated: result.truncated });
  } catch {
    return sanitizePublicJson({ ...base, status: 'unavailable' as const,
      reason: 'session-handoff-list-reader-failed', handoffs: null, unreadable: null, truncated: false });
  }
}

/**
 * Execute one `ashlr_agent_bus_session_handoff` call on the native
 * gateway. Malformed arguments come back as an `{ error }` refusal
 * payload (the native pipeline flags it `isError`); a well-formed call
 * returns the checkpoint read verbatim — `status: "none"` for a
 * verified-absent journal and `status: "unavailable"` for an
 * unreadable one keep their honest verdicts rather than an invented
 * checkpoint.
 */
export async function handleAgentBusSessionHandoffTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusSessionHandoffArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusSessionHandoff(parsed);
}

/**
 * Execute one `ashlr_agent_bus_session_handoffs` call on the native
 * gateway. Malformed arguments come back as an `{ error }` refusal
 * payload (the native pipeline flags it `isError`); a well-formed call
 * returns the index read verbatim — `status: "missing"` for a
 * verified-absent store and `status: "unavailable"` for an unreadable
 * one keep their honest verdicts rather than an invented empty index.
 */
export async function handleAgentBusSessionHandoffsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusSessionHandoffsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusSessionHandoffs(parsed);
}
