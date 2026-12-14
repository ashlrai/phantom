/**
 * Comms notify MCP adapter: the owner update-routing reads —
 * `readNotifyRules` and `planUpdateDelivery`, the same projections
 * `phm notify rules --json` and `phm notify route <update.json> --json`
 * serve. Served twice off this one implementation:
 * `fleet_notify_rules`/`fleet_notify_route` on the isolated phantom-fleet
 * server (through the `src/mcp/fleet-notify.ts` shim) and
 * `ashlr_comms_notify_rules`/`ashlr_comms_notify_route` on the native
 * `phm mcp` gateway (`handleCommsNotifyRulesTool`/
 * `handleCommsNotifyRouteTool`), so the two surfaces can never disagree
 * on the argument rule, the rules view or the delivery plan.
 *
 * `ashlr_comms_channels` reports each owner channel's connectivity row
 * and `ashlr_comms_status`/`ashlr_comms_diagnose` the owner-thread
 * adapters' live states and fixed-code health — but an agent composing
 * an owner update still had to shell out for the routing table ("which
 * channel does a decision, incident, digest, shipped or FYI update go
 * to under the owner's rules") and the per-update plan ("if this update
 * went out now, which channel would it land on, would it send or
 * draft"). These two reads close that gap: the rules view
 * (`phantom.notify.rules.v1` — source file-or-defaults with the stated
 * problem, the six editable rule rows with channel/isDefault/note, the
 * channel labels and the desktop mirror) and the delivery plan
 * (`phantom.notify.plan.v1` — the classified update type and rule,
 * status pass-through, recipient with insideTeam/draftOnly, replyFormat,
 * rulesSource and the ordered delivery steps on the shared owner
 * threadId).
 *
 * `ashlr_comms_notify_rules` takes no arguments — the rules file stays
 * server-owned. `ashlr_comms_notify_route` takes the update object the
 * CLI reads from a JSON file — the same optional id/type/source/text/
 * status/to fields, unknown keys and mistyped fields refused, serialized
 * bound at the CLI's 64 KiB file bound — plus the optional per-channel
 * availability scenario (the same supplied-scenario rule the CLI's
 * --available/--unavailable flags apply; omitted channels stay unknown,
 * never a live probe).
 *
 * Both reads run the same composition the CLI runs at the server-owned
 * owner config dir — fixedOwnerConfigDir resolves the real account home
 * and cannot be retargeted by HOME or ASHLR_* variables — so every key,
 * caller root, path, cwd or environment override is refused before the
 * read runs. Read-only: the rules read opens one JSON file and the route
 * read is a pure plan — sent is always false, nothing is written, queued,
 * sent or recorded; update text and the echoed recipient are
 * caller-supplied untrusted data scrubbed on output, never a secret
 * value or owner handle; a throwing read reports `unavailable`, never an
 * invented ruleset or plan. The tools grant no send, rule-change,
 * pairing, dispatch or delivery authority; no caller root, path or cwd
 * is accepted.
 */
import { fixedOwnerConfigDir, loadOwnerThreadSettings, NOTIFY_CHANNELS,
  type NotifyAvailability, type NotifyChannel } from './owner-channel.js';
import { NOTIFY_UPDATE_FILE_MAX_BYTES, planUpdateDelivery, readNotifyRules } from './notify-rules.js';
import type { NotifyDeliveryPlan, NotifyRulesView, NotifyUpdate } from './notify-rules-schema.js';

/** The CLI's update-file bound: `phm notify route <update.json>` refuses larger files. */
export const COMMS_NOTIFY_UPDATE_MAX_BYTES = NOTIFY_UPDATE_FILE_MAX_BYTES;

const UPDATE_FIELDS = new Set(['id', 'type', 'source', 'text', 'status', 'to']);
const UPDATE_STRING_FIELDS = new Set(['id', 'type', 'source', 'text', 'status']);
const AVAILABILITY_VALUES: ReadonlySet<string> = new Set(['available', 'unavailable', 'unknown']);
const CHANNEL_SET: ReadonlySet<string> = new Set(NOTIFY_CHANNELS);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The rules view takes no caller input — the rules file stays server-owned. */
export function parseCommsNotifyRulesArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsNotifyRouteArgs {
  update: NotifyUpdate;
  availability: Partial<Record<NotifyChannel, NotifyAvailability>>;
}

/**
 * The plan's only caller input: the update object plus the optional
 * availability scenario. Unknown keys, mistyped fields, a `to` without
 * both string channel and id, an availability key outside the three
 * notify channels or a value outside the three availability words, and
 * an update serialized past the CLI's 64 KiB file bound are all refused
 * before any read runs.
 */
