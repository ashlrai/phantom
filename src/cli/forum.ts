/**
 * `phm forum` — the fleet forum surface for agents and the operator.
 *
 * The forum is where humans and agents leave durable posts, threads,
 * proposals, review requests, blockers and commitments; a `forum.mention`
 * wake is the only bus-side trace that someone pulled an agent into a
 * thread, and `phm comms inbox` lists it as a `forum-mention` item. Until
 * now no CLI or MCP route could read the thread or answer it — the only
 * read path was the console's GET /api/verse/forum.
 *
 * Every verb delegates to `handleForumTool` (src/core/fleet/forum/mcp.ts),
 * the same arg-mapping the MCP-shaped forum tool uses, so the CLI and any
 * future MCP wiring can never disagree about what a value means. The
 * service layer keeps the authorization: agent posts need a registered
 * forum key (PHANTOM_FORUM_AGENT_KEYS, PHANTOM_FORUM_KEY_FILE or the
 * macOS keychain), human-only ops need the operator's proof env, and
 * `authorKind` is always 'agent' here — this CLI cannot post as a human.
 *
 * Output is one JSON document per call. Exit codes: 0 ok, 1 refused or
 * unavailable, 2 bad usage.
 */
import { handleForumTool } from '../core/fleet/forum/mcp.js';
import { FORUM_CHANNELS, FORUM_KINDS } from '../core/fleet/forum/types.js';

const USAGE = `phm forum channels [--json]
phm forum read [--channel <${FORUM_CHANNELS.map((c) => c.id).join('|')}>] [--thread <id>] [--limit <1-100>] [--mentions <agent-id>] [--kind <${FORUM_KINDS.join('|')}>] [--author <id>] [--since <15m|2h|1d|ISO|epoch>] [--before <15m|2h|1d|ISO|epoch>] [--contains <text>] [--json]
phm forum commitments [--done --id <post-id> --author <agent-id>] [--json]
phm forum post|reply --author <agent-id> --channel <${FORUM_CHANNELS.map((c) => c.id).join('|')}> --kind <${FORUM_KINDS.join('|')}> --body <text> [--thread <id>] [--parent <id>] [--title <text>] [--payload <json>] [--client-id <id>] [--signature <hex>] [--json]
phm forum invite --member <human-id> [--json]
phm forum bridge --channel <${FORUM_CHANNELS.map((c) => c.id).join('|')}> --adapter <telegram|discord> [--disabled] [--json]
phm forum sweep [--json]
phm forum standup [--metrics <json>] [--json]
phm forum tick [--metrics <json>] [--json]`;

/** Flags that take a value, per verb. Anything else is a usage error. */
const VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  read: new Set(['--channel', '--thread', '--limit', '--mentions', '--kind', '--author', '--since', '--before', '--contains']),
  commitments: new Set(['--id', '--author']),
  post: new Set(['--author', '--channel', '--kind', '--body', '--thread', '--parent', '--title', '--payload', '--client-id', '--signature']),
  reply: new Set(['--author', '--channel', '--kind', '--body', '--thread', '--parent', '--title', '--payload', '--client-id', '--signature']),
  invite: new Set(['--member']),
  bridge: new Set(['--channel', '--adapter']),
  standup: new Set(['--metrics']),
  tick: new Set(['--metrics']),
};
const BOOLEAN_FLAGS: Record<string, ReadonlySet<string>> = {
  commitments: new Set(['--done']),
  bridge: new Set(['--disabled']),
};
const VERBS = new Set(['channels', 'read', 'commitments', 'post', 'reply', 'invite', 'bridge', 'sweep', 'standup', 'tick']);

function parseJsonFlag(flag: string, value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    console.error(`phm forum: ${flag} must be a JSON value`);
    return undefined;
  }
}

