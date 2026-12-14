import { applySeatHandoff, applySeatHandoffs, filterBotSeatsRoster, filterBotSeatsRosterByAcceptsNewWork, filterBotSeatsRosterByClaimKey, filterBotSeatsRosterByState, listSeats, planSeatHandoff, readSeatHandoffsPlan, sendSeatMessage, type SeatState } from '../core/bots/seats.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { parseClaimKey } from '../core/agents/bus-v2-schema.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { explainPhantomBot, listPhantomBots, planPhantomBot, readPhantomBot } from '../core/agents/phantom-bot.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBotSeats, framePhantomBot, framePhantomBotExplain, framePhantomBots, frameSeatHandoffPlan, frameSeatHandoffsApply, frameSeatHandoffsPlan } from '../core/agents/bus-cli-adapters.js';

const VALUE_FLAGS = ['--seat', '--id', '--outcome', '--profile', '--needs', '--min-tier', '--max-tier', '--max-cost-class', '--from', '--to', '--text', '--frame'];
// `handoffs` alone takes the fleet-plan filters; `--seat` is already a shared
// value flag, the rest join it only for this verb so no other verb accepts them.
const HANDOFFS_VALUE_FLAGS = [...VALUE_FLAGS, '--state', '--contains', '--job', '--key', '--repo', '--since', '--before'];
// `seats` and `handoffs` each take the v2 claim-key filter under their own
// verdict — roster claims for seats, held-work refs for handoffs; it joins
// the shared value flags only for these verbs so no other verb accepts it.
// `seats` alone takes --state and the acceptsNewWork pair — the roster
// posture fields every row already reports.
const SEATS_VALUE_FLAGS = [...VALUE_FLAGS, '--key', '--state'];
const BASE_FLAGS = ['--json', '--dry-run', '--apply'];
const SEATS_FLAGS = [...BASE_FLAGS, '--accepts-new-work', '--not-accepting-new-work'];
const HANDOFFS_FLAGS = [...BASE_FLAGS, '--pending', '--eligible', '--ineligible'];
// `message` alone takes the shared v2 note fields; the wider set keeps -h
// detection honest for them without letting the other verbs accept them.
const MESSAGE_VALUE_FLAGS = [...VALUE_FLAGS, '--kind', '--thread', '--ref', '--reply-to'];
const VALUE_FLAG_SET = new Set(MESSAGE_VALUE_FLAGS);

// A -h token is help only when it is not the value of a preceding option
// (e.g. `bots message --text -h` sends the text "-h"). --help can never be
// an option value, so it counts anywhere.
function wantsHelp(args: string[]): boolean {
  return args.includes('--help')
    || args.some((a, i) => a === '-h' && !(i > 0 && VALUE_FLAG_SET.has(args[i - 1]!)));
}

function options(args: string[], flags: string[], values: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  while (args.length) {
    const key = args.shift()!;
    if (flags.includes(key)) result[key] = 'true';
    else if (values.includes(key) && args[0] && !args[0].startsWith('--')) result[key] = args.shift()!;
    else throw new Error(`Invalid option: ${key}`);
  }
  return result;
}

/** The statuses a seat message reports when the send was actually accepted:
 * a seat-to-seat DM posts or dedupes on the bus; an owner notice is recorded
 * or deduped on the thread. Every other status — refused, halted,
 * unavailable, unknown sender or recipient — is a failed send, so the verb
 * exits nonzero like `agents bus dm` does; a refusal is never a silent 0. */
