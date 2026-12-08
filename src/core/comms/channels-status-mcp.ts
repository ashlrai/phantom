/**
 * Comms channels-status MCP adapter: the inbound channel rollup —
 * `buildChannelsStatus`, the same `ChannelsStatus` projection
 * `phm channels status --json` serves. Served twice off this one
 * implementation: `fleet_channels_status` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-channels-status.ts`
 * shim) and `ashlr_comms_channels_status` on the native `phm mcp`
 * gateway (`handleCommsChannelsStatusTool`), so the two surfaces can
 * never disagree on the argument rule, a row's state or the honest
 * unknown coverage.
 *
 * `ashlr_comms_channels`/`fleet_channels_overview` answer the richer
 * eight-channel owner-reachability matrix — this rollup is one of the
 * reads that matrix folds in, reported per receiver channel with
 * masked addresses and 24 h counts — while `ashlr_comms_channel_health`
 * carries the Slack/iMessage bridge proof blocks,
 * `ashlr_comms_health` the Telegram poller leg, `ashlr_comms_status`
 * the owner-thread adapters' rollup and `ashlr_comms_diagnose` the
 * fixed-code comms rollup; none answers "for each inbound channel
 * kind, is it configured, where does its credential live, is the
 * sender paired, how many inbox entries has it carried, what is
 * queued outbound and is it ready right now" in one call, so an
 * MCP-connected agent on the native gateway had to shell out to
 * `phm channels status` for the one comms question no native read
 * covered.
 *
 * One reshape keeps the two wire scrubbers honest: each row's
 * `credential` enum is served as `credentialLocation`. The native
 * gateway scrubs the whole serialized result and its quoted-key rule
 * redacts any `"credential": "<8+ chars>"` pair — `environment` and
 * `none-needed` would surface as `[REDACTED]` — while the fleet
 * server's per-value private-text scrub keeps them; the renamed key
 * is the only form both surfaces serve identically, the same reshape
 * `ashlr_comms_diagnose`'s nested credential object and
 * `fleet_comms_health`'s `pollError` rename already apply. Free-text
 * fields (`next`, `lastSeenAt`) are home/IP-sanitized and any
 * remaining absolute-path token — a relocated `ASHLR_RUNS_DIR` can
 * put the email-drop config path outside `~`, and the fleet scrub's
 * generic `/Users/<anyone>` collapse has no native counterpart —
 * serves its basename only, the `fleet_slack_status` `config.path`
 * convention applied to prose.
 *
 * One row per inbound channel kind (email, telegram, imessage, mobile,
 * desktop, page, cli — the INBOUND_CHANNELS order; Slack stays a relay
 * channel outside this rollup) reports `configured`, `credentialLocation`
 * (environment/config/file/none-needed/missing — where the credential
 * lives, never the value), `paired` (true/false, 'unknown' when the
 * pairing store cannot be read, null when the channel has no pairing
 * step), `received` (inbox entries attributed to the kind over the
 * bounded tail — a proven floor while `inboxTailTruncated` is set,
 * never a complete total), `lastSeenAt`, `pendingOutbound`, `ready`,
 * plus `paused` and the plain `next` step when the channel's own saved
 * config pauses it or it is not ready; `inbox` reports the shared
 * inbox read's health (healthy/missing/degraded) and
 * `inboxTailTruncated` marks the bounded-tail coverage honestly. A
 * source that cannot be read reports 'unknown' — never a fabricated
 * zero — and a throwing read reports `unavailable`, never an invented
 * all-ready rollup. `next` and `lastSeenAt` are home/IP-sanitized
 * with absolute paths reduced to basenames, so a path or address
 * can never leave through either MCP surface.
 *
 * No arguments: config, runs dir, home dir, environment presence
 * checks and the shared inbox read all resolve under the process home
 * — the same roots `phm channels status` reads — so every key, caller
 * root, path, cwd or environment override is refused before the read
 * runs. Read-only: the projection joins existing reads, writes nothing,
 * sends nothing and alters no channel configuration; credential values
 * and sender handles never leave the process (credentialLocation is a
 * location label only); routing labels are untrusted data; the tool
 * grants no send, pairing, setup, dispatch or delivery authority.
 */
import { homedir } from 'node:os';
import {
  buildChannelsStatus,
  type ChannelCredential, type ChannelStatusRow, type ChannelsStatus,
} from '../fleet/channels.js';
import { sanitizeIdentityText } from '../fleet/runtime-identity.js';

