/**
 * `phm team export|import` — the manual team-log hand-off that makes the
 * documented invite/join flow work across machines while the Phase-2 sync
 * service is unshipped (docs/TEAM.md "Invite, join and remove a teammate").
 * Export emits only protocol-recognized events that pass the append-time
 * no-secrets check; import merges by event id, reports every line's verdict,
 * refuses credential-shaped payloads before writing anything, and is held to
 * the same human-terminal gate join holds.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_ENV_MARKERS, ownerConfigPath } from '../src/core/teams/identity.js';
import {
  appendEvent, inviteMember, joinWithInvite, readEvents, teamDir, teamState,
  type TeamActor,
} from '../src/core/teams/index.js';
import { exportTeamLog, teamLogText } from '../src/core/teams/sync.js';
import { cmdTeam } from '../src/cli/team.js';

const T = 'sync-test';
const owner: TeamActor = { kind: 'human', id: 'human:owner' };
const octo: TeamActor = { kind: 'human', id: 'human:octocat' };
let home: string;
const asHuman = (name: string) => writeFileSync(ownerConfigPath(), JSON.stringify({ human: name }));
const logFile = () => join(teamDir(T), 'events.jsonl');
const FAKE_TOKEN = `ghp_${'a'.repeat(36)}`;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { err.push(String(line)); });
  return { out, err, last: () => out.at(-1) };
}

/** Writes a line the protocol never appended — the hand-edit export must catch. */
function appendRaw(path: string, text: string) { writeFileSync(path, text, { flag: 'a' }); }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'team-sync-'));
  vi.stubEnv('ASHLR_HOME', home);
  for (const marker of AGENT_ENV_MARKERS) vi.stubEnv(marker, '');
  mkdirSync(dirname(ownerConfigPath()), { recursive: true });
  asHuman('owner');
  appendEvent(T, owner, 'member.joined', {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

describe('team export', () => {
  it('prints one JSON event per line and exports an empty log as empty output', async () => {
    appendEvent(T, owner, 'message.posted', { channel: 'general', text: 'hi' });
    const { out } = capture();
    expect(await cmdTeam(['export', '--team', T])).toBe(0);
    expect(out).toHaveLength(2);
    for (const line of out) expect(JSON.parse(line)['type']).toBeDefined();
    expect(JSON.parse(out[0]!)['type']).toBe('member.joined');
    expect(JSON.parse(out[1]!)['type']).toBe('message.posted');

    rmSync(teamDir('sync-empty'), { recursive: true, force: true });
    const again = capture();
    expect(await cmdTeam(['export', '--team', 'sync-empty'])).toBe(0);
    expect(again.out).toEqual([]);
  });

  it('--json emits the typed event list with count and withheld', async () => {
    appendEvent(T, owner, 'message.posted', { channel: 'general', text: 'hi' });
    const { last } = capture();
    expect(await cmdTeam(['export', '--team', T, '--json'])).toBe(0);
    const body = JSON.parse(last()!) as Record<string, unknown>;
    expect(body).toMatchObject({ schema: 'phantom.team.v1', version: 1, command: 'export', team: T, count: 2, withheld: 0 });
    expect(body['events']).toHaveLength(2);
  });

  it('--out writes the JSONL file mode 0600 and reports the path', async () => {
    appendEvent(T, owner, 'message.posted', { channel: 'general', text: 'hi' });
    const file = join(home, 'team-log.jsonl');
    const { last } = capture();
    expect(await cmdTeam(['export', '--team', T, '--out', file, '--json'])).toBe(0);
    const body = JSON.parse(last()!) as Record<string, unknown>;
    expect(body).toMatchObject({ command: 'export', team: T, file, count: 2, withheld: 0 });
    expect(body['events']).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toBe(teamLogText(exportTeamLog(T).events));
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('withholds a hand-edited credential-shaped event and counts it', async () => {
    appendRaw(logFile(), JSON.stringify({ v: 1, id: 'zz-forged', ts: new Date().toISOString(), team: T, actor: owner, type: 'message.posted', payload: { channel: 'general', text: `token ${FAKE_TOKEN}` } }) + '\n');
    const { out, err } = capture();
    expect(await cmdTeam(['export', '--team', T])).toBe(0);
    expect(out).toHaveLength(1);
    expect(err.join('\n')).toContain('withheld 1 event');
    const body = exportTeamLog(T);
    expect(body.events).toHaveLength(1);
    expect(body.withheld).toBe(1);
  });
});

describe('team import', () => {
  it('merges an exported log into a wiped node so the invite join works', async () => {
    // Owner side: member.joined + member.invited exist in this node's log.
    const { invite } = inviteMember(T, owner, 'octocat');
    const wire = teamLogText(readEvents(T));

    // Invitee side: a fresh machine with no team log at all — the state
    // joinWithInvite refuses today ("never synced here"). No local join first:
    // a different founding owner would leave the imported inviter non-admin
    // and the invite could never confer membership — correct protocol
    // behavior, and exactly why the real flow imports before joining.
    rmSync(teamDir(T), { recursive: true, force: true });
    asHuman('octocat');
    expect(() => joinWithInvite(invite)).toThrow(/No live invite/);

    const { last } = capture();
    expect(await cmdTeam(['import', '--team', T, '--file', '-', '--json'], { readStdin: async () => wire })).toBe(0);
    const body = JSON.parse(last()!) as Record<string, unknown>;
    expect(body).toMatchObject({ command: 'import', team: T, source: 'stdin', lines: 2, events: 2, imported: 2, skipped: 0 });
    expect(joinWithInvite(invite)).toMatchObject({ team: T, member: octo.id, joined: true });
    expect(teamState(T).members.some(m => m.id === octo.id)).toBe(true);
  });

  it('is idempotent: re-importing the same file appends nothing', async () => {
    inviteMember(T, owner, 'octocat');
    const wire = teamLogText(readEvents(T));
    const file = join(home, 'log.jsonl');
    writeFileSync(file, wire);
    const { last } = capture();
    expect(await cmdTeam(['import', '--team', T, '--file', file, '--json'])).toBe(0);
    const body = JSON.parse(last()!) as Record<string, unknown>;
    expect(body).toMatchObject({ imported: 0 });
    expect(body['skipped']).toBe((body['lines'] as number));
  });

  it('counts invalid lines and foreign-team events without appending them', async () => {
    const foreign = JSON.stringify({ v: 1, id: 'f-1', ts: new Date().toISOString(), team: 'other-team', actor: owner, type: 'message.posted', payload: { channel: 'general', text: 'x' } });
    const text = `${teamLogText(readEvents(T))}not json\n${foreign}\n`;
    const file = join(home, 'mixed.jsonl');
    writeFileSync(file, text);
    const { last } = capture();
    expect(await cmdTeam(['import', '--team', T, '--file', file, '--json'])).toBe(0);
    const body = JSON.parse(last()!) as Record<string, unknown>;
    expect(body).toMatchObject({ imported: 0, foreign: 1, invalid: 1 });
    expect(body['skipped']).toBe(body['lines']);
    expect(readEvents('other-team')).toEqual([]);
  });

  it('refuses a credential-shaped payload before writing anything', async () => {
    const bad = JSON.stringify({ v: 1, id: 'bad-1', ts: new Date().toISOString(), team: T, actor: owner, type: 'message.posted', payload: { channel: 'general', text: FAKE_TOKEN } });
    const good = JSON.stringify({ v: 1, id: 'good-1', ts: new Date().toISOString(), team: T, actor: owner, type: 'message.posted', payload: { channel: 'general', text: 'fine' } });
    const file = join(home, 'poisoned.jsonl');
    writeFileSync(file, `${good}\n${bad}\n`);
    const before = readEvents(T).length;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdTeam(['import', '--team', T, '--file', file, '--json'])).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('credential-shaped');
    // All-or-nothing: the good event ahead of the poisoned one never landed.
    expect(readEvents(T)).toHaveLength(before);
    expect(readEvents(T).some(e => e.id === 'good-1')).toBe(false);
  });

  it('is human-terminal only: an agent process is refused before the file is read', async () => {
    vi.stubEnv('CLAUDECODE', '1');
    const file = join(home, 'log.jsonl');
    writeFileSync(file, teamLogText(readEvents(T)));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdTeam(['import', '--team', T, '--file', file, '--json'])).toBe(1);
    const body = JSON.parse(String(err.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(body['refused']).toBe(true);
    expect(body['error']).toContain('agent process');
  });

  it('requires --file and reports an unreadable path', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdTeam(['import', '--team', T, '--json'])).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('--file');
    expect(await cmdTeam(['import', '--team', T, '--file', join(home, 'missing.jsonl'), '--json'])).toBe(1);
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('cannot read');
  });
});