function seatMessageDelivered(result: unknown): boolean {
  const status = result !== null && typeof result === 'object' ? (result as { status?: unknown }).status : undefined;
  return status === 'posted' || status === 'duplicate' || status === 'accepted' || status === 'sent';
}
export async function runBotsCli(argv: string[], out = console.log, home?: string): Promise<number> {
  try {
    const [verb, ...args] = argv;
    if (!verb || ['help', '--help', '-h'].includes(verb) || wantsHelp(args)) {
      out('phm bots list|seats|handoffs [--seat <id>] [--state <active|draining|idle>] [--eligible|--ineligible] [--pending] [--job <id>] [--contains <text>] [--key <claimKey>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--accepts-new-work|--not-accepting-new-work] [--apply]|handoff --seat <id> [--apply]|show <id>|explain <id>|create --dry-run --id <id> --outcome <text> --profile <id>|message --from <seat> --to <seat|owner> --text <text> [--kind note|context] [--thread <t>] [--ref <r>]... [--reply-to <id>] [--json] [--frame <cli>]'); return 0;
    }
    const name = ['show', 'explain'].includes(verb) ? args.shift()! : '';
    // --ref is the one repeatable message flag: collect every occurrence
    // before options() sees the rest so repeats append instead of the last
    // one silently overwriting like the single-value flags do.
    const refs: string[] = [];
    if (verb === 'message') {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--ref' && i + 1 < args.length && !args[i + 1]!.startsWith('--')) {
          refs.push(args[i + 1]!);
          args.splice(i, 2);
          i--;
        }
      }
    }
    const opts = options(args,
      verb === 'seats' ? SEATS_FLAGS : verb === 'handoffs' ? HANDOFFS_FLAGS : BASE_FLAGS,
      verb === 'seats' ? SEATS_VALUE_FLAGS : verb === 'message' ? MESSAGE_VALUE_FLAGS : verb === 'handoffs' ? HANDOFFS_VALUE_FLAGS : VALUE_FLAGS);
    const frameValue = opts['--frame'];
    if (frameValue !== undefined && !(BUS_CLIS as readonly string[]).includes(frameValue)) {
      throw new Error(`Invalid --frame cli: ${frameValue} (expected one of ${BUS_CLIS.join(', ')}).`);
    }
    if (frameValue !== undefined && !['seats', 'handoffs', 'handoff', 'list', 'show', 'explain'].includes(verb)) {
      throw new Error('--frame applies only to the bots reads: seats, handoffs, handoff, list, show, explain.');
    }
    const cli = frameValue as BusCli | undefined;
    let result: unknown;
    let framed: string | undefined;
    let exitCode = 0;
    if (verb === 'seats') {
      if (opts['--key'] !== undefined && parseClaimKey(opts['--key']) === undefined) {
        throw new Error('Invalid --key (expected a v2 claim key: repo:, path:, queue: or pr:).');
      }
      if (opts['--state'] !== undefined && !['active', 'draining', 'idle'].includes(opts['--state'])) {
        throw new Error('Invalid --state (expected active, draining or idle).');
      }
      if (opts['--accepts-new-work'] !== undefined && opts['--not-accepting-new-work'] !== undefined) {
        throw new Error('--accepts-new-work and --not-accepting-new-work are contradictory.');
      }
      let view = await listSeats({ home });
      if (opts['--seat'] !== undefined) view = filterBotSeatsRoster(view, opts['--seat']);
      if (opts['--key'] !== undefined) view = filterBotSeatsRosterByClaimKey(view, opts['--key']);
      if (opts['--state'] !== undefined) view = filterBotSeatsRosterByState(view, opts['--state'] as SeatState['state']);
      if (opts['--accepts-new-work'] !== undefined) view = filterBotSeatsRosterByAcceptsNewWork(view, true);
      if (opts['--not-accepting-new-work'] !== undefined) view = filterBotSeatsRosterByAcceptsNewWork(view, false);
      result = view;
      framed = cli === undefined ? undefined : frameBotSeats(cli, view);
    } else if (verb === 'handoffs') {
      const filtered = opts['--seat'] !== undefined || opts['--state'] !== undefined ||
        opts['--pending'] !== undefined || opts['--eligible'] !== undefined || opts['--ineligible'] !== undefined ||
        opts['--job'] !== undefined || opts['--contains'] !== undefined || opts['--key'] !== undefined ||
        opts['--repo'] !== undefined || opts['--since'] !== undefined || opts['--before'] !== undefined;
      if (opts['--apply']) {
        // A filtered apply would silently skip seats the filter hid — refuse
        // instead of draining a subset the caller may not have meant.
        if (filtered) throw new Error('Seat handoff filters apply only to the dry-run read, not --apply.');
        const applied = await applySeatHandoffs({ home });
        result = applied;
        framed = cli === undefined ? undefined : frameSeatHandoffsApply(cli, applied);
      } else {
        if (opts['--eligible'] !== undefined && opts['--ineligible'] !== undefined) {
          throw new Error('--eligible and --ineligible are contradictory.');
        }
        if (opts['--contains'] !== undefined && opts['--contains'].length > 512) {
          throw new Error('Invalid --contains (expected 1 to 512 characters).');
        }
        if (opts['--state'] !== undefined && !['active', 'draining', 'idle'].includes(opts['--state'])) {
          throw new Error('Invalid --state (expected active, draining or idle).');
        }
        if (opts['--key'] !== undefined && parseClaimKey(opts['--key']) === undefined) {
          throw new Error('Invalid --key (expected a v2 claim key: repo:, path:, queue: or pr:).');
        }
        const repo = opts['--repo'] === undefined ? undefined : busWorkFeedRepoKey(opts['--repo']);
        if (opts['--repo'] !== undefined && repo === undefined) {
          throw new Error('Invalid --repo (expected an owner/name repo slug).');
        }
        // --since/--before take the shared bus time grammar (15m, 2h, 1d,
        // epoch ms or an ISO time) resolved to the epoch-ms window the
        // notice-debt ledger's journaled createdAt narrows under.
        const windowMs = (flag: '--since' | '--before'): number | undefined => {
          const raw = opts[flag];
          if (raw === undefined) return undefined;
          const resolved = parseSince(raw);
          if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) {
            throw new Error(`Invalid ${flag} (expected 15m, 2h, 1d, epoch ms or an ISO time).`);
          }
          return resolved;
        };
        const since = windowMs('--since');
        const before = windowMs('--before');
        const plan = await readSeatHandoffsPlan({
          ...(opts['--seat'] === undefined ? {} : { seat: opts['--seat'] }),
          ...(opts['--state'] === undefined ? {} : { state: opts['--state'] as SeatState['state'] }),
          ...(opts['--eligible'] === undefined ? {} : { eligible: true }),
          ...(opts['--ineligible'] === undefined ? {} : { eligible: false }),
          ...(opts['--pending'] === undefined ? {} : { pending: true }),
          ...(opts['--job'] === undefined ? {} : { job: opts['--job'] }),
          ...(opts['--key'] === undefined ? {} : { key: opts['--key'] }),
          ...(repo === undefined ? {} : { repo }),
          ...(opts['--contains'] === undefined ? {} : { contains: opts['--contains'] }),
          ...(since === undefined ? {} : { since }),
          ...(before === undefined ? {} : { before }),
        }, { home });
        result = plan;
        framed = cli === undefined ? undefined : frameSeatHandoffsPlan(cli, plan);
      }
    } else if (verb === 'handoff') {
      if (!opts['--seat']) throw new Error('Missing --seat.');
      if (opts['--apply']) {
        const applied = await applySeatHandoff(opts['--seat'], { home });
        result = applied;
        framed = cli === undefined ? undefined : frameSeatHandoffPlan(cli, applied);
      } else {
        const plan = await planSeatHandoff(opts['--seat'], { home });
        result = plan;
        framed = cli === undefined ? undefined : frameSeatHandoffPlan(cli, plan);
      }
    } else if (verb === 'create') {
      if (!opts['--dry-run']) throw new Error('Live bot creation disabled; use --dry-run. Triggers are not live.');
      result = await planPhantomBot({ schema: 'phantom-bot.v1', id: opts['--id'], outcome: opts['--outcome'], profile: opts['--profile'], repos: [], triggers: [],
        lanePolicy: { needs: opts['--needs']?.split(',') ?? [], min_tier: opts['--min-tier'] ?? 'fast', max_tier: opts['--max-tier'] ?? 'frontier', max_cost_class: opts['--max-cost-class'] ?? 'included' },
        memory: { pointer: `~/.phantom/bots/${opts['--id']}/memory` }, channels: [], needsYou: [] }, home);
    } else if (verb === 'list') {
      const bots = await listPhantomBots(home);
      result = bots;
      framed = cli === undefined ? undefined : framePhantomBots(cli, bots);
    } else if (verb === 'message') {
      if (!opts['--from'] || !opts['--to'] || !opts['--text']) throw new Error('Missing --from, --to or --text.');
      const kindArg = opts['--kind'];
      if (kindArg !== undefined && kindArg !== 'note' && kindArg !== 'context') {
        throw new Error('--kind must be note or context.');
      }
      result = await sendSeatMessage({ from: opts['--from'], to: opts['--to'], text: opts['--text'],
        ...(kindArg === undefined ? {} : { kind: kindArg as 'note' | 'context' }),
        ...(opts['--thread'] === undefined ? {} : { thread: opts['--thread'] }),
        ...(refs.length === 0 ? {} : { refs }),
        ...(opts['--reply-to'] === undefined ? {} : { replyTo: opts['--reply-to'] }) }, { home });
      exitCode = seatMessageDelivered(result) ? 0 : 1;
    } else if (verb === 'show' || verb === 'explain') {
      const bot = await readPhantomBot(name, home);
      if (verb === 'show') {
        result = bot;
        framed = cli === undefined ? undefined : framePhantomBot(cli, bot);
      } else {
        const explained = await explainPhantomBot(bot);
        result = explained;
        framed = cli === undefined ? undefined : framePhantomBotExplain(cli, explained);
      }
    } else throw new Error('Unknown bots verb.');
    if (framed !== undefined) {
      out(opts['--json'] === 'true'
        ? JSON.stringify(Array.isArray(result) ? { bots: result, framed } : { ...(result as Record<string, unknown>), framed }, null, 2)
        : framed);
    } else out(JSON.stringify(result, null, 2));
    return exitCode;
  } catch (error) { out(JSON.stringify({ ok: false, error: (error as Error).message })); return 1; }
}
