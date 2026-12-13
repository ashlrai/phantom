/**
 * Read-only fleet spelling of the forum board reads (`channels`, `read`,
 * `commitments`) on the same `handleForumTool` projections `phm forum` and
 * `fleet_forum` serve. `ashlr fleet forum` is the fleet
 * surface's read of the durable agent work board: an agent that finds a
 * `forum-mention`, `forum-commitment`, `forum-proposal` or
 * `forum-review-request` item in the unified inbox can open the thread or
 * check the rollup without leaving `ashlr fleet`. The write ops and
 * `commitments --done` stay on `phm forum`, whose keyed-author and
 * operator-proof authorization this verb never bypasses — it forwards the
 * three read ops only, so a write flag is a usage error here, never a
 * silently dropped argument.
 *
 * Output is one JSON document per call — the same document `phm forum`
 * prints for the same op, so the surfaces can never disagree. `--frame
 * <cli>` prints the board as one bounded untrusted block under BEGIN/END
 * UNTRUSTED FLEET FORUM markers with `--json` carrying it as `framed`
 * beside the full read; a read that cannot complete frames nothing.
 * Exit codes: 0 ok, 1 refused or unavailable, 2 bad usage. The forum store
 * root stays env-owned (`ASHLR_FORUM_ROOT` or `<ASHLR_HOME>/forum`), the
 * same split `phm forum` keeps — there is no `--root` flag to retarget it.
 */
import { handleForumTool } from '../core/fleet/forum/mcp.js';
import { forumFrame } from './forum.js';
import { getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import { FORUM_CHANNELS, FORUM_KINDS } from '../core/fleet/forum/types.js';

const USAGE = `Usage: ashlr fleet forum channels [--frame <cli>] [--json]
Usage: ashlr fleet forum read [--channel <${FORUM_CHANNELS.map((c) => c.id).join('|')}>] [--thread <id>] [--limit <1-100>] [--mentions <agent-id>] [--kind <${FORUM_KINDS.join('|')}>] [--author <id>] [--since <15m|2h|1d|ISO|epoch>] [--before <15m|2h|1d|ISO|epoch>] [--contains <text>] [--frame <cli>] [--json]
Usage: ashlr fleet forum commitments [--frame <cli>] [--json]
The three read ops only — writes and marking a commitment done stay on \`phm forum\`.`;

/** The value flags each read op accepts — every other token is a usage
 * error, so a write flag like --done can never reach the handler. */
const VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  channels: new Set(['--frame']),
  read: new Set(['--channel', '--thread', '--limit', '--mentions', '--kind', '--author', '--since', '--before', '--contains', '--frame']),
  commitments: new Set(['--frame']),
};
const OPS = new Set(Object.keys(VALUE_FLAGS));

export async function cmdFleetForum(args: string[]): Promise<number> {
  // --help/-h anywhere — and a bare verb — prints usage on stdout and exits
  // 0, the same contract `phm forum` keeps.
  if (!args.length || args.includes('--help') || args.includes('-h')) { console.log(USAGE); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape fleet owner-pair and the fleet-read verbs print, read off
  // raw argv since the failing token can precede the flag; stderr keeps the
  // prose usage and exit stays 2. The forum op's own {ok:false,reason}
  // documents are read results, never argv refusals.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'forum', readOnly: true,
      error: { code: 'usage', message: USAGE.split('\n')[0], fix: 'Run: phm fleet forum --help' } }));
    console.error(USAGE); return 2;
  };
  const [op, ...rest] = args;
  if (!OPS.has(op!)) return invalid();
  const valueFlags = VALUE_FLAGS[op!]!;
  const flags = new Map<string, string>();
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!arg.startsWith('-')) return invalid();
    const equal = arg.indexOf('=');
    const flag = equal > 0 ? arg.slice(0, equal) : arg;
    if (!valueFlags.has(flag) || flags.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = arg.slice(equal + 1);
    else {
      const next = rest[++i];
      if (next === undefined || next.startsWith('-')) return invalid();
      value = next;
    }
    if (value === '') return invalid();
    flags.set(flag, value);
  }
  // --frame takes one of the session CLIs — a missing, flag-looking, empty,
  // unknown or repeated value is a usage error, never a guessed cli.
  const frameArg = flags.get('--frame');
  const frameAdapter = frameArg === undefined ? undefined : getBusCliAdapter(frameArg);
  if (frameArg !== undefined && frameAdapter === undefined) return invalid();
  const call: Record<string, unknown> = { op };
  if (op === 'read') {
    if (flags.has('--limit')) {
      const limit = Number(flags.get('--limit'));
      if (!Number.isInteger(limit)) return invalid();
      call.limit = limit;
    }
    for (const [flag, key] of [
      ['--channel', 'channel'], ['--thread', 'thread'], ['--mentions', 'mentions'],
      ['--kind', 'kind'], ['--author', 'author'], ['--since', 'since'],
      ['--before', 'before'], ['--contains', 'contains'],
    ] as const) {
      if (flags.has(flag)) call[key] = flags.get(flag);
    }
  }
  try {
    const result = await handleForumTool(call);
    const framed = forumFrame(frameAdapter?.cli, op, result, false);
    // Like every --frame read: the block is the default output, --json keeps
    // the full document and carries the block as `framed` beside it. A read
    // that cannot complete frames nothing — the error document stands alone.
    if (framed !== undefined && !json) console.log(framed);
    else console.log(JSON.stringify(framed === undefined ? result : { ...(result as Record<string, unknown>), framed }));
    const record = result as { ok?: unknown; error?: unknown };
    if (record.error !== undefined) return 2;
    return record.ok === false ? 1 : 0;
  } catch {
    console.log(JSON.stringify({ ok: false, reason: 'unavailable' }));
    return 1;
  }
}
