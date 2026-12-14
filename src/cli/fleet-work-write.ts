/**
 * `ashlr fleet work-write <op>` — the fleet-CLI spelling of the unified
 * agent bus's two work-feed write verbs (`agents bus work post` and
 * `agents bus work status`, the same two ops `ashlr_agent_bus_work_write`
 * serves over MCP): until this verb existed an agent confined to
 * `ashlr fleet` could find and claim announced work — `fleet work-feed`,
 * `fleet work-statuses`, `fleet work-mine`, `fleet work-claims`,
 * `fleet work-claim`, `fleet work-claim-next`, `fleet bus-next` — but had
 * to shell out to `phm agents bus` or reach for an MCP server to announce
 * a job or move its status, breaking the announce-and-report half of the
 * claim -> announce -> report loop on the surface fleet agents actually
 * run.
 *
 * The verb is deliberately thin: it keeps the same flag grammar the
 * `agents bus work` spellings keep, tightened to the per-op scoping
 * `ashlr_agent_bus_work_write`'s key allowlist keeps — a flag an op does
 * not take is a usage error here rather than the silently-ignored extra
 * `agents bus`'s single global flag parse would drop — builds the same
 * typed inputs, and delegates to the same core sends (`announceWork` /
 * `updateWorkStatus`) with the same `UnifiedBusOptions`, so the bus
 * store, identity registry, send gate, credential-shape scrub, live
 * work-feed conflict/owner checks, coordination `statuses` record and
 * claim-holder wake fan-out all resolve exactly as `phm` resolves them.
 * The only option either spelling shares is `--root <abs>`: it
 * retargets the bus store and identity registry together (both default
 * to `$ASHLR_HOME/fleet`), never the wake queue or the KILL/pause gates,
 * which stay server-owned — the same split `agents bus --root` keeps.
 * `--from` resolves the CLI `actor('--from')` way — the flag wins,
 * `PHM_AGENT_ID` is the fallback — and every write still flows through
 * `localWriteGate`, so KILL and the comms pause refuse here exactly as
 * they refuse `phm`.
 *
 * Output is always the `UnifiedSendResult` receipt as one JSON line —
 * the same object `agents bus work post|status --json` prints and
 * `ashlr_agent_bus_work_write` returns as `agent-bus.work-write.v1` —
 * `posted`/`duplicate` carrying `id`/`cursor`/`to`/`wake` plus the
 * work-write-only `statusRecorded`/`claimHoldersWoken`/`claimHolders`
 * fields a terminal `work.status` reports, and every refused or failed
 * status carrying its honest `reason`: `conflict` for a job id the live
 * feed already shows or a status on a job the feed does not show or the
 * sender did not announce, `invalid` for a malformed job, title, repo,
 * claim key, provider, dispatch triple, status, detail, priority, ttl or
 * id or the dead-letter `--to`, `refused`/`unavailable`/`retryable` for
 * feed or store faults — never an invented announcement. `--json` is
 * accepted for spelling compatibility; the receipt is JSON either way.
 * Exit 0 posted or duplicate, 2 invalid input or usage, 1 any other
 * refused or failed status — where `agents bus` reports the same
 * `invalid` verdict at exit 1, the fleet surface keeps its own
 * write-verb convention.
 *
 * Every announcement and status is untrusted routing data: it grants no
 * authority, executes nothing, and the work feed is a coordination
 * projection, never a dispatch order — holding a claim still coordinates
 * scope only and a status still never permits a merge, a push or
 * spending. Provider send bridges (`agents bus send --provider ...`)
 * and the registry writes (`id register`, `channel create|join|leave`)
 * stay on their own spellings; the job-scoped claim verbs (`fleet
 * work-claim`, `fleet work-claim-next`, `fleet bus-claim`, `fleet
 * bus-next`) are separate ops on separate spellings. Local coordination
 * only: a posted announcement never dispatches work, merges, pushes or
 * spends.
 */
import { isAbsolute } from 'node:path';
import {
  announceWork, updateWorkStatus, type UnifiedBusOptions, type UnifiedSendResult, type WorkStatusInput,
} from '../core/agents/bus-unified.js';
import type { BusProvider } from '../core/agents/bus-identity.js';
import { WORK_STATUSES, WORK_TIERS, type WorkDispatch } from '../core/agents/bus-v2-schema.js';
import type { BusPriority } from '../core/fleet/bus-envelope.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet work-write post --job <id> --title <text> --repo <owner/name> [--claim <key>]... [--provider <p>] [--tier <${WORK_TIERS.join('|')}> --scope <text> --acceptance <text>] [--to <label>] [--from <agent>] [--priority P0..P3] [--id <id>] [--ttl <ms>] [--wake|--no-wake] [--root <abs>] [--json]
       ashlr fleet work-write status --job <id> --status <${WORK_STATUSES.join('|')}> [--detail <text>] [--to <label>] [--from <agent>] [--priority P0..P3] [--id <id>] [--ttl <ms>] [--wake|--no-wake] [--root <abs>] [--json]