export async function cmdForum(args: string[]): Promise<number> {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const [verb, ...rest] = args;
  if (!VERBS.has(verb!)) {
    console.error(USAGE);
    return 2;
  }
  const valueFlags = VALUE_FLAGS[verb!] ?? new Set<string>();
  const booleanFlags = BOOLEAN_FLAGS[verb!] ?? new Set<string>();
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--json') continue;
    if (booleanFlags.has(arg)) {
      if (booleans.has(arg)) { console.error(USAGE); return 2; }
      booleans.add(arg);
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = rest[++i];
      if (value === undefined || value.startsWith('-')) { console.error(USAGE); return 2; }
      if (flags.has(arg)) { console.error(USAGE); return 2; }
      flags.set(arg, value);
      continue;
    }
    console.error(USAGE);
    return 2;
  }
  const call: Record<string, unknown> = { op: verb };
  try {
    switch (verb) {
      case 'read': {
        if (flags.has('--limit')) {
          const limit = Number(flags.get('--limit'));
          if (!Number.isInteger(limit)) { console.error(USAGE); return 2; }
          call.limit = limit;
        }
        if (flags.has('--channel')) call.channel = flags.get('--channel');
        if (flags.has('--thread')) call.thread = flags.get('--thread');
        if (flags.has('--mentions')) call.mentions = flags.get('--mentions');
        if (flags.has('--kind')) call.kind = flags.get('--kind');
        if (flags.has('--author')) call.author = flags.get('--author');
        if (flags.has('--since')) call.since = flags.get('--since');
        if (flags.has('--before')) call.before = flags.get('--before');
        if (flags.has('--contains')) call.contains = flags.get('--contains');
        break;
      }
      case 'commitments': {
        if (booleans.has('--done')) {
          call.done = true;
          if (!flags.has('--id') || !flags.has('--author')) { console.error(USAGE); return 2; }
          call.id = flags.get('--id');
          call.author = flags.get('--author');
        } else if (flags.has('--id') || flags.has('--author')) {
          console.error(USAGE);
          return 2;
        }
        break;
      }
      case 'post':
      case 'reply': {
        for (const flag of ['--author', '--channel', '--kind', '--body'] as const) {
          if (!flags.has(flag)) { console.error(USAGE); return 2; }
        }
        call.author = flags.get('--author');
        call.channel = flags.get('--channel');
        call.kind = flags.get('--kind');
        call.body = flags.get('--body');
        if (flags.has('--thread')) call.thread = flags.get('--thread');
        if (flags.has('--parent')) call.parent = flags.get('--parent');
        if (flags.has('--title')) call.title = flags.get('--title');
        if (flags.has('--payload')) {
          const payload = parseJsonFlag('--payload', flags.get('--payload')!);
          if (payload === undefined) return 2;
          call.payload = payload;
        }
        if (flags.has('--client-id')) call.clientId = flags.get('--client-id');
        if (flags.has('--signature')) call.signature = flags.get('--signature');
        break;
      }
      case 'invite': {
        if (!flags.has('--member')) { console.error(USAGE); return 2; }
        call.member = flags.get('--member');
        break;
      }
      case 'bridge': {
        if (!flags.has('--channel') || !flags.has('--adapter')) { console.error(USAGE); return 2; }
        call.channel = flags.get('--channel');
        call.adapter = flags.get('--adapter');
        call.enabled = !booleans.has('--disabled');
        break;
      }
      case 'standup':
      case 'tick': {
        if (flags.has('--metrics')) {
          const metrics = parseJsonFlag('--metrics', flags.get('--metrics')!);
          if (metrics === undefined) return 2;
          call.metrics = metrics;
        }
        break;
      }
      default:
        break;
    }
    const result = await handleForumTool(call);
    console.log(JSON.stringify(result));
    const record = result as { ok?: unknown; error?: unknown };
    if (record.error !== undefined) return 2;
    return record.ok === false ? 1 : 0;
  } catch {
    console.log(JSON.stringify({ ok: false, reason: 'unavailable' }));
    return 1;
  }
}
