/**
 * Manual team-log replication behind `phm team export|import`
 * (docs/architecture/teams.md — Phase 2's signed sync service is design, not
 * shipped). Until it exists, the invite/join flow's missing piece is moving
 * the append-only `events.jsonl` between machines by hand: the owner exports
 * their log, the invitee imports it, and the `member.invited` /
 * `invite.created` event the join checks for is finally in their local log.
 *
 * Export emits only the events this build's protocol recognizes (the same
 * filter readEvents applies) that also pass the append-time no-secrets
 * check — a hand-edited or foreign line carrying a credential-shaped value
 * is withheld and counted, never relayed. Import merges the lines this node
 * has not seen (importEvents is idempotent by event id), refuses a file
 * whose appendable events fail the no-secrets check BEFORE the first write
 * (all-or-nothing, never a half-import), and reports every line's verdict so
 * a wrong or stale file reads as skipped lines, not silent loss.
 */
import { lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { TEAM_EVENT_TYPES, TEAM_PROTOCOL_VERSION, type TeamEvent } from './protocol.js';
import { assertNoSecrets, importEvents, readEvents } from './store.js';

/** Defensive bound on one import file; a team log is small, so anything near
 *  this is the wrong file or an attempt to push bulk data through the merge. */
export const TEAM_LOG_IMPORT_MAX_BYTES = 8 * 1024 * 1024;

/** What exportTeamLog reports: the relayable events plus how many recognized
 *  events were withheld for failing the no-secrets check. */
export interface TeamLogExport {
  events: TeamEvent[];
  withheld: number;
}

/** This node's copy of the team's log, filtered to what a peer running this
 *  build could import: recognized v1 team events that pass the same
 *  credential-shape refusal appendEvent enforces. `withheld` counts the
 *  recognized events that failed it — normally zero, since every appended
 *  event already passed; nonzero means the file was edited outside the
 *  protocol, and those lines stay home rather than riding the export. */
export function exportTeamLog(team: string): TeamLogExport {
  const events: TeamEvent[] = [];
  let withheld = 0;
  for (const ev of readEvents(team)) {
    try {
      assertNoSecrets(ev);
      events.push(ev);
    } catch {
      withheld++;
    }
  }
  return { events, withheld };
}

/** The events.jsonl wire form: one TeamEvent per line, trailing newline only
 *  when there is at least one — an empty log exports as empty output, which
 *  is the honest encoding of "nothing recorded". */
export function teamLogText(events: readonly TeamEvent[]): string {
  return events.length === 0 ? '' : `${events.map((ev) => JSON.stringify(ev)).join('\n')}\n`;
}

/** What parseTeamLogText reports: non-blank `lines` read, the `events` among
 *  them this build recognizes as v1 team events (any team — the caller
 *  partitions by `team`), and `invalid`, the lines that are not (bad JSON,
 *  non-object, wrong version, unknown type). */
export interface TeamLogParse {
  lines: number;
  events: TeamEvent[];
  invalid: number;
}

/** Parse imported JSONL into recognized team events. The shape check mirrors
 *  readEvents exactly — `v`, a known `type`, object form — so a line this
 *  build would skip reading its own log is counted `invalid` here rather
 *  than silently dropped by the merge. Team membership is NOT checked: the
 *  import report counts foreign-team events separately. */
export function parseTeamLogText(text: string): TeamLogParse {
  const events: TeamEvent[] = [];
  let lines = 0;
  let invalid = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines++;
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      invalid++;
      continue;
    }
    if (ev === null || typeof ev !== 'object' || Array.isArray(ev)) { invalid++; continue; }
    const row = ev as Record<string, unknown>;
    if (row['v'] !== TEAM_PROTOCOL_VERSION ||
        typeof row['type'] !== 'string' ||
        !(TEAM_EVENT_TYPES as readonly string[]).includes(row['type'])) {
      invalid++;
      continue;
    }
    events.push(ev as TeamEvent);
  }
  return { lines, events, invalid };
}

/** What importTeamLogText reports. `skipped = lines - imported` always holds:
 *  every non-blank line either appended a new event or was skipped — as an
 *  invalid line, a foreign team's event, or an id this log already holds. */
export interface TeamLogImport {
  /** Non-blank lines read from the file. */
  lines: number;
  /** Lines that parsed as v1 team events, any team. */
  events: number;
  /** Lines that are not v1 team events. */
  invalid: number;
  /** Parsed events belonging to other teams — never appended here. */
  foreign: number;
  /** Events actually appended (new ids only). */
  imported: number;
  /** Lines not appended: invalid + foreign + already-present duplicates. */
  skipped: number;
}

/** Merge an exported log into this node's copy of `team`'s log. Only events
 *  naming `team` can append; ids already present are duplicates, not errors.
 *  Every event that could append is secret-checked BEFORE the first write,
 *  so a file carrying a credential-shaped payload is refused whole — the
 *  same refusal appendEvent applies, moved ahead of the merge. Throws the
 *  assertNoSecrets refusal, or the store's lock-busy error; the caller
 *  reports either without partial state beyond what earlier appends wrote
 *  (there are none: the check precedes importEvents). */
export function importTeamLogText(team: string, text: string): TeamLogImport {
  if (Buffer.byteLength(text, 'utf8') > TEAM_LOG_IMPORT_MAX_BYTES) {
    throw new Error(`import file exceeds ${TEAM_LOG_IMPORT_MAX_BYTES} bytes`);
  }
  const parsed = parseTeamLogText(text);
  const ours = parsed.events.filter((ev) => ev.team === team);
  const foreign = parsed.events.length - ours.length;
  const seen = new Set(readEvents(team).map((ev) => ev.id));
  for (const ev of ours) {
    if (seen.has(ev.id)) continue;
    assertNoSecrets(ev);
  }
  const imported = importEvents(team, ours);
  return {
    lines: parsed.lines,
    events: parsed.events.length,
    invalid: parsed.invalid,
    foreign,
    imported,
    skipped: parsed.lines - imported,
  };
}

/** Atomic 0600 write of an export file at an operator-chosen path — the same
 *  temp+rename shape node-capacity's --out uses. An existing non-file at the
 *  path is refused rather than followed. */
export function writeTeamLogFile(path: string, text: string): void {
  const target = resolve(path);
  try {
    const existing = lstatSync(target);
    if (!existing.isFile()) throw new Error(`${path} exists and is not a regular file`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = join(dirname(target), `.team-log-${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* renamed or already gone */ }
    throw error;
  }
}