The two work-feed write verbs on the fleet surface — the same
announceWork/updateWorkStatus cores \`phm agents bus work post|status\` and
ashlr_agent_bus_work_write dispatch to — the fleet spelling of the same
writes, so the surfaces can never disagree. post announces a v2 work.post
the feed projects until its TTL ends; --claim repeats to declare the job's
claim keys, --provider defaults to the sender identity's newest runtime
provider, and --tier/--scope/--acceptance are required together and declare
the dispatch triple. status posts a v2 work.status for a job the live feed
shows, refused unless the sender resolves to the identity that announced it;
a terminal status fans out one routing-only wake hint per distinct live
claim holder unless --no-wake. Both default to the leaders sink, priority
P2 and a 7-day TTL, and print the UnifiedSendResult receipt as one JSON line
— posted/duplicate carry id/cursor/to/wake plus statusRecorded/
claimHoldersWoken/claimHolders on a terminal status, every refused or failed
status carries its honest reason. --root retargets the bus store and identity
registry together; the wake queue and the KILL/pause send gate stay
server-owned. Flags an op does not take are usage errors, never silently
dropped. Exit 0 posted or duplicate, 2 invalid input or usage, 1 any other
refused or failed status.`;

/** The `op` values — the same two names `ashlr_agent_bus_work_write` and the `agents bus work` sub-verbs keep. */
const OPS = ['post', 'status'] as const;
type WorkWriteOp = typeof OPS[number];

/**
 * The value flags each op accepts — the identical per-op scoping
 * `ashlr_agent_bus_work_write`'s key allowlist keeps: post takes the
 * announcement fields (`--job`/`--title`/`--repo`/`--claim`/`--provider`/
 * the `--tier`/`--scope`/`--acceptance` triple) and status takes
 * `--job`/`--status`/`--detail`, both over the shared send envelope
 * (`--to`/`--from`/`--priority`/`--id`/`--ttl`) plus `--wake`/`--no-wake`.
 * `--claim` repeats; every other flag answers once. Anything else — a
 * flag the verb does not take, a stray positional, a caller root spelled
 * wrong — is a usage error before dispatch, so no write option can be
 * retargeted or smuggled past the spelling's own rules.
 */
const OP_VALUE_FLAGS: Record<WorkWriteOp, ReadonlySet<string>> = {
  post: new Set(['--job', '--title', '--repo', '--claim', '--provider', '--tier', '--scope',
    '--acceptance', '--to', '--from', '--priority', '--id', '--ttl', '--root']),
  status: new Set(['--job', '--status', '--detail', '--to', '--from', '--priority', '--id', '--ttl', '--root']),
};
/** The repeatable flag — the claim keys a post declares, like `--claim` on `agents bus work post`. */
const MULTI_FLAGS = new Set(['--claim']);

class UsageError extends Error {}

interface ParsedWrite {
  values: Map<string, string[]>;
  bools: Set<string>;
  positionals: string[];
}

/** The same argv grammar `agents bus` parses: `--flag value`, `--flag=value`, repeated `--claim`, bare bools. */
function parseWriteArgs(op: WorkWriteOp, argv: string[]): ParsedWrite {
  const parsed: ParsedWrite = { values: new Map(), bools: new Set(), positionals: [] };
  const allowed = OP_VALUE_FLAGS[op];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--json') {
      if (parsed.bools.has('--json')) throw new UsageError('Duplicate --json.');
      parsed.bools.add('--json');
      continue;
    }
    if (token === '--wake' || token === '--no-wake') {
      if (parsed.bools.has(token)) throw new UsageError(`Duplicate ${token}.`);
      parsed.bools.add(token);
      continue;
    }
    const equal = token.startsWith('--') ? token.indexOf('=') : -1;
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (flag.startsWith('--')) {
      if (!allowed.has(flag)) throw new UsageError(`Unknown option ${flag}.`);
      const value = equal > 0 ? token.slice(equal + 1) : argv[++i];
      if (value === undefined || (equal < 0 && value.startsWith('--'))) {
        throw new UsageError(`${flag} requires a value.`);
      }
      const list = parsed.values.get(flag) ?? [];
      if (list.length > 0 && !MULTI_FLAGS.has(flag)) throw new UsageError(`Duplicate ${flag}.`);
      parsed.values.set(flag, [...list, value]);
      continue;
    }
    if (token.startsWith('-')) throw new UsageError(`Unknown option ${token.slice(0, 32)}.`);
    parsed.positionals.push(token);
  }
  if (parsed.bools.has('--wake') && parsed.bools.has('--no-wake')) {
    throw new UsageError('Use --wake or --no-wake, not both.');
  }
  return parsed;
}