/** The status takes no caller input — every store root stays server-owned. */
export function parseCommsChannelsStatusArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export interface CommsChannelsStatusDeps {
  /**
   * The channels-status read; defaults to the shared
   * `buildChannelsStatus` projection `phm channels status` runs.
   * Tests inject a bound read or a spy — its result still passes the
   * free-text sanitization, so an injected row can never smuggle an
   * absolute path or address onto either surface.
   */
  status?: () => ChannelsStatus | Promise<ChannelsStatus>;
}

interface CommsChannelsStatusMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/**
 * The wire row: the projection's `credential` enum under the renamed
 * `credentialLocation` key — see the module header for why the bare
 * `credential` key cannot survive both surfaces' wire scrubbers.
 */
export type CommsChannelsStatusRow = Omit<ChannelStatusRow, 'credential'> & {
  credentialLocation: ChannelCredential;
};

/** The wire projection: `ChannelsStatus` with wire rows. */
export type CommsChannelsStatusWire = Omit<ChannelsStatus, 'channels'> & {
  channels: CommsChannelsStatusRow[];
};

/** The shared status union with the MCP envelope metadata on every member. */
export type CommsChannelsStatusResult = CommsChannelsStatusMeta & (
  | CommsChannelsStatusWire
  | { status: 'unavailable'; reason: 'channels-status-unreadable' }
);

/**
 * Absolute-path tokens in free text. The leading-position lookbehind
 * keeps `~/…` (home-collapsed), `docs/…` relatives, `./…`, `…/…`
 * mid-token slashes and `https://` URLs intact; POSIX and Windows
 * drive forms both match.
 */
const ABSOLUTE_PATH = /(?<![\w~:/.])(?:\/[^\s'"`<>()[\]{},;]+|[A-Za-z]:\\[^\s'"`<>()[\]{},;]+)/g;

/** An absolute path token serves its basename only — never the directories. */
function basenameOf(token: string): string {
  return token.split(/[\\/]/).filter(part => part !== '').pop() ?? '[path]';
}

function redactAbsolutePaths(value: string): string {
  return value.replace(ABSOLUTE_PATH, basenameOf);
}

/**
 * The rollup in its wire form: `credential` renamed
 * `credentialLocation`, home/IP-sanitized free text and absolute-path
 * tokens reduced to basenames — so a `next` step naming the
 * email-drop config path or a hand-edited inbox `lastSeenAt` heading
 * can never leak an absolute path or address through either MCP
 * surface, and no quoted `credential` key ever reaches the native
 * scrubber to be redacted. Enum fields, counts and timestamps pass
 * through untouched — the projection's own shape stays the contract
 * apart from the rename.
 */
function wireChannelsStatus(status: ChannelsStatus): CommsChannelsStatusWire {
  const home = homedir();
  const clean = (value: string): string => redactAbsolutePaths(sanitizeIdentityText(value, home));
  return {
    ...status,
    channels: status.channels.map(({ credential, ...row }) => ({
      ...row,
      credentialLocation: credential,
      ...(typeof row.next === 'string' ? { next: clean(row.next) } : {}),
      ...(typeof row.lastSeenAt === 'string' ? { lastSeenAt: clean(row.lastSeenAt) } : {}),
    })),
  };
}

/**
 * One inbound channel rollup through the shared `buildChannelsStatus`
 * read — the identical projection `phm channels status --json` runs,
 * so configured/credential/paired states, measured-or-unknown counts,
 * paused flags and next steps can never diverge between the CLI and
 * either MCP surface. The projection's own `v`/`at`/`inbox` stay beside
 * the envelope's `generatedAt`; a throwing or malformed read reports
 * `unavailable` — never an invented all-ready rollup.
 */
export async function readCommsChannelsStatus(
  deps: CommsChannelsStatusDeps = {},
): Promise<CommsChannelsStatusResult> {
  const status = deps.status ?? (() => buildChannelsStatus());
  const meta: CommsChannelsStatusMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    const observed = await status();
    if (observed === null || typeof observed !== 'object' || Array.isArray(observed)) {
      throw new Error('channels-status-malformed');
    }
    return { ...meta, ...wireChannelsStatus(observed) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'channels-status-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_comms_channels_status` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * channels status rollup — a throwing read keeps its own `unavailable`
 * status and reason rather than an invented healthy rollup.
 */
export async function handleCommsChannelsStatusTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsChannelsStatusArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsChannelsStatus();
}
