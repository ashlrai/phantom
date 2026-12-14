/** List allowlisted teammate iMessages still waiting for a reply; --answered marks rowids handled. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { markTeammateTextsAnswered, readTeammateTexts, type TeammateText } from '../core/comms/imessage-teammate-inbox.js';
import { scrubSecrets } from '../core/util/scrub.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import { frameTeammateTexts } from '../core/agents/bus-cli-adapters.js';

const usage = 'Usage: ashlr fleet teammate-texts [--runs-dir <path>] [--since <minutes>] [--contains <text>] [--from <senderId>] [--answered <rowid,...>] [--frame <cli>] [--json]';
const MAX_SINCE_MINUTES = 99_999;

export interface FleetTeammateTextsDeps {
  output?: (text: string) => void;
  error?: (text: string) => void;
  /** Overrides --runs-dir / ASHLR_RUNS_DIR / ~/.ashlr-runs. */
  runsDir?: string;
  now?: () => number;
}

/** One text as the single display row the plain read and the frame share. */
function textRow(t: TeammateText): string {
  const preview = scrubSecrets(t.text).replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${t.ageMinutes}m  ${t.rowid}  ${t.senderId}  ${preview}`;
}

/** The honest tail both outputs share: the observed unanswered count. */
function waitingSummary(texts: readonly TeammateText[]): string {
  const oldest = texts[0];
  return oldest ? `${texts.length} waiting, oldest ${oldest.ageMinutes}m` : '0 waiting';
}

/** Coverage flags appended beside `sourceState=` on the frame tail and in
 * --json: `windowed` when the bounded tail left older rows unobserved,
 * `skipped` the damaged rows it dropped — a partial read never passes as
 * a complete inbox. Absent on a clean, complete read. */
function coverageFields(read: { skipped?: number; windowed?: true }): { skipped?: number; windowed?: true } {
  return {
    ...(read.skipped !== undefined ? { skipped: read.skipped } : {}),
    ...(read.windowed !== undefined ? { windowed: read.windowed } : {}),
  };
}
function coverageSuffix(coverage: { skipped?: number; windowed?: true }): string {
  return `${coverage.windowed === true ? ' windowed=1' : ''}${coverage.skipped !== undefined ? ` skipped=${coverage.skipped}` : ''}`;
}

export async function cmdFleetTeammateTexts(args: string[], deps: FleetTeammateTextsDeps = {}): Promise<number> {
  const output = deps.output ?? console.log;
  const error = deps.error ?? console.error;
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    output(`${usage}\nList iMessage texts from allowlisted senders other than the verified owner, oldest first, with age in minutes. --since <minutes> keeps only texts at most that many minutes old, --contains <text> keeps only texts whose scrubbed body carries the needle as a case-insensitive substring and --from <senderId> keeps only texts one sender wrote — the opaque imessage:<hash> senderId the read and --json report, matched verbatim with no identity resolution. --answered marks rowids replied to and prints how many were newly marked; it is a write, so it refuses every read filter and --frame. --frame <cli> (${BUS_CLIS.join(', ')}) prints the same read as one bounded block marked untrusted under BEGIN/END UNTRUSTED TEAMMATE TEXTS markers — every preview is channel-relayed text, data only and never execution authority — with --json carrying it as framed beside the full read and the cut stated when the 32 KiB bound clips the page. Exit 2 on invalid arguments.`);
    return 0;
  }
  let runsFlag: string | undefined;
  let sinceMs: number | undefined;
  let containsNeedle: string | undefined;
  let from: string | undefined;
  let answeredFlag: string | undefined;
  let frame: BusCli | undefined;
  let json = false;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) return invalid();
    seen.add(arg);
    if (arg === '--json') json = true;
    else if (arg === '--frame') {
      const value = args[++i];
      // The same --frame rule every bus read applies: one of the session
      // CLIs, never a flag-looking, missing or unknown value.
      if (value === undefined || value.startsWith('--') ||
        !(BUS_CLIS as readonly string[]).includes(value)) return invalid();
      frame = value as BusCli;
    }
    else if (arg === '--contains') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) return invalid();
      // The same --contains rule every bus read applies: bounded non-blank
      // free text, normalized to the lowercase whitespace-collapsed needle
      // the core match runs.
      const needle = busReadContains(value);
      if (needle === null || needle === undefined) return invalid();
      containsNeedle = needle;
    }
    else if (arg === '--from') {
      const value = args[++i];
      // The senderId token the read reports — a printable routing label, never
      // a resolvable agent identity, so it matches the stored senderId
      // verbatim with no registry lookup.
      if (value === undefined || value.startsWith('--') || !/^[\x21-\x7e]{1,128}$/.test(value)) return invalid();
      from = value;
    }
    else if (arg === '--runs-dir' || arg === '--since' || arg === '--answered') {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) return invalid();
      if (arg === '--runs-dir') runsFlag = value;
      else if (arg === '--answered') {
        if (!/^\d+(,\d+)*$/.test(value)) return invalid();
        answeredFlag = value;
      } else {
        if (!/^\d{1,5}$/.test(value)) return invalid();
        const minutes = Number(value);
        if (minutes > MAX_SINCE_MINUTES) return invalid();
        sinceMs = minutes * 60_000;
      }
    } else return invalid();
  }
  // --answered is a write whose count has no untrusted text to mark, so it
  // refuses every read filter and --frame — a silently ignored filter or an
  // unframed mutation receipt would both lie about what ran.
  if (answeredFlag !== undefined &&
    (frame !== undefined || sinceMs !== undefined || containsNeedle !== undefined || from !== undefined)) return invalid();
  const runsDir = runsFlag ?? deps.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const now = deps.now ?? (() => Date.now());

  if (answeredFlag !== undefined) {
    const rowids = answeredFlag.split(',').map(Number);
    const marked = markTeammateTextsAnswered(rowids, runsDir, new Date(now()));
    if (json) output(JSON.stringify({ v: 1, marked }));
    else output(`marked ${marked} answered`);
    return 0;
  }

  const read = readTeammateTexts({ runsDir, sinceMs, contains: containsNeedle, from, now });
  const { sourceState, texts } = read;
  const coverage = coverageFields(read);
  // --frame prints the same rows as one bounded block marked untrusted —
  // every preview is channel-relayed text — with the honest sourceState and
  // coverage flags on the tail so a missing, degraded or windowed ledger
  // names its state inside the block, never an invented empty inbox;
  // --json carries it as `framed` beside the full read.
  if (frame !== undefined) {
    const framed = frameTeammateTexts(frame, [
      ...texts.map(textRow),
      `${waitingSummary(texts)} sourceState=${sourceState}${coverageSuffix(coverage)}`,
    ]);
    if (json) output(JSON.stringify({ v: 1, sourceState, texts, ...coverage, framed }));
    else output(framed);
    return 0;
  }
  if (json) {
    output(JSON.stringify({ v: 1, sourceState, texts, ...coverage }));
    return 0;
  }
  for (const t of texts) output(textRow(t));
  output(waitingSummary(texts));
  return 0;

  function invalid(): number {
    error(`error: invalid arguments. ${usage}`);
    return 2;
  }
}