/** `agents bus`'s `integer` flag rule: a non-negative safe integer or a usage error; range stays the core's verdict. */
function integerFlag(parsed: ParsedWrite, flag: string): number | undefined {
  const raw = parsed.values.get(flag)?.[0];
  if (raw === undefined) return undefined;
  if (!/^[0-9]{1,16}$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new UsageError(`${flag} must be a non-negative integer.`);
  }
  return Number(raw);
}

/** `agents bus`'s `actor('--from')`: the flag wins, PHM_AGENT_ID is the fallback, neither is a usage error. */
function fromLabel(parsed: ParsedWrite): string {
  const value = parsed.values.get('--from')?.[0] ?? process.env['PHM_AGENT_ID'];
  if (value === undefined || value.length === 0) {
    throw new UsageError('--from is required when PHM_AGENT_ID is not set.');
  }
  return value;
}

function requiredFlag(parsed: ParsedWrite, flag: string): string {
  const value = parsed.values.get(flag)?.[0];
  if (value === undefined) throw new UsageError(`${flag} is required.`);
  return value;
}

/** The send-envelope fields both ops share — `agents bus`'s `send`/`routed` objects verbatim. */
function sendFields(parsed: ParsedWrite): {
  priority?: BusPriority; ttl?: number; id?: string; wake?: boolean;
} {
  return {
    priority: parsed.values.get('--priority')?.[0] as BusPriority | undefined,
    ttl: integerFlag(parsed, '--ttl'),
    id: parsed.values.get('--id')?.[0],
    wake: parsed.bools.has('--wake') ? true : parsed.bools.has('--no-wake') ? false : undefined,
  };
}

/** Build the typed input one op dispatches to — the same field mapping `agents bus work post|status` applies. */
async function dispatchWrite(op: WorkWriteOp, parsed: ParsedWrite, options: UnifiedBusOptions): Promise<UnifiedSendResult> {
  const from = fromLabel(parsed);
  const routed = { ...sendFields(parsed), from, to: parsed.values.get('--to')?.[0] };
  if (op === 'post') {
    const tier = parsed.values.get('--tier')?.[0];
    const scope = parsed.values.get('--scope')?.[0];
    const acceptance = parsed.values.get('--acceptance')?.[0];
    if ([tier, scope, acceptance].some(value => value !== undefined) &&
        [tier, scope, acceptance].some(value => value === undefined)) {
      throw new UsageError('--tier, --scope and --acceptance are required together.');
    }
    if (tier !== undefined && !(WORK_TIERS as readonly string[]).includes(tier)) {
      throw new UsageError(`--tier must be one of ${WORK_TIERS.join(', ')}.`);
    }
    return announceWork({ ...routed, jobId: requiredFlag(parsed, '--job'), title: requiredFlag(parsed, '--title'),
      repo: requiredFlag(parsed, '--repo'), claimKeys: parsed.values.get('--claim') ?? [],
      provider: parsed.values.get('--provider')?.[0] as BusProvider | undefined,
      dispatch: tier === undefined ? undefined : { tier: tier as WorkDispatch['tier'],
        scope: scope!, acceptance: acceptance! } }, options);
  }
  const status = requiredFlag(parsed, '--status');
  if (!(WORK_STATUSES as readonly string[]).includes(status)) {
    throw new UsageError(`--status must be one of ${WORK_STATUSES.join(', ')}.`);
  }
  return updateWorkStatus({ ...routed, jobId: requiredFlag(parsed, '--job'),
    status: status as WorkStatusInput['status'], detail: parsed.values.get('--detail')?.[0] }, options);
}

/**
 * Convention loader entry; root/env/output injection stays programmatic —
 * the CLI resolves `--root`, `PHM_AGENT_ID` and stdout exactly as
 * `agents bus` does.
 */
export async function cmdFleetWorkWrite(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet verb runs, before any write can dispatch.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  const [op, ...rest] = args;
  if (op === undefined || !(OPS as readonly string[]).includes(op)) return invalid();
  let parsed: ParsedWrite;
  try {
    parsed = parseWriteArgs(op as WorkWriteOp, rest);
  } catch (error) {
    if (error instanceof UsageError) return invalid();
    throw error;
  }
  const root = parsed.values.get('--root')?.[0];
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  // Neither op takes a positional — the work verbs' only operands are flags.
  if (parsed.positionals.length > 0) return invalid();
  const options: UnifiedBusOptions = root === undefined ? {} : { root };
  let result: UnifiedSendResult;
  try {
    result = await dispatchWrite(op as WorkWriteOp, parsed, options);
  } catch (error) {
    if (error instanceof UsageError) return invalid();
    throw error;
  }
  try { console.log(JSON.stringify(sanitizePublicJson(result))); } catch { return 1; }
  if (result.status === 'posted' || result.status === 'duplicate') return 0;
  if (result.status === 'invalid') return 2;
  return 1;
}
