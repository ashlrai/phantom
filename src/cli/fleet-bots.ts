/**
 * Read-only PhantomBot definition reads — the same `readAgentBusBots`/
 * `readAgentBusBot` projections `phm bots list|show|explain` computes and
 * the `fleet_bots`/`fleet_bot`/`ashlr_agent_bus_bots`/`ashlr_agent_bus_bot`
 * MCP tools serve, so the surfaces can never disagree. `ashlr fleet bots`
 * is the fleet surface's answer to "which bots are configured, under which
 * ids, and what is each configured to do": an agent that finds a bot
 * definition it needs — a seat's outcome, repos, triggers, lane policy,
 * memory pointer, channels or needs-you declarations — or wants the
 * deterministic routing explanation `explain` joins (never a model
 * backend: `explainPhantomBot` passes `backends: []`) can read it without
 * leaving `ashlr fleet`. The verbs are the read-only subset of `phm bots`:
 * `list` returns every verified `phantom-bot.v1` record verbatim,
 * `show <id>` one stored record and `explain <id>` the record plus its
 * routing explanation — the seat roster (`fleet bot-seats`), the handoff
 * plan (`fleet seat-handoffs`), `create --dry-run` and `message` stay on
 * their own spellings, and a write-looking token is a usage error here,
 * never a silently dropped argument. The id takes the identical
 * `BOT_ID_PATTERN` grammar and `parseAgentBusBotArgs` rule the MCP tools
 * enforce — validated before any store read. The bot store
 * (`~/.phantom/bots`), runs dir and route-sources root stay server-owned:
 * there is no `--root`, `--home` or clock flag a caller could retarget.
 * Output is the same document the MCP tools return —
 * `{schemaVersion, snapshotKind, authority, generatedAt}` plus the
 * `phantom-bots.v1`/`phantom-bot.v1`/`phantom-bot-explain.v1` payload with
 * `persisted:false` on every ok result — so `--json` prints it verbatim;
 * `--frame <cli>` prints the records as one bounded untrusted block under
 * the shared BOT RECORDS markers (a never-completing read frames nothing)
 * with `--json` carrying it as `framed` beside the full document. A
 * throwing or absent store read reports the readers' own `unavailable`
 * verdict — never an invented empty roster or record. Bot ids, repo
 * names, profile names, channel names, outcome text and needs-you titles
 * are caller- or owner-authored data — routing labels and configuration
 * text, never authenticated identity, presence or authority — and the
 * reads grant no claim, dispatch, merge, creation or execution authority.
 * Exit 0 read, 1 unavailable, 2 usage.
 */
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import {
  framePhantomBot, framePhantomBotExplain, framePhantomBots,
} from '../core/agents/bus-cli-adapters.js';
import {
  parseAgentBusBotArgs, readAgentBusBot, readAgentBusBots,
  type AgentBusBotResult, type AgentBusBotsResult,
} from '../core/agents/phantom-bot-mcp.js';

const usage = `Usage: ashlr fleet bots list [--frame <cli>] [--json]
Usage: ashlr fleet bots show <id> [--frame <cli>] [--json]
Usage: ashlr fleet bots explain <id> [--frame <cli>] [--json]
The read-only bot-definition verbs only — the seat roster, handoff plan,
creation plan and seat messaging stay on their own spellings.`;

/** The read ops — every other first token is a usage error. */
const OPS = new Set(['list', 'show', 'explain']);
/** The one value flag the reads accept — every other option is a usage error. */
const VALUE_FLAGS = new Set(['--frame']);

export async function cmdFleetBots(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape fleet forum and the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps
  // the prose usage and exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'bots', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet bots --help' } }));
    console.error(usage); return 2;
  };
  const [op, ...rest] = args;
  if (op === undefined || !OPS.has(op)) return invalid();
  let json = false;
  let frame: string | undefined;
  let id: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) {
      // One positional bot id, and only on the detail verbs — a second
      // positional or one on `list` is a usage error, never a dropped arg.
      if (id !== undefined || op === 'list') return invalid();
      id = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || frame !== undefined) return invalid();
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
  if ((op === 'show' || op === 'explain') && id === undefined) return invalid();
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  // The detail verbs validate through the same parser the MCP tools run —
  // the CLI positional and the MCP `id`/`explain` arguments can never
  // disagree on the BOT_ID_PATTERN grammar or the explain boolean.
  const parsed = op === 'list' ? null
    : parseAgentBusBotArgs({ id, ...(op === 'explain' ? { explain: true } : {}) });
  if (op !== 'list' && parsed === null) return invalid();

  const result: AgentBusBotsResult | AgentBusBotResult = op === 'list'
    ? await readAgentBusBots()
    : await readAgentBusBot(parsed!);
  // A read that cannot complete answers its own `unavailable` verdict and
  // frames nothing — the same discipline every fleet read keeps.
  const cli = frame as BusCli | undefined;
  const framed = cli === undefined ? undefined
    : op === 'list' && 'bots' in result ? framePhantomBots(cli, result.bots)
    : op === 'show' && 'bot' in result && result.schema === 'phantom-bot.v1' ? framePhantomBot(cli, result.bot)
    : op === 'explain' && 'explanation' in result
      ? framePhantomBotExplain(cli, result.explanation as Parameters<typeof framePhantomBotExplain>[1])
    : undefined;
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(JSON.stringify(result, null, 2));
  return 'status' in result ? 1 : 0;
}
