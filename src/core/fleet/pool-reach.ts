/**
 * core/fleet/pool-reach.ts: sanitized, read-only evidence of whether the node
 * pool's primary and backup SSH aliases resolve to tailnet peers that are
 * online right now. Backs `ashlr fleet pool-reach [--json]`.
 *
 * The pool config names SSH aliases (the team device allowlist); the tailnet
 * reader names live peers. This module joins the two so an agent can see
 * whether failover targets are reachable before trusting them. Every
 * dependency is injected so tests never run real tailscale or touch the real
 * pool directory. A field that cannot be confirmed is "unknown" plus a
 * `reasons[]` entry; nothing is guessed, nothing throws, nothing is written.
 * Evidence only — it grants no SSH, dispatch or failover authority.
 */
import { readPoolConfig, type PoolConfig } from '../drive/nodes/pool-host.js';
import { sanitizeIdentityText, UNKNOWN } from './runtime-identity.js';
import {
  defaultTailnetPeersDeps,
  readTailnetPeers,
  UNIDENTIFIED_PEER,
  type TailnetPeers,
  type TailnetPeersDeps,
} from './tailnet-peers.js';

export interface PoolReachHost {
  slot: 'primary' | 'backup';
  alias: string;
  /** The peer (or self) name the alias matched; "unknown" when unmatched or ambiguous. */
  matched: string;
  online: boolean | 'unknown';
  lastSeen: string | 'unknown';
  ageSeconds: number | 'unknown';
  /** The alias names this computer: online is certain only when the complete peer list shows no competitor. */
  isSelf: boolean;
}

export interface PoolReach {
  asOf: string;
  self: string;
  role: string;
  hosts: PoolReachHost[];
  reasons: string[];
}

export interface PoolReachDeps {
  /** Reads ~/.ashlr/node-pool/config.json; may return null or throw. */
  readConfig(): PoolConfig | null;
  /** Dependencies for the shared sanitized tailscale status read. */
  peers: TailnetPeersDeps;
}

/** First DNS label of a name: "mac-backup.tail-x.ts.net" -> "mac-backup". */
const firstLabel = (name: string): string => name.split('.')[0] ?? name;

/**
 * Alias-to-name equality: the alias equals the peer name, the peer's first
 * DNS label, or the alias's first label equals the peer name (all
 * case-insensitive). First-label-vs-first-label is deliberately not a match:
 * "a.x" and "a.y" are different hosts.
 */
export function aliasMatches(alias: string, name: string): boolean {
  const a = alias.toLowerCase();
  const n = name.toLowerCase();
  return a === n || a === firstLabel(n) || firstLabel(a) === n;
}

function reachForSlot(
  slot: 'primary' | 'backup',
  rawAlias: string,
  peers: TailnetPeers,
  home: string,
): { host: PoolReachHost; reason: string | null } {
  const alias = sanitizeIdentityText(rawAlias, home);
  const host: PoolReachHost = {
    slot, alias, matched: UNKNOWN, online: UNKNOWN, lastSeen: UNKNOWN, ageSeconds: UNKNOWN, isSelf: false,
  };
  if (alias !== rawAlias) return { host, reason: `${slot}: redacted alias cannot confirm a tailnet host` };

  // Self is separate from the peer map. Hostnames are not unique, even
  // when another node reports exactly the same spelling as this computer.
  const matches = (name: string) => name !== UNKNOWN && aliasMatches(alias, name);
  host.isSelf = matches(peers.self);
  const candidates = peers.peers.filter(peer => matches(peer.name));
  const count = candidates.length + (host.isSelf ? 1 : 0);
  let gap: 'truncated' | 'incomplete' | null = null;
  if (peers.reasons.some(reason => reason.startsWith('peers: truncated to '))) gap = 'truncated';
  else if (peers.reasons.includes('peers: status has no Peer map') || peers.reasons.includes(UNIDENTIFIED_PEER)) gap = 'incomplete';

  let reason: string | null = null;
  if (count > 1) {
    reason = `${slot}: ${alias} matches ${host.isSelf ? 'this computer and ' : ''}${candidates.length} tailnet peers`;
    if (gap) reason += `; peer list ${gap}, more matches may be hidden`;
  } else if (count === 0) {
    reason = gap ? `${slot}: peer list ${gap}; cannot confirm ${alias}` : `${slot}: no tailnet peer named ${alias}`;
  } else if (gap) {
    const match = host.isSelf ? 'names this computer' : 'matches a tailnet peer';
    reason = `${slot}: ${alias} ${match} but the peer list is ${gap}; identity not proven unique`;
  } else if (host.isSelf) {
    host.matched = peers.self;
    if (peers.reasons.some(reason => reason.startsWith('tailscale backend not running:'))) {
      reason = `${slot}: ${alias} names this computer but the tailscale backend is not running; connectivity unknown`;
    } else {
      host.online = true;
    }
  } else {
    const peer = candidates[0]!;
    host.matched = peer.name;
    host.online = peer.online;
    host.lastSeen = peer.lastSeen;
    host.ageSeconds = peer.ageSeconds;
  }
  return { host, reason };
}

/**
 * Join the pool config (or its failure) with the tailnet peer evidence. Pure:
 * no I/O, never throws. `home` is used only to redact the home path from
 * printed aliases and reasons; callers that cannot supply it get IP redaction
 * only, which is still safe because validSshHost forbids '/' in aliases.
 */
export function joinPoolReach(
  config: PoolConfig | null,
  configError: string | null,
  peers: TailnetPeers,
  home = '',
): PoolReach {
  const reasons: string[] = [...peers.reasons];
  const reach: PoolReach = {
    asOf: peers.asOf,
    self: peers.self,
    role: config?.role ?? 'unknown',
    hosts: [],
    reasons,
  };
  if (configError !== null) {
    reasons.push(`pool config: ${sanitizeIdentityText(configError, home)}`);
    return reach;
  }
  if (config === null) {
    reasons.push('node pool not configured');
    return reach;
  }
  for (const [slot, alias] of [['primary', config.primary], ['backup', config.backup]] as const) {
    const { host, reason } = reachForSlot(slot, alias, peers, home);
    reach.hosts.push(host);
    if (reason !== null) reasons.push(reason);
  }
  return reach;
}

/** Join the live config read with the live tailnet read; never throws. */
export function readPoolReach(deps: PoolReachDeps): PoolReach {
  const home = (() => { try { return deps.peers.homeDir(); } catch { return ''; } })();
  let peers: TailnetPeers;
  try {
    peers = readTailnetPeers(deps.peers);
  } catch {
    peers = { asOf: UNKNOWN, self: UNKNOWN, peers: [], reasons: ['tailscale unavailable or status unreadable'] };
  }
  let config: PoolConfig | null = null;
  let configError: string | null = null;
  try {
    config = deps.readConfig();
  } catch {
    configError = 'pool config unreadable';
  }
  return joinPoolReach(config, configError, peers, home);
}

/** Live dependencies: the real pool config read plus the shared tailscale reader. */
export function defaultPoolReachDeps(): PoolReachDeps {
  return { readConfig: readPoolConfig, peers: defaultTailnetPeersDeps() };
}