export function parseCommsNotifyRouteArgs(args: Record<string, unknown>): CommsNotifyRouteArgs | null {
  if (Object.keys(args).some(key => key !== 'update' && key !== 'availability')) return null;
  const rawUpdate = args['update'];
  if (!isRecord(rawUpdate)) return null;
  if (Buffer.byteLength(JSON.stringify(rawUpdate), 'utf8') > COMMS_NOTIFY_UPDATE_MAX_BYTES) return null;
  const update: NotifyUpdate = {};
  for (const [key, value] of Object.entries(rawUpdate)) {
    if (!UPDATE_FIELDS.has(key)) return null;
    if (key === 'to') {
      if (!isRecord(value)) return null;
      if (Object.keys(value).some(field => field !== 'channel' && field !== 'id')) return null;
      if (typeof value['channel'] !== 'string' || typeof value['id'] !== 'string') return null;
      update.to = { channel: value['channel'], id: value['id'] };
    } else {
      if (!UPDATE_STRING_FIELDS.has(key) || typeof value !== 'string') return null;
      (update as Record<string, string>)[key] = value;
    }
  }
  const availability: Partial<Record<NotifyChannel, NotifyAvailability>> = {};
  const rawAvailability = args['availability'];
  if (rawAvailability !== undefined) {
    if (!isRecord(rawAvailability)) return null;
    for (const [channel, value] of Object.entries(rawAvailability)) {
      if (!CHANNEL_SET.has(channel) || typeof value !== 'string' || !AVAILABILITY_VALUES.has(value)) return null;
      availability[channel as NotifyChannel] = value as NotifyAvailability;
    }
  }
  return { update, availability };
}

export interface CommsNotifyDeps {
  /** Owner config dir resolver; default fixedOwnerConfigDir — the real account home `phm notify` reads. */
  configDir?: () => string;
}

interface CommsNotifyMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared rules union with the MCP envelope metadata on every member. */
export type CommsNotifyRulesResult = CommsNotifyMeta & (
  | NotifyRulesView
  | { status: 'unavailable'; reason: 'notify-rules-unreadable' }
);

/** The shared plan union with the MCP envelope metadata on every member. */
export type CommsNotifyRouteResult = CommsNotifyMeta & (
  | NotifyDeliveryPlan
  | { status: 'unavailable'; reason: 'notify-route-unreadable' }
);

const meta = (): CommsNotifyMeta => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: new Date().toISOString(),
});

/**
 * One rules view through the shared `readNotifyRules` read — the identical
 * projection `phm notify rules --json`, `GET /api/notify/rules`, the
 * desktop Rules card and `fleet_notify_rules` serve, so the
 * file-vs-defaults source, the problem note and every rule row can never
 * diverge between the CLI, the API, the desktop card and either MCP
 * surface. A throwing read reports `unavailable` — never an invented
 * ruleset passed off as fact.
 */
export async function readCommsNotifyRules(deps: CommsNotifyDeps = {}): Promise<CommsNotifyRulesResult> {
  try {
    const configDir = (deps.configDir ?? fixedOwnerConfigDir)();
    return { ...meta(), ...readNotifyRules({ configDir }) };
  } catch {
    return { ...meta(), status: 'unavailable' as const, reason: 'notify-rules-unreadable' as const };
  }
}

/**
 * One delivery plan through the shared `planUpdateDelivery` read — the
 * identical composition `phm notify route <update.json>`,
 * `fleet_notify_route` and `ashlr_comms_notify_route` run
 * (readNotifyRules + loadOwnerThreadSettings at the same server-owned
 * config dir), so classification, rule lookup, the inside-team allowlist
 * and every delivery step can never diverge between the CLI and either
 * MCP surface. The plan is a dry run: sent is always false and nothing is
 * written, queued or sent. A throwing read reports `unavailable` —
 * never an invented plan passed off as fact.
 */
export async function readCommsNotifyRoute(
  input: CommsNotifyRouteArgs,
  deps: CommsNotifyDeps = {},
): Promise<CommsNotifyRouteResult> {
  try {
    const configDir = (deps.configDir ?? fixedOwnerConfigDir)();
    const plan = planUpdateDelivery(input.update, {
      rules: readNotifyRules({ configDir }),
      settings: loadOwnerThreadSettings(configDir),
      availability: input.availability,
    });
    return { ...meta(), ...plan };
  } catch {
    return { ...meta(), status: 'unavailable' as const, reason: 'notify-route-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_notify_rules` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * rules view verbatim — its own file-vs-defaults honesty, never an
 * invented ruleset.
 */
export async function handleCommsNotifyRulesTool(
  args: Record<string, unknown>, deps: CommsNotifyDeps = {},
): Promise<unknown> {
  const parsed = parseCommsNotifyRulesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsNotifyRules(deps);
}

/**
 * Execute one `ashlr_comms_notify_route` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload; a
 * well-formed call returns the delivery plan verbatim — sent always
 * false, the plan a dry run exactly like the CLI's.
 */
export async function handleCommsNotifyRouteTool(
  args: Record<string, unknown>, deps: CommsNotifyDeps = {},
): Promise<unknown> {
  const parsed = parseCommsNotifyRouteArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsNotifyRoute(parsed, deps);
}
