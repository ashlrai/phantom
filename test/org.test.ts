import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse } from 'smol-toml';
import { droppedJoinLanes, initOrg, joinDeliveryDestination, joinDeliveryNote, joinDrift, joinOrg, joinRecordPath, leaveOrg, loadOrg, parseQueue, planOrg, readJoins, validateOrg, type JoinRecord } from '../src/core/org/org.js';
import { cmdOrg } from '../src/cli/org.js';
import { buildResourceView } from '../src/core/fabric/resource-view.js';

const example = () => parse(readFileSync('docs/examples/org.toml', 'utf8'));
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'org-')); dirs.push(d); return d; };
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse('2026-11-09T12:00:00.000Z');
const view = (pctUsed: number, hours: number) => buildResourceView({ readings: { 'claude-max': {
  pool: 'claude-max', source: 'claude-max-reader', fetchedAt: new Date(NOW - 60_000).toISOString(), pctUsed,
  resetAt: new Date(NOW + hours * 3_600_000).toISOString() } } }, NOW);
const joined = (member: string, lanes: [string, number][], machine = 'm'): JoinRecord => ({ v: 1, member, machine, lanes: lanes.map(([lane, share]) => ({ lane, share })), joinedAt: '2026-11-09T00:00:00.000Z' });

describe('org.toml validation', () => {
  it('accepts the shipped example', () => {
    const org = validateOrg(example());
    expect(org.members.map((m) => m.id)).toEqual(['mason-wyatt', 'evan-deloria', 'mason-scofield']);
  });
  it('rejects unknown reporting targets, cycles, bad shares and foreign lanes', () => {
    const bad = (mut: (o: any) => void) => { const o = example() as any; mut(o); return () => validateOrg(o); };
    expect(bad((o) => { o.members[1].agents[0].reports_to = 'nobody'; })).toThrow(/unknown/);
    expect(bad((o) => { o.members[0].agents[0].reports_to = 'mason-claude-1'; })).toThrow(/cycle/);
    expect(bad((o) => { o.members[1].contributions[0].share = 101; })).toThrow(/Invalid org/);
    expect(bad((o) => { o.members[1].agents[0].lane = 'codex-personal'; })).toThrow(/not a contribution/);
    expect(bad((o) => { o.leader = 'ghost'; })).toThrow(/not a member/);
  });
  it('refuses secret-shaped metadata without echoing it', () => {
    const o = example() as any; const secret = 'sk-ant-' + 'a'.repeat(30);
    o.members[0].name = secret;
    try { validateOrg(o); throw new Error('no throw'); } catch (e) { expect(String(e)).not.toContain(secret); expect(String(e)).toMatch(/Secret-shaped/); }
  });
  it('loads from a file and reports a missing one plainly', () => {
    expect(() => loadOrg(join(tmp(), 'org.toml'))).toThrow(/No org file/);
    expect(loadOrg('docs/examples/org.toml').leader).toBe('mason-wyatt');
  });
  it('names the line of a malformed org.toml and points at the leader', () => {
    const file = join(tmp(), 'org.toml');
    writeFileSync(file, 'version = 1\nleader = "boss"\n[[members]]\nid = "a"\nbad line here\n');
    // A member cannot repair org.toml — the leader owns it — so the refusal
    // names the broken line for the report back, never echoes file content.
    let message = '';
    try { loadOrg(file); } catch (e) { message = String(e); }
    expect(message).toMatch(/not valid TOML at line 5\./);
    expect(message).toMatch(/org leader/);
    expect(message).not.toContain('bad line here');
  });
});

describe('init', () => {
  it('writes a starter org.toml that loadOrg accepts, and refuses to overwrite', () => {
    const file = join(tmp(), 'org.toml');
    const r = initOrg({ member: 'ada', machine: 'ada-mac', name: 'Ada', lanes: [{ lane: 'claude', share: 100 }, { lane: 'devin', share: 20 }] }, file);
    expect(r.org.leader).toBe('ada');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('# org.toml');
    const loaded = loadOrg(file);
    expect(loaded.leader).toBe('ada');
    expect(loaded.members[0]).toMatchObject({ id: 'ada', name: 'Ada', role: 'founder' });
    expect(loaded.members[0]!.machines.map((m) => m.id)).toEqual(['ada-mac']);
    expect(loaded.members[0]!.contributions).toEqual([{ lane: 'claude', share: 100 }, { lane: 'devin', share: 20 }]);
    expect(() => initOrg({ member: 'grace', machine: 'g-mac', lanes: [] }, file)).toThrow(/already exists/);
    // The refused second init left the first file untouched.
    expect(loadOrg(file).leader).toBe('ada');
  });
  it('leaves a commented schema example in a bare init org.toml, and skips it once lanes or agents exist', () => {
    // A bare init declares no lanes or agents, so the leader's next step is a
    // hand edit — and the members.contributions/members.agents TOML shape is
    // documented only in docs/AGENT-NETWORK.md#team-org. The generated file
    // carries a commented, ready-to-uncomment example so the schema travels
    // with the file; comments never parse, so loadOrg sees the same document.
    const bare = join(tmp(), 'bare.toml');
    initOrg({ member: 'ada', machine: 'ada-mac', lanes: [] }, bare);
    const text = readFileSync(bare, 'utf8');
    expect(text).toContain('# [[members.contributions]]');
    expect(text).toContain('# [[members.agents]]');
    expect(text).toContain('# machine = "ada-mac"');
    expect(text).toContain('# reports_to = "ada"');
    // The example is comments only: the parsed org still has no contributions
    // or agents, exactly as a bare init declared.
    const loaded = loadOrg(bare);
    expect(loaded.members[0]!.contributions).toEqual([]);
    expect(loaded.members[0]!.agents).toEqual([]);
    // An init that declared lanes or agents writes real entries instead — the
    // example would only repeat them, so it stays out of the file.
    const full = join(tmp(), 'full.toml');
    initOrg({ member: 'ada', machine: 'ada-mac', lanes: [{ lane: 'claude', share: 100 }],
      agents: [{ id: 'ada-claude', lane: 'claude' }] }, full);
    expect(readFileSync(full, 'utf8')).not.toContain('# [[members.contributions]]');
  });
  it('validates ids, lanes and names before writing anything', () => {
    const dir = tmp();
    expect(() => initOrg({ member: 'Bad_ID', machine: 'm', lanes: [] }, join(dir, 'a.toml'))).toThrow(/Invalid org/);
    expect(() => initOrg({ member: 'ok', machine: 'm', lanes: [{ lane: 'claude', share: 101 }] }, join(dir, 'b.toml'))).toThrow(/Invalid org/);
    expect(() => initOrg({ member: 'ok', machine: 'm', lanes: [{ lane: 'claude', share: 100 }, { lane: 'claude', share: 50 }] }, join(dir, 'c.toml'))).toThrow(/Duplicate lane/);
    const secret = 'sk-ant-' + 'a'.repeat(30);
    try { initOrg({ member: 'ok', machine: 'm', name: secret, lanes: [] }, join(dir, 'd.toml')); throw new Error('no throw'); }
    catch (e) { expect(String(e)).not.toContain(secret); }
    // Every refused init left nothing behind.
    for (const f of ['a.toml', 'b.toml', 'c.toml', 'd.toml']) expect(existsSync(join(dir, f))).toBe(false);
  });
  it('writes declared agents as implementers on the init machine reporting to the founder', () => {
    const file = join(tmp(), 'org.toml');
    const r = initOrg({ member: 'ada', machine: 'ada-mac', lanes: [{ lane: 'claude', share: 100 }, { lane: 'devin', share: 50 }],
      agents: [{ id: 'ada-claude', lane: 'claude' }, { id: 'ada-devin', lane: 'devin' }] }, file);
    expect(r.org.members[0]!.agents).toEqual([
      { id: 'ada-claude', lane: 'claude', machine: 'ada-mac', roles: ['implementer'], reports_to: 'ada' },
      { id: 'ada-devin', lane: 'devin', machine: 'ada-mac', roles: ['implementer'], reports_to: 'ada' },
    ]);
    // The file round-trips: loadOrg accepts what init wrote.
    expect(loadOrg(file).members[0]!.agents).toHaveLength(2);
    // An agent on a lane the member never declared is refused with the flag
    // that fixes it — --agent points at a --lane contribution, it declares
    // none. A repeated agent id and an agent id colliding with the member id
    // are refused the same way, all before anything is written.
    const dir = tmp();
    expect(() => initOrg({ member: 'ok', machine: 'm', lanes: [{ lane: 'claude', share: 100 }],
      agents: [{ id: 'a1', lane: 'devin' }] }, join(dir, 'a.toml'))).toThrow(/no --lane declared — pass --lane devin/);
    expect(() => initOrg({ member: 'ok', machine: 'm', lanes: [{ lane: 'claude', share: 100 }],
      agents: [{ id: 'a1', lane: 'claude' }, { id: 'a1', lane: 'claude' }] }, join(dir, 'b.toml'))).toThrow(/Duplicate id/);
    expect(() => initOrg({ member: 'ok', machine: 'm', lanes: [{ lane: 'claude', share: 100 }],
      agents: [{ id: 'ok', lane: 'claude' }] }, join(dir, 'c.toml'))).toThrow(/Duplicate id/);
    for (const f of ['a.toml', 'b.toml', 'c.toml']) expect(existsSync(join(dir, f))).toBe(false);
  });
});

describe('join', () => {
  const org = () => validateOrg(example());
  it('opts in only named lanes, lowers but never raises a share, and holds no credentials', () => {
    const dir = tmp();
    const r = joinOrg(org(), { member: 'evan-deloria', machine: 'evan-mac', optIn: [{ lane: 'claude', share: 10 }] }, { dir });
    expect(r.lanes).toEqual([{ lane: 'claude', share: 10 }]);
    expect(readJoins(dir)).toHaveLength(1);
    expect(() => joinOrg(org(), { member: 'evan-deloria', machine: 'evan-mac', optIn: [{ lane: 'claude', share: 31 }] }, { dir })).toThrow(/declared 30/);
    expect(() => joinOrg(org(), { member: 'evan-deloria', machine: 'evan-mac', optIn: [{ lane: 'devin' }] }, { dir })).toThrow(/does not declare/);
    expect(joinOrg(org(), { member: 'evan-deloria', machine: 'evan-mac', optIn: [] }, { dir }).lanes).toEqual([]);
  });
  it('refuses a machine whose declared host is not this host', () => {
    const o = example() as any; o.members[1].machines[0].host = 'evans-macbook.local';
    expect(() => joinOrg(validateOrg(o), { member: 'evan-deloria', machine: 'evan-mac', optIn: [] }, { dir: tmp(), host: 'other' })).toThrow(/not that machine/);
    expect(joinOrg(validateOrg(o), { member: 'evan-deloria', machine: 'evan-mac', optIn: [] }, { dir: tmp(), host: 'Evans-MacBook' }).member).toBe('evan-deloria');
  });
  it('names the way through a host mismatch: the sibling machine this host matches, else the leader fix', () => {
    const o = example() as any;
    o.members[1].machines = [
      { id: 'evan-mac', host: 'evans-macbook.local' },
      { id: 'evan-laptop', host: 'evans-laptop.local' },
    ];
    const org = validateOrg(o);
    // On the laptop but asking for the mac: the refusal names the laptop's id.
    expect(() => joinOrg(org, { member: 'evan-deloria', machine: 'evan-mac', optIn: [] }, { dir: tmp(), host: 'Evans-Laptop' }))
      .toThrow(/Run join on evans-macbook\.local; this is not that machine\. This computer matches declared machine evan-laptop: run phm org join --member evan-deloria --machine evan-laptop\./);
    // On a host no declared machine names (renamed or replaced computer): the leader re-points it.
    expect(() => joinOrg(org, { member: 'evan-deloria', machine: 'evan-mac', optIn: [] }, { dir: tmp(), host: 'stranger' }))
      .toThrow(/not that machine\. If this computer replaced it or was renamed, ask the leader to update the machine's host in org\.toml\./);
    // Two siblings matching this host is ambiguous: no machine is guessed.
    const both = example() as any;
    both.members[1].machines = [
      { id: 'evan-mac', host: 'evans-macbook.local' },
      { id: 'evan-laptop', host: 'EVANS-MACBOOK' },
      { id: 'evan-tower', host: 'tower.local' },
    ];
    expect(() => joinOrg(validateOrg(both), { member: 'evan-deloria', machine: 'evan-tower', optIn: [] }, { dir: tmp(), host: 'evans-macbook' }))
      .toThrow(/not that machine\. If this computer replaced it or was renamed/);
    // A sibling without a declared host never counts as a match.
    const open = example() as any;
    open.members[1].machines = [
      { id: 'evan-mac', host: 'evans-macbook.local' },
      { id: 'evan-laptop' },
    ];
    expect(() => joinOrg(validateOrg(open), { member: 'evan-deloria', machine: 'evan-mac', optIn: [] }, { dir: tmp(), host: 'evans-laptop' }))
      .toThrow(/not that machine\. If this computer replaced it or was renamed/);
  });
  it('names the declared ids and the leader fix on identity refusals', () => {
    const dir = tmp();
    const o = org();
    // A member id missing from org.toml lists who is declared and who adds one.
    expect(() => joinOrg(o, { member: 'ghost', machine: 'm', optIn: [] }, { dir }))
      .toThrow(/Unknown member ghost\. This org\.toml declares: mason-wyatt, evan-deloria, mason-scofield\. If yours is missing, ask the leader to add it to org\.toml before join\./);
    // An undeclared machine names the member's machines and both ways forward.
    expect(() => joinOrg(o, { member: 'evan-deloria', machine: 'evan-laptop', optIn: [] }, { dir }))
      .toThrow(/evan-laptop is not a declared machine of evan-deloria\. Declared machines: evan-mac\. Pick a declared id, or ask the leader to add this machine to org\.toml\./);
    // An undeclared lane names the member's lanes the same way.
    expect(() => joinOrg(o, { member: 'evan-deloria', machine: 'evan-mac', optIn: [{ lane: 'devin' }] }, { dir }))
      .toThrow(/does not declare lane devin\. Declared lanes: claude\. Pick a declared lane, or ask the leader to add the contribution in org\.toml\./);
    // Members with nothing declared say "none", never an empty list.
    const bare = example() as any;
    bare.members.push({ id: 'newbie', name: 'New', role: 'member', machines: [{ id: 'n-mac' }], contributions: [] });
    const o2 = validateOrg(bare);
    expect(() => joinOrg(o2, { member: 'newbie', machine: 'n-mac', optIn: [{ lane: 'claude' }] }, { dir }))
      .toThrow(/Declared lanes: none/);
    bare.members[3].machines = [];
    const o3 = validateOrg(bare);
    expect(() => joinOrg(o3, { member: 'newbie', machine: 'n-mac', optIn: [] }, { dir }))
      .toThrow(/Declared machines: none/);
  });
  it('names the org.toml fields the leader must declare on identity refusals', () => {
    const dir = tmp();
    const o = org();
    // A declarable member+machine pair gets the full [[members]] entry guidance.
    expect(() => joinOrg(o, { member: 'ghost', machine: 'ghost-mac', optIn: [] }, { dir }))
      .toThrow(/before join\. The leader adds a \[\[members\]\] entry — id "ghost", a name and a role — with "ghost-mac" under its machines and each offered lane under its contributions\./);
    // An undeclared machine names the field it joins under the known member.
    expect(() => joinOrg(o, { member: 'evan-deloria', machine: 'evan-laptop', optIn: [] }, { dir }))
      .toThrow(/add this machine to org\.toml\. It is id "evan-laptop" under evan-deloria's machines list\./);
    // An undeclared lane names the contribution fields under the member.
    expect(() => joinOrg(o, { member: 'evan-deloria', machine: 'evan-mac', optIn: [{ lane: 'devin' }] }, { dir }))
      .toThrow(/add the contribution in org\.toml\. It is lane "devin" with a share \(0-100\) under evan-deloria's contributions\./);
  });
  it('omits the add-this guidance when an id could never be declared', () => {
    const dir = tmp();
    const o = org();
    const messageOf = (fn: () => unknown): string => { try { fn(); } catch (e) { return String(e); } return ''; };
    // orgIdSchema ids only: quoting an undeclarable id would teach a broken edit.
    expect(messageOf(() => joinOrg(o, { member: 'Bad ID!', machine: 'm!', optIn: [] }, { dir })))
      .not.toContain('The leader adds');
    expect(messageOf(() => joinOrg(o, { member: 'evan-deloria', machine: 'BAD!', optIn: [] }, { dir })))
      .not.toContain('It is id');
    expect(messageOf(() => joinOrg(o, { member: 'evan-deloria', machine: 'evan-mac', optIn: [{ lane: 'BAD!' }] }, { dir })))
      .not.toContain('It is lane');
    // A valid member beside an undeclarable machine still gets no member snippet.
    expect(messageOf(() => joinOrg(o, { member: 'ghost', machine: 'BAD!', optIn: [] }, { dir })))
      .not.toContain('The leader adds');
  });
  it('replaces the whole record and names the lanes a re-join dropped', () => {
    const dir = tmp();
    const o = org();
    const first = joinOrg(o, { member: 'mason-wyatt', machine: 'mason-mac', optIn: [{ lane: 'claude' }, { lane: 'codex-personal', share: 40 }] }, { dir });
    // A first join drops nothing; lowering a share is not a drop.
    expect(droppedJoinLanes(undefined, first)).toEqual([]);
    const second = joinOrg(o, { member: 'mason-wyatt', machine: 'mason-mac', optIn: [{ lane: 'claude', share: 50 }] }, { dir });
    expect(second.lanes).toEqual([{ lane: 'claude', share: 50 }]);
    expect(droppedJoinLanes(first, second)).toEqual([{ lane: 'codex-personal', share: 40 }]);
    // Naming the lane again restores it; an identical re-join drops nothing.
    const third = joinOrg(o, { member: 'mason-wyatt', machine: 'mason-mac', optIn: [{ lane: 'claude' }, { lane: 'codex-personal' }] }, { dir });
    expect(droppedJoinLanes(second, third)).toEqual([]);
    expect(droppedJoinLanes(third, third)).toEqual([]);
  });
  it('names the leader\'s declared machine(s) as the delivery destination', () => {
    const org = () => validateOrg(example());
    // The shipped example's leader declares one machine: the instruction names
    // it, so a first-run member knows which computer's joins directory the
    // record belongs in without looking the id up in org.toml.
    expect(joinDeliveryDestination(org())).toBe("the leader's joins directory on mason-mac (~/.ashlr/org/joins/)");
    // A declared host rides beside the machine id — the same host org.toml
    // pins joins to — so the destination names a computer, not only an id.
    const hosted = example() as any;
    hosted.members[0].machines[0].host = 'mason-macbook.local';
    expect(joinDeliveryDestination(validateOrg(hosted)))
      .toBe('the leader\'s joins directory on mason-mac (mason-macbook.local) (~/.ashlr/org/joins/)');
    // Several leader machines are all named: the record must reach whichever
    // computer runs org show/plan, and org.toml does not say which that is —
    // the instruction stays honest rather than guessing one.
    const multi = example() as any;
    multi.members[0].machines.push({ id: 'mason-laptop', host: 'mason-laptop.local' });
    expect(joinDeliveryDestination(validateOrg(multi)))
      .toBe("the leader's joins directory on one of the leader's machines (mason-mac, mason-laptop (mason-laptop.local)) (~/.ashlr/org/joins/)");
    // A leader declaring no machines has no computer to name: the bare phrase
    // stands rather than a guessed destination. (A minimal org — the shipped
    // example's leader has agents pinned to mason-mac, so emptying its machines
    // would fail validation before the read.)
    const bare = validateOrg({ version: 1, leader: 'ada',
      members: [{ id: 'ada', name: 'Ada', role: 'founder' }] });
    expect(joinDeliveryDestination(bare)).toBe("the leader's joins directory (~/.ashlr/org/joins/)");
  });
  it('tells a leader self-join the opt-in already counts instead of naming its own directory', () => {
    const org = () => validateOrg(example());
    const recordFile = '/home/member/.ashlr/org/joins/mason-wyatt.mason-mac.json';
    // A member's record must reach a leader joins directory, so the copy step
    // stands — mason-mac is the example leader's only declared machine.
    expect(joinDeliveryNote(org(), joined('evan-deloria', [['claude', 20]], 'evan-mac'), recordFile))
      .toBe(`Copy ${recordFile} into the leader's joins directory on mason-mac (~/.ashlr/org/joins/) to count this machine.`);
    // The leader joining on their only declared machine writes the record
    // into that machine's own joins directory — it already counts for
    // `phm org show`/`plan` run here, so the reply must not send them
    // copying the file into the directory it already sits in.
    const leaderOnly = joinDeliveryNote(org(), joined('mason-wyatt', [['claude', 100]], 'mason-mac'), recordFile);
    expect(leaderOnly).toContain('Already counted');
    expect(leaderOnly).toContain(recordFile);
    expect(leaderOnly).toContain('only declared computer');
    expect(leaderOnly).not.toContain('Copy ');
    // A leader with several declared machines still counts the record here —
    // this machine is one of them — but a sibling that runs `phm org
    // show`/`plan` needs the file, so the note names the siblings rather than
    // claiming every leader machine already has it.
    const multi = example() as any;
    multi.members[0].machines.push({ id: 'mason-laptop', host: 'mason-laptop.local' });
    const leaderMulti = joinDeliveryNote(validateOrg(multi), joined('mason-wyatt', [['claude', 100]], 'mason-mac'), recordFile);
    expect(leaderMulti).toContain('Already counted on this machine');
    expect(leaderMulti).toContain('mason-laptop (mason-laptop.local)');
    expect(leaderMulti).not.toContain('Copy ' + recordFile + ' into the leader');
    // Joining on the sibling names the other machine as the copy target —
    // symmetric, never self-referential.
    const laptopFile = '/home/member/.ashlr/org/joins/mason-wyatt.mason-laptop.json';
    const leaderOther = joinDeliveryNote(validateOrg(multi), joined('mason-wyatt', [['claude', 100]], 'mason-laptop'), laptopFile);
    expect(leaderOther).toContain('Already counted on this machine');
    expect(leaderOther).toContain('mason-mac');
    expect(leaderOther).not.toContain('mason-laptop (mason-laptop.local)');
  });
});

describe('leave', () => {
  const org = () => validateOrg(example());

  it('removes the machine\'s record and reports the lanes it opted into', () => {
    const dir = tmp();
    joinOrg(org(), { member: 'mason-wyatt', machine: 'mason-mac', optIn: [{ lane: 'claude', share: 40 }, { lane: 'codex-personal' }] }, { dir });
    expect(readJoins(dir)).toHaveLength(1);
    const r = leaveOrg({ member: 'mason-wyatt', machine: 'mason-mac' }, { dir });
    expect(r.left).toBe(true);
    expect(r.member).toBe('mason-wyatt');
    expect(r.machine).toBe('mason-mac');
    expect(r.lanes).toEqual([{ lane: 'claude', share: 40 }, { lane: 'codex-personal', share: 100 }]);
    expect(readJoins(dir)).toHaveLength(0);
    expect(existsSync(joinRecordPath('mason-wyatt', 'mason-mac', dir))).toBe(false);
  });

  it('is a no-op, not a failure, when this computer holds no record', () => {
    const dir = tmp();
    const r = leaveOrg({ member: 'mason-wyatt', machine: 'mason-mac' }, { dir });
    expect(r.left).toBe(false);
    expect(r.lanes).toEqual([]);
    expect(r.recordFile).toBe(joinRecordPath('mason-wyatt', 'mason-mac', dir));
  });

  it('removes a record org.toml no longer declares — the stale opt-in still counts', () => {
    const dir = tmp();
    // planOrg matches joins by member id alone, so a record copied here for a
    // member the file dropped still feeds budgets; leave is the only CLI that
    // removes it, so it must not require the pair to be declared.
    mkdirSync(dir, { recursive: true });
    writeFileSync(joinRecordPath('ghost', 'mac', dir), JSON.stringify({
      v: 1, member: 'ghost', machine: 'mac', joinedAt: '2026-11-09T00:00:00.000Z',
      lanes: [{ lane: 'claude', share: 50 }] }));
    const r = leaveOrg({ member: 'ghost', machine: 'mac' }, { dir });
    expect(r.left).toBe(true);
    expect(r.lanes).toEqual([{ lane: 'claude', share: 50 }]);
    expect(readJoins(dir)).toHaveLength(0);
  });

  it('still removes a malformed record, reporting no lanes', () => {
    const dir = tmp();
    mkdirSync(dir, { recursive: true });
    writeFileSync(joinRecordPath('mason-wyatt', 'mason-mac', dir), '{not json');
    const r = leaveOrg({ member: 'mason-wyatt', machine: 'mason-mac' }, { dir });
    expect(r.left).toBe(true);
    expect(r.lanes).toEqual([]);
    expect(existsSync(joinRecordPath('mason-wyatt', 'mason-mac', dir))).toBe(false);
  });

  it('refuses ids that could escape the joins directory', () => {
    const dir = tmp();
    expect(() => leaveOrg({ member: '../x', machine: 'mac' }, { dir })).toThrow(/member id/);
    expect(() => leaveOrg({ member: 'mason-wyatt', machine: 'a/b' }, { dir })).toThrow(/machine id/);
    expect(() => leaveOrg({ member: 'Bad', machine: 'mac' }, { dir })).toThrow(/member id/);
    expect(() => leaveOrg({ member: 'mason-wyatt', machine: 'MAC' }, { dir })).toThrow(/machine id/);
  });
});

describe('joinDrift', () => {
  const org = validateOrg(example());
  it('returns nothing for records that still match org.toml, or no records', () => {
    expect(joinDrift(org, [
      joined('mason-wyatt', [['claude', 100], ['codex-personal', 40]], 'mason-mac'),
      joined('evan-deloria', [['claude', 30]], 'evan-mac'),
    ])).toEqual([]);
    expect(joinDrift(org, [])).toEqual([]);
  });
  it('flags a record whose member org.toml no longer declares — it counts nowhere', () => {
    expect(joinDrift(org, [joined('ghost', [['claude', 50]], 'ghost-mac')])).toEqual([
      { member: 'ghost', machine: 'ghost-mac', joinedAt: '2026-11-09T00:00:00.000Z', issues: ['member'], undeclaredLanes: [] },
    ]);
  });
  it('flags a machine the member no longer declares while its lanes stay clean', () => {
    // planOrg never checks the machine, so this record still funds budgets —
    // the drift entry is what tells the leader the count comes from a machine
    // org.toml dropped, revocable only through `phm org leave`.
    const drift = joinDrift(org, [joined('mason-wyatt', [['claude', 100]], 'old-mac')]);
    expect(drift).toEqual([
      expect.objectContaining({ member: 'mason-wyatt', machine: 'old-mac', issues: ['machine'], undeclaredLanes: [] }),
    ]);
  });
  it('names the lanes a member no longer declares while declared lanes stay clean', () => {
    const drift = joinDrift(org, [joined('evan-deloria', [['claude', 30], ['tpu', 50], ['tpu', 10]], 'evan-mac')]);
    expect(drift).toEqual([
      expect.objectContaining({ member: 'evan-deloria', machine: 'evan-mac', issues: ['lane'], undeclaredLanes: ['tpu'] }),
    ]);
  });
  it('reports machine and lane drift on the same record together', () => {
    const drift = joinDrift(org, [joined('mason-scofield', [['codex-personal', 30], ['claude', 10]], 'sco-mac-2')]);
    expect(drift[0]).toMatchObject({ issues: ['machine', 'lane'], undeclaredLanes: ['claude'] });
  });
});

describe('plan', () => {
  const org = validateOrg(example());
  const now = new Date(NOW);
  const jobs = (n: number, extra = {}) => Array.from({ length: n }, (_, i) => ({ id: `J${i}`, ...extra }));

  it('consumes each known resource-plan slot once without treating unknown as zero', () => {
    const joins = [joined('mason-wyatt', [['claude', 100]])];
    const input = jobs(2, { lane: 'claude' });
    const plan = planOrg(org, joins, view(0, 10), input, now, [{ lane: 'claude', additional_slots: 1 }]);
    expect(plan.assignments.map(row => row.job)).toEqual(['J0']);
    expect(plan.unassigned).toEqual([{ job: 'J1', reason: 'no resource-plan slots left' }]);
    expect(planOrg(org, joins, view(0, 10), input, now, [{ lane: 'claude', additional_slots: null }]).assignments).toHaveLength(2);
  });

  it('holds lanes nobody opted into and assigns nothing there', () => {
    const p = planOrg(org, [], view(10, 1), jobs(2), now);
    expect(p.assignments).toEqual([]);
    expect(p.held.map((h) => `${h.member}/${h.lane}`)).toContain('evan-deloria/claude');
    expect(p.unassigned[0]!.reason).toMatch(/budget/);
  });
  it('never exceeds a member contributed budget', () => {
    const p = planOrg(org, [joined('evan-deloria', [['claude', 30]])], null, jobs(10, { costPct: 2 }), now);
    // unknown usage: 25 points of headroom x 30% share = 7.5 points, so 3 jobs at 2 points
    expect(p.assignments).toHaveLength(3);
    expect(p.budgets[0]).toMatchObject({ usage: 'unknown', budgetPct: 7.5 });
    expect(p.unassigned).toHaveLength(7);
  });
  it('budgets a multi-machine lane at the largest committed share, never record order', () => {
    // mason-mac offers claude=30 and mason-mac-2 offers claude=90. Both offers
    // draw on the member's one declared claude pool, so they do not add up:
    // the member's ceiling is 90 and the plan must say so whichever join
    // record comes first. Unknown usage: 25 points of headroom x 90% = 22.5.
    const lowFirst = [joined('mason-wyatt', [['claude', 30]], 'mason-mac'), joined('mason-wyatt', [['claude', 90]], 'mason-mac-2')];
    const highFirst = [...lowFirst].reverse();
    for (const joins of [lowFirst, highFirst]) {
      const p = planOrg(org, joins, null, [{ id: 'J1', priority: 5, costPct: 20, lane: 'claude' }], now);
      expect(p.budgets.find((b) => b.member === 'mason-wyatt' && b.lane === 'claude')).toMatchObject({ share: 90, budgetPct: 22.5 });
      expect(p.assignments).toHaveLength(1);
      expect(p.unassigned).toEqual([]);
    }
    // A zero-share machine beside a real offer does not hold the lane.
    const mixed = [joined('mason-wyatt', [['claude', 0]], 'mason-mac'), joined('mason-wyatt', [['claude', 40]], 'mason-mac-2')];
    const p = planOrg(org, mixed, null, [], now);
    expect(p.held.map((h) => `${h.member}/${h.lane}`)).not.toContain('mason-wyatt/claude');
    expect(p.budgets.find((b) => b.member === 'mason-wyatt' && b.lane === 'claude')).toMatchObject({ share: 40 });
  });
  it('gives a red pool no budget and uses reset urgency for known pools', () => {
    const red = planOrg(org, [joined('mason-wyatt', [['claude', 100]])], view(100, 2), jobs(1), now);
    expect(red.assignments).toEqual([]);
    const soon = planOrg(org, [joined('mason-wyatt', [['claude', 100]])], view(50, 1), jobs(1), now).budgets[0]!;
    const late = planOrg(org, [joined('mason-wyatt', [['claude', 100]])], view(50, 100), jobs(1), now).budgets[0]!;
    expect(soon.urgency).toBeGreaterThan(late.urgency);
    expect(soon).toMatchObject({ usage: 'known', headroomPct: 50, budgetPct: 50 });
  });
  it('orders by priority per cost, honours pinned lanes and spreads across agents', () => {
    const q = [{ id: 'cheap', priority: 1, costPct: 1 }, { id: 'big', priority: 1, costPct: 50 }, { id: 'pinned', lane: 'codex-personal', priority: 5 }];
    const p = planOrg(org, [joined('mason-wyatt', [['claude', 100], ['codex-personal', 100]])], view(0, 10), q, now);
    expect(p.assignments[0]!.job).toBe('pinned');
    expect(p.assignments.find((a) => a.job === 'pinned')).toMatchObject({ agent: 'mason-codex-1', lane: 'codex-personal' });
    expect(p.assignments.map((a) => a.job)).toContain('big');
  });
  it('proposes roles with reporting lines, one reviewer per multi-agent lane', () => {
    const p = planOrg(org, [joined('mason-wyatt', [['claude', 100]])], null, [], now);
    const by = Object.fromEntries(p.roles.map((r) => [r.agent, r]));
    expect(by['leader']).toMatchObject({ role: 'leader', reportsTo: null });
    expect(by['mason-claude-1']).toMatchObject({ role: 'implementer', reportsTo: 'leader' });
    expect(by['mason-claude-2']!.role).toBe('reviewer');
    expect(by['mason-codex-1']).toBeUndefined();
  });
  it('rejects secret-shaped queues and malformed entries', () => {
    expect(() => parseQueue(JSON.stringify([{ id: 'x', title: 'ghp_' + 'a'.repeat(36) }]))).toThrow(/Secret-shaped/);
    expect(() => parseQueue('[{"id":"x","extra":1}]')).toThrow(/Queue entries/);
  });
  it('names the missing implementer agent on a fresh org instead of blaming budget', () => {
    // `phm org init` declares lanes but no agents; an opted-in machine then has
    // budget left and still cannot take work. The unassigned reason must name
    // the real blocker — the first-run case this plan exists to explain.
    const { org: fresh } = initOrg({ member: 'ada', machine: 'ada-mac', lanes: [{ lane: 'claude', share: 100 }] }, join(tmp(), 'org.toml'));
    const p = planOrg(fresh, [joined('ada', [['claude', 100]])], null, jobs(2, { lane: 'claude' }), now);
    expect(p.assignments).toEqual([]);
    expect(p.budgets[0]).toMatchObject({ member: 'ada', lane: 'claude', budgetPct: 25 });
    expect(p.unassigned).toHaveLength(2);
    for (const u of p.unassigned) {
      expect(u.reason).toBe('no implementer agent declared on ada/claude');
      expect(u.reason).not.toMatch(/budget/);
    }
  });
  it('names undeclared lanes instead of blaming opt-ins when the org contributes nothing', () => {
    // `phm org init` without --lane writes a member with no contributions; the
    // member is invisible to the plan (no budget, no held row) and every job
    // failed with "no contributed budget left" or "no opted-in contribution" —
    // blaming opt-ins and budget for lanes nobody declared. The reason must
    // name the missing declarations, for lane-less and pinned jobs alike.
    const { org: bare } = initOrg({ member: 'ada', machine: 'ada-mac', lanes: [] }, join(tmp(), 'org.toml'));
    const p = planOrg(bare, [], null, [{ id: 'any' }, { id: 'pinned', lane: 'claude' }], now);
    expect(p.budgets).toEqual([]);
    expect(p.held).toEqual([]);
    expect(p.assignments).toEqual([]);
    expect(p.unassigned).toEqual([
      { job: 'any', reason: 'no lanes declared in org.toml' },
      { job: 'pinned', reason: 'no lanes declared in org.toml' },
    ]);
  });
  it('a lane-less job names every opted-in member/lane that lacks an implementer', () => {
    const { org: fresh } = initOrg({ member: 'ada', machine: 'ada-mac',
      lanes: [{ lane: 'claude', share: 100 }, { lane: 'codex', share: 50 }] }, join(tmp(), 'org.toml'));
    const p = planOrg(fresh, [joined('ada', [['claude', 100], ['codex', 50]])], null, [{ id: 'any' }], now);
    expect(p.unassigned[0]!.reason).toBe('no implementer agent declared on ada/claude, ada/codex');
  });
  it('still reports spent budget when a staffed lane exists but cannot afford the job', () => {
    // mason-wyatt has implementer agents on claude; a 1% share leaves 0.25
    // budget points against a 2-point job — the honest 'budget' reason stays.
    const p = planOrg(org, [joined('mason-wyatt', [['claude', 1]])], null, jobs(1, { costPct: 2 }), now);
    expect(p.unassigned[0]!.reason).toBe('no contributed budget left');
  });
  it('a pinned lane nobody opted into still names the missing contribution', () => {
    const p = planOrg(org, [joined('mason-wyatt', [['claude', 100]])], null,
      [{ id: 'pinned', lane: 'codex-personal' }], now);
    expect(p.unassigned[0]!.reason).toBe('no opted-in contribution on codex-personal');
  });
});

describe('cmdOrg', () => {
  // Pre-warm lazy modules imported by cmdOrg(['plan', ...]) so cold Vitest
  // module transform does not count against the first plan test's 5s timeout.
  beforeAll(async () => {
    await Promise.all([
      import('../src/core/fabric/resource-view-store.js'),
      import('../src/core/usage/resource-live/fleet-plan.js'),
      import('../src/core/metrics/loop-collect.js'),
      // The not-configured guidance lazy-imports the contributor constants —
      // pre-warm that graph too so the first not-configured call does not pay
      // the node router's cold transform inside a test timeout.
      import('../src/core/drive/nodes/contributor.js'),
    ]);
  }, 30_000);
  it('skips team planning without an org file and leaves the plan fields unknown', async () => {
    const home = tmp();
    vi.stubEnv('ASHLR_HOME', home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const orgToml = join(home, 'org.toml');
      expect(await cmdOrg(['plan', '--queue', join(home, 'unread-queue.json'), '--json'])).toBe(0);
      // `message` carries the same remediation text mode prints — a --json
      // consumer must not dead-end on nulls with no way to get an org.toml.
      const guidance = `No org file at ${orgToml}. org.toml holds org ids and lane shares only, never credentials: get a copy from your org leader, or start a new org with phm org init --member <id> --machine <id>.`;
      // A machine with no org.toml may be an outside contributor with no org
      // leader to copy one from, so the guidance also names the self-serve
      // paths — the same CONTRIBUTOR_* command spellings every contributor
      // surface carries, pinned here so a drifted pointer fails loudly.
      const selfServe = ' Not part of a team org? This machine can still contribute without one: `phm fleet supply --contributor --json` lists the open starter work, `phm node contributor status --json` reports this machine\'s contributor readiness and `phm node join --owner <scope> --watch` offers its compute in a local scope it creates — credentials never pooled (docs/CONTRIBUTE-WITH-AN-AGENT.md).';
      // The same pointer set rides as fields — the spellings
      // `phm fleet supply`'s unreadable-metrics report and the contributor
      // surfaces emit — so a --json consumer acts on them without parsing
      // `message` prose. Pinned literally like the prose above.
      const selfServeFields = {
        repo: 'ashlrai/phantom',
        repoUrl: 'https://github.com/ashlrai/phantom',
        workDiscovery: 'phm fleet supply --contributor --json',
        readiness: 'phm node contributor status --json',
        nodeJoin: 'phm node join --owner <scope> --watch',
        guide: 'docs/CONTRIBUTE-WITH-AN-AGENT.md',
        guideUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md',
      };
      expect(JSON.parse(log.mock.lastCall![0])).toEqual({
        schema: 'org.plan.v1', readOnly: true, state: 'not-configured', generatedAt: null, leader: null,
        budgets: null, roles: null, assignments: null, unassigned: null, held: null, joinsDir: null,
        file: orgToml, message: guidance + selfServe, ...selfServeFields,
      });
      expect(await cmdOrg(['plan'])).toBe(0);
      expect(log).toHaveBeenLastCalledWith(`Team org not configured; planning skipped. ${guidance}${selfServe}`);
      // --file names the probed path, not the default: the skip reports the
      // override the caller actually passed, with the same pointer fields.
      const override = join(home, 'elsewhere', 'org.toml');
      expect(await cmdOrg(['plan', '--file', override, '--json'])).toBe(0);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ state: 'not-configured', file: override,
        message: expect.stringContaining(`No org file at ${override}`), ...selfServeFields });
      expect(await cmdOrg(['plan', '--queue', '--json'])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ schema: 'org.error.v1', error: { code: 'rejected' } });
    } finally { vi.unstubAllEnvs(); }
  });

  it('join and show code a missing org.toml not-configured, not rejected', async () => {
    const home = tmp();
    vi.stubEnv('ASHLR_HOME', home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const orgToml = join(home, 'org.toml');
      const guidance = `No org file at ${orgToml}. org.toml holds org ids and lane shares only, never credentials: get a copy from your org leader, or start a new org with phm org init --member <id> --machine <id>.`;
      // The same self-serve suffix plan's not-configured answer carries —
      // join/show append it to error.message so every not-configured surface
      // names the works-today contributor paths.
      const selfServe = ' Not part of a team org? This machine can still contribute without one: `phm fleet supply --contributor --json` lists the open starter work, `phm node contributor status --json` reports this machine\'s contributor readiness and `phm node join --owner <scope> --watch` offers its compute in a local scope it creates — credentials never pooled (docs/CONTRIBUTE-WITH-AN-AGENT.md).';
      // The same structured pointer fields plan's not-configured answer
      // carries ride the error envelope top level — the placement
      // node-fleet's refused-join pointers use — so a --json consumer that
      // lands on join/show first (the entry-point verbs a first run tries
      // before plan) acts on the works-today paths without parsing
      // error.message prose. Pinned literally like plan's.
      const selfServeFields = {
        repo: 'ashlrai/phantom',
        repoUrl: 'https://github.com/ashlrai/phantom',
        workDiscovery: 'phm fleet supply --contributor --json',
        readiness: 'phm node contributor status --json',
        nodeJoin: 'phm node join --owner <scope> --watch',
        guide: 'docs/CONTRIBUTE-WITH-AN-AGENT.md',
        guideUrl: 'https://github.com/ashlrai/phantom/blob/master/docs/CONTRIBUTE-WITH-AN-AGENT.md',
      };
      // A first run's entry points fail the same way plan skips: nothing was
      // refused — there is no org.toml to validate the request against — so
      // the code names the missing setup and `file` the probed path, the
      // fields plan's not-configured answer already carries. Exit stays 1:
      // join and show cannot proceed without the file.
      for (const args of [['join', '--member', 'm', '--machine', 'x', '--json'],
        ['show', '--json']] as const) {
        expect(await cmdOrg([...args])).toBe(1);
        // show is a read-only report so its refusal carries readOnly; join
        // mutates, so the same not-configured envelope omits the marker.
        expect(JSON.parse(log.mock.lastCall![0])).toEqual({ schema: 'org.error.v1',
          command: args[0], ...(args[0] === 'show' ? { readOnly: true } : {}),
          ...selfServeFields,
          error: { code: 'not-configured', message: guidance + selfServe, file: orgToml } });
      }
      // --file names the override actually probed, the same path plan reports.
      const override = join(home, 'elsewhere', 'org.toml');
      expect(await cmdOrg(['join', '--file', override, '--member', 'm', '--machine', 'x', '--json'])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ ...selfServeFields,
        error: { code: 'not-configured',
        file: override, message: expect.stringContaining(`No org file at ${override}`) } });
      // Text mode keeps the same remediation on stderr; only the JSON code
      // distinguishes missing setup from a refusal.
      expect(await cmdOrg(['show'])).toBe(1);
      expect(err).toHaveBeenLastCalledWith(`phm org: ${guidance}${selfServe}`);
      // A present-but-invalid file is still a refusal, not a missing setup.
      const invalid = join(home, 'bad.toml'); writeFileSync(invalid, 'version = [');
      expect(await cmdOrg(['show', '--file', invalid, '--json'])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ schema: 'org.error.v1',
        error: { code: 'rejected', message: expect.stringContaining('not valid TOML') } });
    } finally { vi.unstubAllEnvs(); }
  });

  it('refuses malformed show/join argv before probing a missing org.toml', async () => {
    const home = tmp();
    vi.stubEnv('ASHLR_HOME', home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // plan, init and leave validate their arguments before org.toml is
      // touched, so a first run's typo is refused on argv alone; show and
      // join keep the same order — a missing org file must not mask the
      // usage error, and a clean invocation still reports not-configured.
      for (const [args, readOnly] of [
        [['show', '--bogus', '--json'], true],
        [['show', 'stray', '--json'], true],
        [['join', '--bogus', '--json'], false],
        [['join', 'stray', '--json'], false],
      ] as const) {
        expect(await cmdOrg([...args])).toBe(1);
        expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ schema: 'org.error.v1',
          command: args[0], ...(readOnly ? { readOnly: true } : {}),
          error: { code: 'rejected', message: expect.stringContaining('Run: phm org --help') } });
      }
      // --member with no value names the flag, not the missing org file.
      expect(await cmdOrg(['join', '--member', '--json'])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ error: { code: 'rejected',
        message: expect.stringContaining('--member needs a value') } });
      // Clean argv still reaches the org file: the not-configured verdict is
      // unchanged for invocations whose arguments are well-formed.
      expect(await cmdOrg(['show', '--json'])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ error: { code: 'not-configured' } });
      expect(await cmdOrg(['join', '--member', 'm', '--machine', 'x', '--json'])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ error: { code: 'not-configured' } });
    } finally { vi.unstubAllEnvs(); }
  });

  it('rejects an invalid or unreadable org file rather than skipping the plan', async () => {
    const dir = tmp(), invalid = join(dir, 'org.toml');
    writeFileSync(invalid, 'version = [');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const [file, message] of [[invalid, expect.stringContaining('org.toml is not valid TOML at line 1.')],
      [dir, 'Could not read org.toml.']] as const) {
      expect(await cmdOrg(['plan', '--file', file, '--json'])).toBe(1);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ schema: 'org.error.v1', error: { code: 'rejected', message } });
    }
  });

  it('show and plan emit JSON; join writes under ASHLR_HOME only', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const out: string[] = []; vi.spyOn(console, 'log').mockImplementation((s) => { out.push(String(s)); });
    expect(await cmdOrg(['show', '--file', 'docs/examples/org.toml', '--json'])).toBe(0);
    const shown = JSON.parse(out.pop()!);
    expect(shown.schema).toBe('org.show.v1');
    // show and plan only read org.toml and the joins directory, so their
    // --json reports carry readOnly like the node-fleet read verbs; join
    // writes a join record and omits the marker.
    expect(shown.readOnly).toBe(true);
    expect(await cmdOrg(['join', '--file', 'docs/examples/org.toml', '--member', 'mason-scofield', '--machine', 'sco-mac', '--lane', 'codex-personal=20', '--json'])).toBe(0);
    const joined = JSON.parse(out.pop()!);
    expect(joined.record.lanes).toEqual([{ lane: 'codex-personal', share: 20 }]);
    expect(joined.readOnly).toBeUndefined();
    expect(await cmdOrg(['plan', '--file', 'docs/examples/org.toml', '--json'])).toBe(0);
    const plan = JSON.parse(out.pop()!);
    expect(plan.schema).toBe('org.plan.v1');
    expect(plan.readOnly).toBe(true);
    expect(plan.budgets.map((b: any) => b.member)).toEqual(['mason-scofield']);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdOrg(['bogus'])).toBe(2);
    expect(await cmdOrg(['--help'])).toBe(0);
    vi.unstubAllEnvs();
  });

  it('show names the machines behind each opt-in and says the records are this machine\'s', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // Only mason-scofield's record exists here, so every other lane must read
    // "not opted in" — and the footer must say that is this machine's view.
    expect(await cmdOrg(['join', '--file', file, '--member', 'mason-scofield', '--machine', 'sco-mac', '--lane', 'codex-personal=20'])).toBe(0);
    logs.pop();
    expect(await cmdOrg(['show', '--file', file])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain('lane codex-personal: 30% declared, opted in on sco-mac');
    expect(text).toContain('lane claude: 100% declared, not opted in');
    expect(text).toContain(`Opt-in counts join records held on this machine (${join(home, 'org', 'joins')})`);
    expect(await cmdOrg(['show', '--file', file, '--json'])).toBe(0);
    const shown = JSON.parse(logs.pop()!);
    expect(shown.schema).toBe('org.show.v1');
    expect(shown.joinsDir).toBe(join(home, 'org', 'joins'));
    expect(shown.joins).toHaveLength(1);
    // Plan carries the same scope note in text and the directory in JSON.
    expect(await cmdOrg(['plan', '--file', file])).toBe(0);
    expect(logs.pop()!).toContain('the plan covers only those records');
    expect(await cmdOrg(['plan', '--file', file, '--json'])).toBe(0);
    const planned = JSON.parse(logs.pop()!);
    expect(planned.schema).toBe('org.plan.v1');
    expect(planned.joinsDir).toBe(join(home, 'org', 'joins'));
    vi.unstubAllEnvs();
  });

  it('show and plan report join records that drifted from org.toml', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    const dir = join(home, 'org', 'joins');
    mkdirSync(dir, { recursive: true });
    // joinOrg refuses undeclared members, machines and lanes, so drifted
    // records only exist when org.toml changed after the join — write the
    // record files the way a copied or pre-edit join leaves them.
    const record = (member: string, machine: string, lanes: [string, number][]) =>
      writeFileSync(join(dir, `${member}.${machine}.json`),
        JSON.stringify({ v: 1, member, machine, lanes: lanes.map(([lane, share]) => ({ lane, share })), joinedAt: '2026-11-09T00:00:00.000Z' }) + '\n');
    record('ghost', 'ghost-mac', [['claude', 50]]);
    record('mason-wyatt', 'old-mac', [['claude', 100]]);
    record('evan-deloria', 'evan-mac', [['claude', 30], ['tpu', 50]]);
    expect(await cmdOrg(['show', '--file', file])).toBe(0);
    const shown = logs.pop()!;
    expect(shown).toContain("! join record ghost.ghost-mac: org.toml declares no member 'ghost' — the record counts nowhere in show/plan; revoke it with: phm org leave --member ghost --machine ghost-mac");
    expect(shown).toContain("! join record mason-wyatt.old-mac: org.toml declares no machine 'old-mac' under mason-wyatt — the opt-in still counts toward mason-wyatt's lanes; revoke it with: phm org leave --member mason-wyatt --machine old-mac, or re-declare the machine");
    expect(shown).toContain("! join record evan-deloria.evan-mac: lane 'tpu' is not declared under evan-deloria — that share counts nowhere; re-declare it in org.toml or re-join on that machine without it");
    expect(await cmdOrg(['show', '--file', file, '--json'])).toBe(0);
    const shownJson = JSON.parse(logs.pop()!);
    // readJoins sorts by filename, so drift lists evan before ghost before mason-wyatt.
    expect(shownJson.joinDrift).toEqual([
      expect.objectContaining({ member: 'evan-deloria', machine: 'evan-mac', issues: ['lane'], undeclaredLanes: ['tpu'] }),
      expect.objectContaining({ member: 'ghost', machine: 'ghost-mac', issues: ['member'] }),
      expect.objectContaining({ member: 'mason-wyatt', machine: 'old-mac', issues: ['machine'] }),
    ]);
    // Plan reports the same drift — and the undeclared-machine record still
    // funds mason-wyatt/claude, which is exactly why the warning matters.
    expect(await cmdOrg(['plan', '--file', file])).toBe(0);
    const planned = logs.pop()!;
    expect(planned).toContain('! join record mason-wyatt.old-mac');
    expect(planned).toContain('budget mason-wyatt/claude:');
    expect(await cmdOrg(['plan', '--file', file, '--json'])).toBe(0);
    const plan = JSON.parse(logs.pop()!);
    expect(plan.joinDrift).toHaveLength(3);
    expect(plan.budgets.map((b: { member: string; lane: string }) => `${b.member}/${b.lane}`)).toContain('mason-wyatt/claude');
    // A clean joins directory reports an empty drift, never a missing field.
    rmSync(dir, { recursive: true, force: true });
    expect(await cmdOrg(['show', '--file', file, '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).joinDrift).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('plan names the empty queue behind zero assignments in text mode', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // No --queue: the plan assigns nothing, and the text must say why instead of
    // letting "0 assigned, 0 unassigned" read as a broken org.
    expect(await cmdOrg(['plan', '--file', file])).toBe(0);
    const noQueue = logs.pop()!;
    expect(noQueue).toContain('Plan for mason-wyatt:');
    expect(noQueue).toContain('Queue empty (no --queue file given)');
    expect(noQueue).toContain('--queue <jobs.json>');
    // An empty queue file gets the same note, naming the file it read.
    const empty = join(home, 'empty-queue.json'); writeFileSync(empty, '[]\n');
    expect(await cmdOrg(['plan', '--file', file, '--queue', empty])).toBe(0);
    expect(logs.pop()!).toContain(`Queue empty (${empty} held no jobs)`);
    // A queue with jobs drops the note — the per-job unassigned reasons carry
    // the explanation instead (nothing is opted in on this machine).
    const jobs = join(home, 'jobs.json');
    writeFileSync(jobs, '[{"id":"RQ-1","priority":3,"costPct":2,"lane":"claude"}]\n');
    expect(await cmdOrg(['plan', '--file', file, '--queue', jobs])).toBe(0);
    const planned = logs.pop()!;
    expect(planned).not.toContain('Queue empty');
    expect(planned).toContain('RQ-1');
    // --json stays the bare projection: no note line, no new fields.
    expect(await cmdOrg(['plan', '--file', file, '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).schema).toBe('org.plan.v1');
    vi.unstubAllEnvs();
  });

  it('plan text names the org-level blocker an empty queue cannot show', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    // `phm org init` without --lane writes a member with no contributions:
    // budgets and held are both empty, so with an empty queue no per-job
    // unassigned reason exists to name why the plan assigns nothing.
    const bare = join(home, 'bare.toml');
    expect(await cmdOrg(['init', '--file', bare, '--member', 'ada', '--machine', 'ada-mac'])).toBe(0);
    logs.pop();
    expect(await cmdOrg(['plan', '--file', bare])).toBe(0);
    const noLanes = logs.pop()!;
    expect(noLanes).toContain('! org: No lanes declared in org.toml');
    expect(noLanes).toContain('phm org init');
    // Lanes declared and opted in but no agents: the budget line prints, yet
    // nothing can run them — the org note names the missing implementer.
    const noAgents = join(home, 'no-agents.toml');
    expect(await cmdOrg(['init', '--file', noAgents, '--member', 'ada', '--machine', 'ada-mac', '--lane', 'claude'])).toBe(0);
    logs.pop();
    expect(await cmdOrg(['join', '--file', noAgents, '--member', 'ada', '--machine', 'ada-mac', '--lane', 'claude'])).toBe(0);
    logs.pop();
    expect(await cmdOrg(['plan', '--file', noAgents])).toBe(0);
    const staffed = logs.pop()!;
    expect(staffed).toContain('budget ada/claude:');
    expect(staffed).toContain('! org: No implementer agent on the budgeted lanes (ada/claude)');
    // A staffed org prints no org note: budgets and roles carry the answer.
    const healthy = join(home, 'healthy.toml');
    writeFileSync(healthy, [
      'version = 1', 'leader = "founder"', '',
      '[[members]]', 'id = "founder"', 'name = "Founder"', 'role = "founder"',
      'machines = [{ id = "mac1" }]',
      'contributions = [{ lane = "claude", share = 100 }]',
      'agents = [{ id = "a-1", lane = "claude", machine = "mac1", roles = ["implementer"] }]',
    ].join('\n'));
    expect(await cmdOrg(['join', '--file', healthy, '--member', 'founder', '--machine', 'mac1', '--lane', 'claude'])).toBe(0);
    logs.pop();
    expect(await cmdOrg(['plan', '--file', healthy])).toBe(0);
    expect(logs.pop()!).not.toContain('! org:');
    // --json stays the bare projection: the note is text-only, derivable
    // from budgets, held and roles.
    expect(await cmdOrg(['plan', '--file', noAgents, '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).schema).toBe('org.plan.v1');
    vi.unstubAllEnvs();
  });

  it('plan text names each budgeted lane\'s assignable share and what produced it', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    // A two-lane org: claude draws on the claude-max pool (telemetry below),
    // build declares no pool so its usage can only ever read as unknown.
    const orgFile = join(home, 'org.toml');
    writeFileSync(orgFile, [
      'version = 1', 'leader = "founder"', '',
      '[[members]]', 'id = "founder"', 'name = "Founder"', 'role = "founder"',
      'machines = [{ id = "mac1" }]',
      'contributions = [',
      '  { lane = "claude", share = 100, pool = "claude-max" },',
      '  { lane = "build", share = 50 },',
      ']',
      'agents = [',
      '  { id = "a-claude", lane = "claude", machine = "mac1", roles = ["implementer"] },',
      '  { id = "a-build", lane = "build", machine = "mac1", roles = ["implementer"] },',
      ']',
    ].join('\n'));
    // Opt the machine into both lanes so each lands in budgets, not held.
    expect(await cmdOrg(['join', '--file', orgFile, '--member', 'founder', '--machine', 'mac1',
      '--lane', 'claude', '--lane', 'build', '--json'])).toBe(0);
    logs.pop();
    // claude-max reports 40% used with a reset two hours out; build has no pool
    // reading at all, so its budget must read as the conservative unknown.
    const now = Date.now();
    writeFileSync(join(home, 'fleet.json'), JSON.stringify({ readings: { 'claude-max': {
      pool: 'claude-max', source: 'claude-max-reader', fetchedAt: new Date(now - 60_000).toISOString(),
      pctUsed: 40, resetAt: new Date(now + 2 * 3_600_000).toISOString() } } }), { mode: 0o600 });
    const jobs = join(home, 'jobs.json');
    writeFileSync(jobs, '[{"id":"J1","priority":5,"costPct":2}]\n');
    expect(await cmdOrg(['plan', '--file', orgFile, '--queue', jobs])).toBe(0);
    const text = logs.pop()!;
    // claude: 60% headroom (100 - 40 used) × share 100 → 60% assignable, usage known.
    expect(text).toContain('budget founder/claude: 60% assignable (60% headroom on claude-max × share 100, resets in 2h)');
    // build: no pool resolved → the line names that cause, and the ! usage
    // note carries the org.toml fix plus the pool names the planner reads.
    expect(text).toContain('budget founder/build: 12.5% assignable (usage unknown — no pool declared on the contribution; conservative headroom assumed × share 50)');
    expect(text).toContain('! usage: founder/build — add pool = "<pool>" to it in org.toml to read real usage/reset telemetry — the planner reads grok-ultra, codex-personal, claude-max, terra, devin on this machine.');
    // --json keeps the bare budgets projection; the text lines never leak into it.
    expect(await cmdOrg(['plan', '--file', orgFile, '--queue', jobs, '--json'])).toBe(0);
    const plan = JSON.parse(logs.pop()!);
    expect(plan.budgets.map((b: { lane: string }) => b.lane).sort()).toEqual(['build', 'claude']);
    vi.unstubAllEnvs();
  });

  it('plan reads a Windows fleet snapshot on the owner/ACL verdict, never on POSIX mode bits', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const orgFile = join(home, 'org.toml');
    writeFileSync(orgFile, [
      'version = 1', 'leader = "founder"', '',
      '[[members]]', 'id = "founder"', 'name = "Founder"', 'role = "founder"',
      'machines = [{ id = "mac1" }]',
      'contributions = [{ lane = "claude", share = 100, pool = "claude-max" }]',
      'agents = [{ id = "a-claude", lane = "claude", machine = "mac1", roles = ["implementer"] }]',
    ].join('\n'));
    expect(await cmdOrg(['join', '--file', orgFile, '--member', 'founder', '--machine', 'mac1', '--lane', 'claude', '--json'])).toBe(0);
    logs.pop();
    const now = Date.now(), fleetFile = join(home, 'fleet.json');
    writeFileSync(fleetFile, JSON.stringify({ readings: { 'claude-max': {
      pool: 'claude-max', source: 'claude-max-reader', fetchedAt: new Date(now - 60_000).toISOString(),
      pctUsed: 40, resetAt: new Date(now + 2 * 3_600_000).toISOString() } } }));
    // Windows reports every writable file as 0o666; a POSIX host needs the chmod to match.
    chmodSync(fleetFile, 0o666);
    const jobs = join(home, 'jobs.json');
    writeFileSync(jobs, '[{"id":"J1","priority":5,"costPct":2}]\n');
    // The store is loaded fresh behind a scripted adapter, so the same case
    // runs on every host: only the adapter's answer decides trust on win32.
    let trusted = true;
    const inspected: unknown[] = [];
    vi.resetModules();
    vi.doMock('../src/core/util/private-storage.js', async (original) => ({
      ...await original<typeof import('../src/core/util/private-storage.js')>(),
      assurePrivateStoragePath: (path: string, kind: string, mode: string, options?: { anchorPath?: string }) => {
        if (path === fleetFile) inspected.push({ kind, mode, anchorPath: options?.anchorPath });
        return path === fleetFile && !trusted ? { ok: false, reason: 'untrusted-item-write' } : { ok: true, reason: 'owned-safe-path' };
      },
    }));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      expect(await cmdOrg(['plan', '--file', orgFile, '--queue', jobs])).toBe(0);
      expect(logs.pop()!).toContain('budget founder/claude: 60% assignable (60% headroom on claude-max × share 100, resets in 2h)');
      // A refused verdict is unknown usage, planned conservatively; no bytes are trusted.
      trusted = false;
      expect(await cmdOrg(['plan', '--file', orgFile, '--queue', jobs])).toBe(0);
      expect(logs.pop()!).toContain('budget founder/claude: 25% assignable (usage unknown — no fresh reading on claude-max; conservative headroom assumed × share 100)');
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.doUnmock('../src/core/util/private-storage.js');
      vi.resetModules();
      vi.unstubAllEnvs();
    }
    // Each read asked the adapter about the snapshot itself, anchored at its directory.
    expect(inspected).toEqual([1, 2].map(() => ({ kind: 'file', mode: 'inspect-owned', anchorPath: home })));
  });

  it('plan text names why each unknown-usage budget is unknown and which fixes org.toml', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    // Three lanes, three different unknown-usage causes: 'dry' declares a pool
    // the resource view carries but has no reading for, 'typo' declares a pool
    // name the view never projects (gemini exists in other telemetry systems
    // but not this planner's pool set), and 'bare' declares no pool and is no
    // POOL_OF alias.
    const orgFile = join(home, 'org.toml');
    writeFileSync(orgFile, [
      'version = 1', 'leader = "founder"', '',
      '[[members]]', 'id = "founder"', 'name = "Founder"', 'role = "founder"',
      'machines = [{ id = "mac1" }]',
      'contributions = [',
      '  { lane = "dry", share = 40, pool = "codex-personal" },',
      '  { lane = "typo", share = 30, pool = "gemini" },',
      '  { lane = "bare", share = 20 },',
      ']',
      'agents = [',
      '  { id = "a-dry", lane = "dry", machine = "mac1", roles = ["implementer"] },',
      '  { id = "a-typo", lane = "typo", machine = "mac1", roles = ["implementer"] },',
      '  { id = "a-bare", lane = "bare", machine = "mac1", roles = ["implementer"] },',
      ']',
    ].join('\n'));
    expect(await cmdOrg(['join', '--file', orgFile, '--member', 'founder', '--machine', 'mac1',
      '--lane', 'dry', '--lane', 'typo', '--lane', 'bare', '--json'])).toBe(0);
    logs.pop();
    // A fleet view that reads: claude-max reports fresh usage; every other
    // projected pool — codex-personal included — carries no reading.
    const now = Date.now();
    writeFileSync(join(home, 'fleet.json'), JSON.stringify({ readings: { 'claude-max': {
      pool: 'claude-max', source: 'claude-max-reader', fetchedAt: new Date(now - 60_000).toISOString(),
      pctUsed: 40, resetAt: new Date(now + 2 * 3_600_000).toISOString() } } }), { mode: 0o600 });
    const jobs = join(home, 'jobs.json');
    writeFileSync(jobs, '[{"id":"J1","priority":5,"costPct":2}]\n');
    expect(await cmdOrg(['plan', '--file', orgFile, '--queue', jobs])).toBe(0);
    const text = logs.pop()!;
    // dry: pool carried, no fresh reading — leader-side telemetry, no org.toml fix.
    expect(text).toContain('budget founder/dry: 10% assignable (usage unknown — no fresh reading on codex-personal; conservative headroom assumed × share 40)');
    // typo: the declared name is not one the resource view projects — the line
    // and the ! usage note both name it, with the readable pool names.
    expect(text).toContain('budget founder/typo: 7.5% assignable (usage unknown — pool \'gemini\' is not one the resource view carries; conservative headroom assumed × share 30)');
    expect(text).toContain('! usage: founder/typo — fix the pool name in org.toml — the planner reads grok-ultra, codex-personal, claude-max, terra, devin.');
    // bare: no pool resolved — declare one; the note lists the readable names.
    expect(text).toContain('budget founder/bare: 5% assignable (usage unknown — no pool declared on the contribution; conservative headroom assumed × share 20)');
    expect(text).toContain('! usage: founder/bare — add pool = "<pool>" to it in org.toml to read real usage/reset telemetry — the planner reads grok-ultra, codex-personal, claude-max, terra, devin on this machine.');
    // Only the two org.toml-fixable causes earn a note; the no-reading lane does not.
    expect(text.match(/! usage:/g)).toHaveLength(2);
    // --json stays the bare projection: pool and usage already carry the verdict.
    expect(await cmdOrg(['plan', '--file', orgFile, '--queue', jobs, '--json'])).toBe(0);
    const plan = JSON.parse(logs.pop()!);
    expect(plan.budgets.find((b: { lane: string }) => b.lane === 'typo')).toMatchObject({ pool: 'gemini', usage: 'unknown' });
    expect(plan.budgets.find((b: { lane: string }) => b.lane === 'dry')).toMatchObject({ pool: 'codex-personal', usage: 'unknown' });
    expect(plan.budgets.find((b: { lane: string }) => b.lane === 'bare')).toMatchObject({ pool: null, usage: 'unknown' });
    vi.unstubAllEnvs();
  });

  it('join reports the lanes a re-join dropped, in JSON and text', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    const base = ['join', '--file', file, '--member', 'mason-wyatt', '--machine', 'mason-mac'];
    // First join: nothing to drop.
    expect(await cmdOrg([...base, '--lane', 'claude', '--lane', 'codex-personal=40', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).droppedLanes).toEqual([]);
    // Re-join naming only claude replaces the record; codex-personal is reported dropped.
    expect(await cmdOrg([...base, '--lane', 'claude=50', '--json'])).toBe(0);
    const second = JSON.parse(logs.pop()!);
    expect(second.schema).toBe('org.join.v1');
    expect(second.record.lanes).toEqual([{ lane: 'claude', share: 50 }]);
    expect(second.droppedLanes).toEqual([{ lane: 'codex-personal', share: 40 }]);
    // Text mode names the dropped lane and how to restore it.
    expect(await cmdOrg([...base, '--lane', 'claude=50', '--lane', 'codex-personal=10'])).toBe(0);
    const restore = logs.pop()!;
    expect(restore).not.toContain('no longer opts in');
    expect(await cmdOrg([...base, '--lane', 'claude=50'])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain('no longer opts in: codex-personal (was 10%)');
    expect(text).toContain('Name the lane again with --lane to restore it.');
    vi.unstubAllEnvs();
  });

  it('join names a dropped lane once, not again under the open-lane note', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    const base = ['join', '--file', file, '--member', 'mason-wyatt', '--machine', 'mason-mac'];
    // Opt into both declared lanes, then re-join naming only claude: the record
    // drops codex-personal, which is still declared, so it is both "dropped"
    // and "open". Text mode must announce it once — under the dropped note —
    // while the re-join command still names it so the opt-in can be restored.
    expect(await cmdOrg([...base, '--lane', 'claude=50', '--lane', 'codex-personal=10'])).toBe(0);
    expect(await cmdOrg([...base, '--lane', 'claude=50'])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain('no longer opts in: codex-personal (was 10%)');
    expect(text).not.toContain('Not opted in on this machine: codex-personal');
    expect(text).toContain('phm org join --member mason-wyatt --machine mason-mac --lane claude=50 --lane codex-personal');
    vi.unstubAllEnvs();
  });

  it('join names the declared lanes the record has not opted into', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // mason-wyatt declares claude and codex-personal; a join naming only claude
    // leaves codex-personal open, and the reply must say so in both modes.
    const base = ['join', '--file', file, '--member', 'mason-wyatt', '--machine', 'mason-mac'];
    expect(await cmdOrg([...base, '--lane', 'claude=50', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).availableLanes).toEqual([{ lane: 'codex-personal', share: 100 }]);
    expect(await cmdOrg([...base, '--lane', 'claude=50'])).toBe(0);
    const partial = logs.pop()!;
    expect(partial).toContain('Not opted in on this machine: codex-personal (declared 100%)');
    // The hinted re-join keeps the recorded claude share and adds the open lane
    // at its declared share — a bare "--lane codex-personal" alone would drop claude.
    expect(partial).toContain('phm org join --member mason-wyatt --machine mason-mac --lane claude=50 --lane codex-personal');
    // Opting into every declared lane leaves nothing open.
    expect(await cmdOrg([...base, '--lane', 'claude', '--lane', 'codex-personal=40', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).availableLanes).toEqual([]);
    // The zero-lane first run contributes nothing; the note names every lane it
    // could still opt into instead of ending at "no lanes".
    expect(await cmdOrg(['join', '--file', file, '--member', 'evan-deloria', '--machine', 'evan-mac'])).toBe(0);
    const empty = logs.pop()!;
    expect(empty).toContain('no lanes (nothing contributed)');
    expect(empty).toContain('Not opted in on this machine: claude (declared 30%)');
    expect(empty).toContain('phm org join --member evan-deloria --machine evan-mac --lane claude');
    vi.unstubAllEnvs();
  });

  it('join carries the record-delivery step as next in JSON and as the text last line', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    const base = ['join', '--file', file, '--member', 'evan-deloria', '--machine', 'evan-mac', '--lane', 'claude=20'];
    // The opt-in only counts once the record file reaches the leader's joins
    // directory — a step text mode always printed but --json never carried,
    // so an agent consumer had to re-run in text mode to learn it. `next` is
    // the same follow-up slot org.init uses.
    expect(await cmdOrg([...base, '--json'])).toBe(0);
    const reply = JSON.parse(logs.pop()!);
    expect(reply.schema).toBe('org.join.v1');
    // The example's leader declares one machine (mason-mac), so the delivery
    // step names it — the member need not look the leader's machine up in
    // org.toml to know which computer's joins directory the record belongs in.
    expect(reply.next).toBe(`Copy ${reply.recordFile} into the leader's joins directory on mason-mac (~/.ashlr/org/joins/) to count this machine.`);
    expect(reply.next).toContain(reply.recordFile);
    expect(await cmdOrg(base)).toBe(0);
    const text = logs.pop()!;
    expect(text.trimEnd().endsWith(reply.next)).toBe(true);
    vi.unstubAllEnvs();
  });

  it('a leader self-join reports the opt-in already counted rather than a self-copy', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // mason-wyatt is the example's leader and mason-mac its only declared
    // machine: the record joinOrg writes already sits in that machine's joins
    // directory, so `phm org show`/`plan` run here count it — the reply must
    // say so instead of telling the leader to copy the file into the very
    // directory it was written to.
    const base = ['join', '--file', file, '--member', 'mason-wyatt', '--machine', 'mason-mac', '--lane', 'claude'];
    expect(await cmdOrg([...base, '--json'])).toBe(0);
    const reply = JSON.parse(logs.pop()!);
    expect(reply.schema).toBe('org.join.v1');
    expect(reply.next).toContain('Already counted');
    expect(reply.next).toContain(reply.recordFile);
    expect(reply.next).not.toContain('Copy ');
    expect(await cmdOrg(base)).toBe(0);
    expect(logs.pop()!.trimEnd().endsWith(reply.next)).toBe(true);
    // The opt-in the reply claims already counts is the one `phm org show`
    // reports on this machine.
    expect(await cmdOrg(['show', '--file', file])).toBe(0);
    expect(logs.pop()!).toContain('opted in on mason-mac');
    vi.unstubAllEnvs();
  });

  it('join without --machine hands back the runnable fix or names the declared machines', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // Every member in the example declares exactly one machine, and `phm org
    // show` does not list machine ids — so the refusal prints the complete
    // join command, lanes included, instead of dead-ending on a lookup.
    expect(await cmdOrg(['join', '--file', file, '--member', 'evan-deloria', '--lane', 'claude=20', '--json'])).toBe(1);
    const single = JSON.parse(logs.pop()!);
    expect(single).toMatchObject({ schema: 'org.error.v1', command: 'join', error: { code: 'rejected' } });
    expect(single.error.message).toContain('join needs --machine');
    expect(single.error.message).toContain('run: phm org join --member evan-deloria --machine evan-mac --lane claude=20');
    // The fix is a command to run, not a silent join: nothing was recorded.
    expect(readJoins()).toEqual([]);
    // A member with several declared machines gets the choice named, not a guess.
    const multi = join(home, 'multi.toml');
    writeFileSync(multi, [
      'version = 1', 'leader = "ada"', '',
      '[[members]]', 'id = "ada"', 'name = "Ada"', 'role = "founder"',
      'machines = [{ id = "ada-mac" }, { id = "ada-laptop" }]',
      'contributions = [{ lane = "claude", share = 50 }]', '',
    ].join('\n'));
    expect(await cmdOrg(['join', '--file', multi, '--member', 'ada', '--json'])).toBe(1);
    expect(JSON.parse(logs.pop()!).error.message)
      .toContain('join needs --machine. ada declares machines: ada-mac, ada-laptop — pass --machine <id>.');
    // A member declaring no machines is told to ask the leader, not handed a command.
    const empty = join(home, 'empty.toml');
    writeFileSync(empty, [
      'version = 1', 'leader = "ada"', '',
      '[[members]]', 'id = "ada"', 'name = "Ada"', 'role = "founder"',
      'contributions = [{ lane = "claude", share = 50 }]', '',
    ].join('\n'));
    expect(await cmdOrg(['join', '--file', empty, '--member', 'ada', '--json'])).toBe(1);
    expect(JSON.parse(logs.pop()!).error.message).toContain('ada declares no machines in org.toml');
    // Unknown member keeps naming what is actually missing; the member-missing
    // cases live in the next test, which checks the declared member→machine
    // pairs and the unambiguous runnable fix they can print.
    expect(await cmdOrg(['join', '--file', file, '--member', 'ghost', '--json'])).toBe(1);
    expect(JSON.parse(logs.pop()!).error.message).toContain('Unknown member ghost');
    vi.unstubAllEnvs();
  });

  it('join without --member names the declared member→machine pairs or hands back the runnable fix', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // The example declares three members, one machine each, and `phm org show`
    // does not list machine ids — so the refusal prints every member→machine
    // pair org.toml holds, the only CLI surface that reveals them.
    expect(await cmdOrg(['join', '--file', file, '--json'])).toBe(1);
    const both = JSON.parse(logs.pop()!).error.message;
    expect(both).toContain('join needs --member and --machine.');
    expect(both).toContain('mason-wyatt (mason-mac)');
    expect(both).toContain('evan-deloria (evan-mac)');
    expect(both).toContain('mason-scofield (sco-mac)');
    expect(both).toContain('Pass --member <id> and --machine <id>.');
    // --machine given but --member missing: a machine id declared under exactly
    // one member makes the command unambiguous — print it, lanes included.
    expect(await cmdOrg(['join', '--file', file, '--machine', 'evan-mac', '--lane', 'claude=20', '--json'])).toBe(1);
    const inferred = JSON.parse(logs.pop()!).error.message;
    expect(inferred).toContain('join needs --member — \'evan-mac\' is declared under evan-deloria');
    expect(inferred).toContain('run: phm org join --member evan-deloria --machine evan-mac --lane claude=20');
    // A machine id no member declares says so instead of guessing a member.
    expect(await cmdOrg(['join', '--file', file, '--machine', 'ghost-mac', '--json'])).toBe(1);
    const undeclared = JSON.parse(logs.pop()!).error.message;
    expect(undeclared).toContain('join needs --member.');
    expect(undeclared).toContain('Machine \'ghost-mac\' is not declared under any member.');
    expect(undeclared).toContain('mason-wyatt (mason-mac)');
    // A machine id two members declare is ambiguous — name the pairs, no guess.
    const shared = join(home, 'shared.toml');
    writeFileSync(shared, [
      'version = 1', 'leader = "ada"', '',
      '[[members]]', 'id = "ada"', 'name = "Ada"', 'role = "founder"',
      'machines = [{ id = "shared-mac" }]', '',
      '[[members]]', 'id = "bea"', 'name = "Bea"', 'role = "member"',
      'machines = [{ id = "shared-mac" }]', '',
    ].join('\n'));
    expect(await cmdOrg(['join', '--file', shared, '--machine', 'shared-mac', '--json'])).toBe(1);
    const ambiguous = JSON.parse(logs.pop()!).error.message;
    expect(ambiguous).toContain('join needs --member.');
    expect(ambiguous).toContain('ada (shared-mac)');
    expect(ambiguous).toContain('bea (shared-mac)');
    expect(ambiguous).not.toContain('run: phm org join');
    // One member on one machine makes even the bare join runnable — the same
    // fix org.init's next field already prints.
    const single = join(home, 'single.toml');
    writeFileSync(single, [
      'version = 1', 'leader = "ada"', '',
      '[[members]]', 'id = "ada"', 'name = "Ada"', 'role = "founder"',
      'machines = [{ id = "ada-mac" }]',
      'contributions = [{ lane = "claude", share = 50 }]', '',
    ].join('\n'));
    expect(await cmdOrg(['join', '--file', single, '--lane', 'claude', '--json'])).toBe(1);
    const only = JSON.parse(logs.pop()!).error.message;
    expect(only).toContain('join needs --member and --machine — this org.toml declares one member on one machine');
    expect(only).toContain('run: phm org join --member ada --machine ada-mac --lane claude');
    // The refused joins recorded nothing.
    expect(readJoins()).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('refuses malformed arguments instead of silently ignoring them', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [], errs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    vi.spyOn(console, 'error').mockImplementation((s) => { errs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    const base = ['join', '--file', file, '--member', 'evan-deloria', '--machine', 'evan-mac'];
    // A valid join lands its record; every refused invocation must leave it untouched.
    expect(await cmdOrg([...base, '--lane', 'claude=20', '--json'])).toBe(0);
    const joined = readJoins();
    expect(joined).toHaveLength(1);
    expect(JSON.parse(logs.pop()!).recordFile).toBe(join(home, 'org', 'joins', 'evan-deloria.evan-mac.json'));
    const malformed: [string[], string][] = [
      [[...base, 'claude', '--json'], 'Unexpected argument'],                  // stray positional reads as "no lanes" otherwise
      [[...base, '--bogus', '--json'], 'Unexpected argument'],                 // unknown flag
      [[...base, '--member', 'mason-wyatt', '--json'], 'more than once'],      // repeated single-value flag
      [[...base, '--lane', '--json'], '--lane needs a value'],                 // --lane with no value
      [[...base, '--lane', 'claude=20=30', '--json'], '--lane takes <lane> or <lane>=<share>'], // second '='
      [[...base, '--lane', 'claude=', '--json'], '--lane share must be a number'], // empty share is not share 0
      [[...base, '--lane', '=20', '--json'], '--lane needs a lane name'],      // empty lane name
      [[...base, '--lane', 'claude=abc', '--json'], '--lane share must be a number'], // non-numeric share
      [[...base, '--lane', 'claude=10', '--lane', 'claude=20', '--json'], 'more than once'], // same lane twice
      [['join', '--file', file, '--member', '--machine', 'evan-mac', '--json'], '--member needs a value'], // flag as value
      [['show', '--file', file, '--file', file, '--json'], '--file was given more than once'],
      [['show', '--file', file, 'stray', '--json'], 'Unexpected argument'],
      [['plan', '--file', file, 'stray', '--json'], 'Unexpected argument'],
      [['plan', '--file', file, '--queue', 'a', '--queue', 'b', '--json'], '--queue was given more than once'],
    ];
    for (const [args, said] of malformed) {
      expect(await cmdOrg(args), args.join(' ')).toBe(1);
      // --json callers get the org.error.v1 envelope on stdout, never stderr text.
      const failure = JSON.parse(logs.pop()!);
      expect(failure.schema).toBe('org.error.v1');
      // Failures before the verb is known report command "org"; later ones name it.
      expect(['org', 'show', 'join', 'plan']).toContain(failure.command);
      expect(failure.error.code).toBe('rejected');
      expect(failure.error.message).toContain(said);
    }
    expect(readJoins()).toEqual(joined);
    expect(errs).toEqual([]);
    // The same refusal without --json stays human text on stderr.
    expect(await cmdOrg([...base, 'claude'])).toBe(1);
    const said = errs.join('\n');
    expect(said).toContain('Unexpected argument');
    expect(said).toContain('Run: phm org --help');
    // Distinct lanes in one join still work; --lane without '=' keeps the declared share.
    expect(await cmdOrg(['join', '--file', file, '--member', 'mason-wyatt', '--machine', 'mason-mac',
      '--lane', 'claude', '--lane', 'codex-personal=50', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).record.lanes).toEqual([{ lane: 'claude', share: 100 }, { lane: 'codex-personal', share: 50 }]);
    // Text mode names the record file the member sends to the leader.
    expect(await cmdOrg(['join', '--file', file, '--member', 'mason-wyatt', '--machine', 'mason-mac', '--lane', 'claude=10'])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain(`Record: ${join(home, 'org', 'joins', 'mason-wyatt.mason-mac.json')}`);
    vi.unstubAllEnvs();
  });

  it('init writes org.toml, feeds show/join, refuses overwrite and bad flags', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [], errs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    vi.spyOn(console, 'error').mockImplementation((s) => { errs.push(String(s)); });
    const file = join(home, 'org.toml');
    expect(await cmdOrg(['init', '--member', 'ada', '--machine', 'ada-mac', '--name', 'Ada', '--lane', 'claude', '--lane', 'devin=20', '--json'])).toBe(0);
    const init = JSON.parse(logs.pop()!);
    expect(init).toMatchObject({ schema: 'org.init.v1', file, leader: 'ada', member: 'ada', machine: 'ada-mac' });
    expect(init.lanes).toEqual([{ lane: 'claude', share: 100 }, { lane: 'devin', share: 20 }]);
    // JSON carries the same opt-in command text mode prints: init declares the
    // lanes but joins nothing, so `next` is the runnable step that opts this
    // machine in — an agent consumer need not re-run in text mode to find it.
    expect(init.next).toBe('phm org join --member ada --machine ada-mac --lane claude --lane devin --json');
    // The written file is a valid org the other verbs accept.
    expect(await cmdOrg(['show', '--file', file, '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).org.leader).toBe('ada');
    expect(await cmdOrg(['join', '--file', file, '--member', 'ada', '--machine', 'ada-mac', '--lane', 'claude', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).record.lanes).toEqual([{ lane: 'claude', share: 100 }]);
    // init never overwrites; --file targets another path and text mode names next steps.
    expect(await cmdOrg(['init', '--member', 'grace', '--machine', 'g-mac', '--json'])).toBe(1);
    expect(JSON.parse(logs.pop()!).error.message).toContain('already exists');
    const other = join(home, 'other.toml');
    expect(await cmdOrg(['init', '--file', other, '--member', 'grace', '--machine', 'g-mac'])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain(`Wrote ${other}`);
    expect(text).toContain('phm org join --member grace --machine g-mac --json');
    expect(text).toContain('phm org plan --json');
    expect(errs).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('accepts comma-separated --lane lists on init and join', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = join(home, 'org.toml');
    // init: --lane a,b declares both lanes; =<share> still binds its own lane only.
    expect(await cmdOrg(['init', '--member', 'ada', '--machine', 'ada-mac', '--lane', 'claude,devin=20', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).lanes).toEqual([{ lane: 'claude', share: 100 }, { lane: 'devin', share: 20 }]);
    // join: the same list spelling opts this machine into both declared lanes;
    // a space after the comma trims away and a bare item keeps the declared share.
    expect(await cmdOrg(['join', '--file', file, '--member', 'ada', '--machine', 'ada-mac',
      '--lane', 'claude=10, devin', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).record.lanes).toEqual([{ lane: 'claude', share: 10 }, { lane: 'devin', share: 20 }]);
    // A lane repeated across the comma is still refused, a bad share names its
    // item, and a stray comma lands on the empty-name error — never dropped.
    for (const [lane, said] of [
      ['claude,claude', 'more than once'],
      ['claude,devin=abc', 'share must be a number'],
      ['claude,', 'needs a lane name'],
    ] as const) {
      expect(await cmdOrg(['join', '--file', file, '--member', 'ada', '--machine', 'ada-mac', '--lane', lane, '--json']), lane).toBe(1);
      expect(JSON.parse(logs.pop()!).error.message).toContain(said);
    }
    vi.unstubAllEnvs();
  });

  it('accepts --flag=value spellings on join, init, show and plan', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // --lane=codex-personal=20 is flag '--lane' with value 'codex-personal=20':
    // the value's own '=' survives the flag split, so the opt-in lands at 20%.
    expect(await cmdOrg(['join', `--file=${file}`, '--member=mason-scofield', '--machine=sco-mac',
      '--lane=codex-personal=20', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).record.lanes).toEqual([{ lane: 'codex-personal', share: 20 }]);
    // Mixed spellings parse identically; --agent's <id>:<lane> value is inline too.
    const initFile = join(home, 'org.toml');
    expect(await cmdOrg(['init', `--file=${initFile}`, '--member', 'ada', '--machine=ada-mac', '--name=Ada',
      '--lane=claude=100', '--lane', 'devin=50', '--agent=ada-claude:claude', '--json'])).toBe(0);
    const init = JSON.parse(logs.pop()!);
    expect(init).toMatchObject({ member: 'ada', machine: 'ada-mac' });
    expect(init.lanes).toEqual([{ lane: 'claude', share: 100 }, { lane: 'devin', share: 50 }]);
    expect(init.agents).toEqual([{ id: 'ada-claude', lane: 'claude', machine: 'ada-mac',
      roles: ['implementer'], reports_to: 'ada' }]);
    // show and plan read the same --file/--queue spellings.
    expect(await cmdOrg(['show', `--file=${file}`, '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).schema).toBe('org.show.v1');
    const queue = join(home, 'jobs.json');
    writeFileSync(queue, '[{"id":"RQ-1","priority":3,"costPct":2,"lane":"claude"}]\n');
    expect(await cmdOrg(['plan', `--file=${file}`, `--queue=${queue}`, '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).schema).toBe('org.plan.v1');
    // A repeated flag across spellings is still a duplicate, and = with no
    // value is a missing value — never an empty member or lane name.
    for (const [args, said] of [
      [['join', `--file=${file}`, '--member=evan-deloria', '--member', 'mason-wyatt', '--machine=evan-mac', '--json'], 'more than once'],
      [['join', `--file=${file}`, '--member=', '--machine=evan-mac', '--json'], '--member needs a value'],
      [['join', `--file=${file}`, '--member=evan-deloria', '--machine=evan-mac', '--lane=', '--json'], '--lane needs a value'],
      [['show', `--file=${file}`, '--file', file, '--json'], 'more than once'],
    ] as const) {
      expect(await cmdOrg([...args]), args.join(' ')).toBe(1);
      expect(JSON.parse(logs.pop()!).error.message).toContain(said);
    }
    vi.unstubAllEnvs();
  });

  it('init --agent declares implementers so a fresh org can actually plan work', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = join(home, 'org.toml');
    // The first-run path in one pass: init with an agent, opt the machine in,
    // then plan — before --agent existed this dead-ended on "no implementer".
    expect(await cmdOrg(['init', '--member', 'ada', '--machine', 'ada-mac', '--lane', 'claude',
      '--agent', 'ada-claude:claude', '--json'])).toBe(0);
    const init = JSON.parse(logs.pop()!);
    expect(init.agents).toEqual([{ id: 'ada-claude', lane: 'claude', machine: 'ada-mac',
      roles: ['implementer'], reports_to: 'ada' }]);
    expect(await cmdOrg(['join', '--file', file, '--member', 'ada', '--machine', 'ada-mac', '--lane', 'claude', '--json'])).toBe(0);
    logs.pop();
    const queue = join(home, 'jobs.json');
    writeFileSync(queue, JSON.stringify([{ id: 'RQ-1', priority: 3, costPct: 2, lane: 'claude' }]));
    expect(await cmdOrg(['plan', '--file', file, '--queue', queue, '--json'])).toBe(0);
    const plan = JSON.parse(logs.pop()!);
    expect(plan.assignments).toEqual([{ job: 'RQ-1', member: 'ada', agent: 'ada-claude', lane: 'claude', costPct: 2 }]);
    expect(plan.unassigned).toEqual([]);
    // Text mode names the agents the file declares.
    const other = join(home, 'other.toml');
    expect(await cmdOrg(['init', '--file', other, '--member', 'grace', '--machine', 'g-mac',
      '--lane', 'devin=50', '--lane', 'codex', '--agent', 'grace-devin:devin', '--agent', 'grace-codex:codex'])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain('agents grace-devin (implementer on devin), grace-codex (implementer on codex)');
    vi.unstubAllEnvs();
  });

  it('refuses malformed --agent arguments with the org envelope', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = join(home, 'org.toml');
    const base = ['init', '--member', 'ada', '--machine', 'ada-mac', '--lane', 'claude'];
    const malformed: [string[], string][] = [
      [[...base, '--agent', 'ada-claude', '--json'], '--agent takes <id>:<lane>'],   // no lane
      [[...base, '--agent', ':claude', '--json'], '--agent takes <id>:<lane>'],    // empty id
      [[...base, '--agent', 'ada-claude:', '--json'], '--agent takes <id>:<lane>'],// empty lane
      [[...base, '--agent', 'a:b:c', '--json'], '--agent takes <id>:<lane>'],      // extra colon
      [[...base, '--agent', 'x:devin', '--json'], 'no --lane declared'],           // lane never declared
      [[...base, '--agent', 'ada:claude', '--json'], 'Duplicate id'],              // agent id is the member id
      [[...base, '--agent', 'a1:claude', '--agent', 'a1:claude', '--json'], 'more than once'],
      [[...base, '--agent', '--json'], '--agent needs a value'],
    ];
    for (const [args, said] of malformed) {
      expect(await cmdOrg(args), args.join(' ')).toBe(1);
      const failure = JSON.parse(logs.pop()!);
      expect(failure).toMatchObject({ schema: 'org.error.v1', command: 'init', error: { code: 'rejected' } });
      expect(failure.error.message).toContain(said);
    }
    // A repeated agent id on different lanes is still one agent id — refused.
    expect(await cmdOrg([...base, '--agent', 'a1:claude', '--agent', 'a1:devin', '--json'])).toBe(1);
    expect(JSON.parse(logs.pop()!).error.message).toContain('more than once');
    // Nothing was written by any refused init.
    expect(existsSync(file)).toBe(false);
    vi.unstubAllEnvs();
  });

  it('refuses malformed init arguments with the org envelope', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const malformed: [string[], string][] = [
      [['init', '--json'], 'init needs --member and --machine'],
      [['init', '--member', 'ada', '--json'], 'init needs --member and --machine'],
      [['init', '--member', 'ada', '--machine', 'm', '--lane', 'claude=20=30', '--json'], '--lane takes <lane> or <lane>=<share>'],
      [['init', '--member', 'ada', '--machine', 'm', '--lane', '=20', '--json'], '--lane needs a lane name'],
      [['init', '--member', 'ada', '--machine', 'm', '--lane', 'claude=', '--json'], '--lane share must be a number'],
      [['init', '--member', 'ada', '--machine', 'm', '--lane', 'claude=abc', '--json'], '--lane share must be a number'],
      [['init', '--member', 'ada', '--machine', 'm', '--lane', 'claude=101', '--json'], '--lane share must be a number'],
      [['init', '--member', 'ada', '--machine', 'm', '--lane', 'claude', '--lane', 'claude=20', '--json'], 'more than once'],
      [['init', '--member', 'ada', '--machine', 'm', 'stray', '--json'], 'Unexpected argument'],
      [['init', '--member', '--machine', 'm', '--json'], '--member needs a value'],
      [['init', '--member', 'Bad_ID', '--machine', 'm', '--json'], 'Invalid org'],
    ];
    for (const [args, said] of malformed) {
      expect(await cmdOrg(args), args.join(' ')).toBe(1);
      const failure = JSON.parse(logs.pop()!);
      expect(failure).toMatchObject({ schema: 'org.error.v1', command: 'init', error: { code: 'rejected' } });
      expect(failure.error.message).toContain(said);
    }
    // Nothing was written by any refused init.
    expect(existsSync(join(home, 'org.toml'))).toBe(false);
    vi.unstubAllEnvs();
  });

  it('emits org.error.v1 under --json: usage exits 2, refusals and operational failures exit 1', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [], errs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    vi.spyOn(console, 'error').mockImplementation((s) => { errs.push(String(s)); });
    const popped = () => JSON.parse(logs.pop()!);
    // Unknown verb and malformed bare-org arguments are usage errors (exit 2).
    expect(await cmdOrg(['bogus', '--json'])).toBe(2);
    expect(popped()).toMatchObject({ schema: 'org.error.v1', command: 'org', error: { code: 'usage' } });
    expect(await cmdOrg(['--bogus', '--json'])).toBe(2);
    expect(popped()).toMatchObject({ schema: 'org.error.v1', command: 'org', error: { code: 'usage' } });
    // A missing org file is missing setup, not a refused request (exit 1,
    // not-configured) — the code plan's skip state already carries, with
    // `file` naming the probed path.
    const missing = join(home, 'missing.toml');
    expect(await cmdOrg(['show', '--file', missing, '--json'])).toBe(1);
    expect(popped()).toMatchObject({ schema: 'org.error.v1', command: 'show',
      error: { code: 'not-configured', file: missing, message: expect.stringContaining('No org file') } });
    // An unreadable queue file is operational, not a refusal (exit 1, error) —
    // and the message names the flag the operator passed, never the raw fs
    // error text. A missing path and a directory fail the same way.
    for (const queue of [join(home, 'nope.json'), home]) {
      expect(await cmdOrg(['plan', '--file', 'docs/examples/org.toml', '--queue', queue, '--json'])).toBe(1);
      expect(popped()).toMatchObject({ schema: 'org.error.v1', command: 'plan',
        error: { code: 'error', message: 'Could not read the --queue file.' } });
    }
    expect(await cmdOrg(['plan', '--file', 'docs/examples/org.toml', '--queue', join(home, 'nope.json')])).toBe(1);
    expect(errs.join('\n')).toContain('phm org: Could not read the --queue file.');
    // Text mode is unchanged: the same failure is stderr text, stdout stays clean.
    expect(await cmdOrg(['show', '--file', missing])).toBe(1);
    expect(errs.join('\n')).toContain(`phm org: No org file at ${missing}`);
    expect(logs).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('codes a secret-shaped org file, queue or --agent rejected, not error', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const popped = () => JSON.parse(logs.pop()!);
    // assertMetadata refuses with ConnectorError; the org model must still code
    // the refusal 'rejected' — the file, join input or queue was refused,
    // deterministically — like every sibling OrgError, never the operational
    // 'error' a --json consumer would treat as retryable.
    const secret = 'ghp_' + 'a'.repeat(36);
    const secretOrg = join(home, 'secret.toml');
    writeFileSync(secretOrg, `version = 1\nleader = "x"\nmembers = []\nnote = "${secret}"\n`);
    expect(await cmdOrg(['show', '--file', secretOrg, '--json'])).toBe(1);
    expect(popped()).toMatchObject({ schema: 'org.error.v1', command: 'show',
      error: { code: 'rejected', message: expect.stringContaining('Secret-shaped') } });
    const secretQueue = join(home, 'secret.json');
    writeFileSync(secretQueue, JSON.stringify([{ id: 'j1', title: secret }]));
    expect(await cmdOrg(['plan', '--file', 'docs/examples/org.toml', '--queue', secretQueue, '--json'])).toBe(1);
    expect(popped()).toMatchObject({ schema: 'org.error.v1', command: 'plan',
      error: { code: 'rejected', message: expect.stringContaining('Secret-shaped') } });
    expect(await cmdOrg(['init', '--member', 'm', '--machine', 'x', '--agent', `${secret}:build`, '--json'])).toBe(1);
    expect(popped()).toMatchObject({ schema: 'org.error.v1', command: 'init',
      error: { code: 'rejected', message: expect.stringContaining('Secret-shaped') } });
    // The refused init wrote nothing.
    expect(existsSync(join(home, 'org.toml'))).toBe(false);
    vi.unstubAllEnvs();
  });

  it('plans without evidence or market files and distinguishes missing org configuration', async () => {
    const home = tmp(), runs = tmp();
    vi.stubEnv('ASHLR_HOME', home);
    vi.stubEnv('ASHLR_RUNS_DIR', runs);
    try {
      mkdirSync(join(runs, 'queue'));
      writeFileSync(join(runs, 'queue', 'status.json'), JSON.stringify({
        schema: 'dispatchd.status.v1', last_tick: '2026-11-26T02:26:30-0500', paused: false,
        lanes: { 'codex-personal': { running: 1, target: 20, queued: 59, held: false } },
      }));
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await cmdOrg(['plan', '--json'])).toBe(0);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ schema: 'org.plan.v1', state: 'not-configured', assignments: null });
      expect(await cmdOrg(['plan', '--file', 'docs/examples/org.toml', '--json'])).toBe(0);
      expect(JSON.parse(log.mock.lastCall![0])).toMatchObject({ schema: 'org.plan.v1', assignments: [] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('plan text names each held lane and the join that opts it in', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    // mason-wyatt opts claude in at zero share and codex-personal at 50; scofield
    // opts codex-personal in. evan-deloria never joins: both held reasons show.
    expect(await cmdOrg(['join', '--file', file, '--member', 'mason-wyatt', '--machine', 'mason-mac',
      '--lane', 'claude=0', '--lane', 'codex-personal=50', '--json'])).toBe(0);
    expect(await cmdOrg(['join', '--file', file, '--member', 'mason-scofield', '--machine', 'sco-mac',
      '--lane', 'codex-personal', '--json'])).toBe(0);
    logs.length = 0;
    expect(await cmdOrg(['plan', '--file', file])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain('2 lanes held');
    expect(text).toContain('held mason-wyatt/claude: zero share');
    // The fix keeps the record's other opt-in (codex-personal=50) — a bare
    // --lane claude re-join would replace the whole record and drop it.
    expect(text).toContain('phm org join --member mason-wyatt --machine mason-mac --lane codex-personal=50 --lane claude');
    expect(text).toContain('held evan-deloria/claude: not opted in');
    expect(text).toContain('phm org join --member evan-deloria --machine evan-mac --lane claude');
    expect(text).not.toContain('held mason-scofield/');
    // --json output is unchanged: the same held rows were already in the plan.
    expect(await cmdOrg(['plan', '--file', file, '--json'])).toBe(0);
    const plan = JSON.parse(logs.pop()!);
    expect(plan.held.map((h: any) => `${h.member}/${h.lane}`)).toEqual(['mason-wyatt/claude', 'evan-deloria/claude']);
    vi.unstubAllEnvs();
  });

  it('plan held fix keeps every opt-in the machine record already carries', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    // The printed fix names no --file: it is written for the member's machine,
    // where org.toml sits at the default path. Stage the example there.
    const file = join(home, 'org.toml');
    writeFileSync(file, readFileSync('docs/examples/org.toml', 'utf8'));
    // mason-wyatt opts claude in at zero share and codex-personal at 50, so claude
    // is held. The printed fix must re-join with both lanes or codex-personal drops.
    expect(await cmdOrg(['join', '--member', 'mason-wyatt', '--machine', 'mason-mac',
      '--lane', 'claude=0', '--lane', 'codex-personal=50', '--json'])).toBe(0);
    logs.length = 0;
    expect(await cmdOrg(['plan'])).toBe(0);
    const fixLine = logs.pop()!.split('\n').find((l) => l.includes('held mason-wyatt/claude'))!;
    const command = fixLine.slice(fixLine.indexOf('phm org join'));
    expect(command).toBe('phm org join --member mason-wyatt --machine mason-mac --lane codex-personal=50 --lane claude');
    // Run the printed fix verbatim: nothing the record carried may be dropped.
    const argv = command.replace(/^phm org /, '').split(' ');
    expect(await cmdOrg([...argv, '--json'])).toBe(0);
    const reply = JSON.parse(logs.pop()!);
    expect(reply.droppedLanes).toEqual([]);
    expect(reply.record.lanes).toEqual([{ lane: 'codex-personal', share: 50 }, { lane: 'claude', share: 100 }]);
    vi.unstubAllEnvs();
  });

  it('plan held fix names the recorded machine when a member has several', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = join(home, 'org.toml');
    writeFileSync(file, 'version = 1\nleader = "ada"\n\n'
      + '[[members]]\nid = "ada"\nname = "Ada"\nrole = "founder"\n'
      + 'machines = [{ id = "ada-mac-a" }, { id = "ada-mac-b" }]\n'
      + 'contributions = [{ lane = "claude", share = 50 }, { lane = "devin", share = 20 }]\n');
    // Only ada-mac-a has a record (claude opted in); devin is held. The fix names
    // ada-mac-a concretely and keeps claude=50 instead of the <a|b> placeholder.
    expect(await cmdOrg(['join', '--file', file, '--member', 'ada', '--machine', 'ada-mac-a',
      '--lane', 'claude', '--json'])).toBe(0);
    logs.length = 0;
    expect(await cmdOrg(['plan', '--file', file])).toBe(0);
    const text = logs.pop()!;
    expect(text).toContain('held ada/devin: not opted in');
    expect(text).toContain('phm org join --member ada --machine ada-mac-a --lane claude=50 --lane devin');
    vi.unstubAllEnvs();
  });

  it('ignores malformed join records instead of breaking org reads and plans', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    const dir = join(home, 'org', 'joins');
    mkdirSync(dir, { recursive: true });
    // Records are copied between machines by hand, so a truncated or edited
    // file can sit in the joins directory. Each of these must opt nothing in:
    // before the schema check a null lane crashed org show/plan on '.lane',
    // a non-numeric share poisoned plan budgets with NaN (null in --json), and
    // a corrupt prior crashed the re-join after it had already written.
    const corrupt: [string, string][] = [
      ['null-lane.json', '{"v":1,"member":"evan-deloria","machine":"evan-mac","joinedAt":"2026-11-09T00:00:00.000Z","lanes":[null]}'],
      ['string-share.json', '{"v":1,"member":"mason-wyatt","machine":"mason-mac","joinedAt":"2026-11-09T00:00:00.000Z","lanes":[{"lane":"claude","share":"lots"}]}'],
      ['missing-share.json', '{"v":1,"member":"mason-wyatt","machine":"mason-mac-2","joinedAt":"2026-11-09T00:00:00.000Z","lanes":[{"lane":"claude"}]}'],
      ['missing-machine.json', '{"v":1,"member":"evan-deloria","joinedAt":"2026-11-09T00:00:00.000Z","lanes":[{"lane":"claude","share":10}]}'],
      ['bad-joined-at.json', '{"v":1,"member":"evan-deloria","machine":"evan-mac-2","joinedAt":"soon","lanes":[{"lane":"claude","share":10}]}'],
      ['truncated.json', '{"v":1,"member":"evan-deloria","machine":"evan'],
    ];
    for (const [name, text] of corrupt) writeFileSync(join(dir, name), text);
    expect(readJoins()).toEqual([]);
    // show and plan answer normally with only malformed records present.
    expect(await cmdOrg(['show', '--file', file, '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!).joins).toEqual([]);
    expect(await cmdOrg(['plan', '--file', file, '--json'])).toBe(0);
    const empty = JSON.parse(logs.pop()!);
    expect(empty.budgets).toEqual([]);
    expect(empty.held.length).toBeGreaterThan(0);
    // A valid record beside the corrupt ones still counts, with real numbers.
    writeFileSync(join(dir, 'mason-scofield.sco-mac.json'), JSON.stringify({
      v: 1, member: 'mason-scofield', machine: 'sco-mac', joinedAt: '2026-11-09T00:00:00.000Z',
      lanes: [{ lane: 'codex-personal', share: 20 }] }));
    expect(readJoins().map(j => `${j.member}/${j.machine}`)).toEqual(['mason-scofield/sco-mac']);
    expect(await cmdOrg(['plan', '--file', file, '--json'])).toBe(0);
    const budget = JSON.parse(logs.pop()!).budgets.find((b: { member: string }) => b.member === 'mason-scofield');
    expect(budget).toMatchObject({ lane: 'codex-personal', share: 20, budgetPct: 5 });
    // A corrupt record at the re-join's own path is replaced cleanly: it opts
    // nothing in, so there is nothing valid to report as dropped.
    writeFileSync(join(dir, 'mason-scofield.sco-mac.json'), corrupt[0]![1].replace('evan-deloria', 'mason-scofield').replace('evan-mac', 'sco-mac'));
    expect(await cmdOrg(['join', '--file', file, '--member', 'mason-scofield', '--machine', 'sco-mac',
      '--lane', 'codex-personal=10', '--json'])).toBe(0);
    const reply = JSON.parse(logs.pop()!);
    expect(reply.record.lanes).toEqual([{ lane: 'codex-personal', share: 10 }]);
    expect(reply.droppedLanes).toEqual([]);
    vi.unstubAllEnvs();
  });

  it('leave removes this computer\'s opt-in so show and plan stop counting it', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const file = 'docs/examples/org.toml';
    expect(await cmdOrg(['join', '--file', file, '--member', 'mason-scofield', '--machine', 'sco-mac', '--lane', 'codex-personal=20', '--json'])).toBe(0);
    logs.pop();
    expect(await cmdOrg(['show', '--file', file])).toBe(0);
    expect(logs.pop()!).toContain('opted in on sco-mac');
    // The revoke: the record file is gone and the lane reads not opted in.
    expect(await cmdOrg(['leave', '--member', 'mason-scofield', '--machine', 'sco-mac', '--json'])).toBe(0);
    const left = JSON.parse(logs.pop()!);
    expect(left).toMatchObject({ schema: 'org.leave.v1', member: 'mason-scofield', machine: 'sco-mac', left: true });
    expect(left.lanes).toEqual([{ lane: 'codex-personal', share: 20 }]);
    expect(left.next).toContain('phm org join --member mason-scofield --machine sco-mac --lane codex-personal=20');
    expect(existsSync(joinRecordPath('mason-scofield', 'sco-mac', join(home, 'org', 'joins')))).toBe(false);
    expect(await cmdOrg(['show', '--file', file])).toBe(0);
    expect(logs.pop()!).toContain('not opted in');
    // Leaving again is a no-op, not a failure — and names no rejoin.
    expect(await cmdOrg(['leave', '--member', 'mason-scofield', '--machine', 'sco-mac', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!)).toMatchObject({ left: false, lanes: [] });
    vi.unstubAllEnvs();
  });

  it('leave works without org.toml and names the held records when args are missing', async () => {
    const home = tmp(); vi.stubEnv('ASHLR_HOME', home); vi.stubEnv('HOME', home);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s) => { logs.push(String(s)); });
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((s) => { errs.push(String(s)); });
    // Seed a record directly: no org.toml exists, and leave must still revoke it.
    const dir = join(home, 'org', 'joins');
    mkdirSync(dir, { recursive: true });
    writeFileSync(joinRecordPath('bob', 'mac2', dir), JSON.stringify({
      v: 1, member: 'bob', machine: 'mac2', joinedAt: '2026-11-09T00:00:00.000Z',
      lanes: [{ lane: 'codex', share: 25 }] }));
    expect(await cmdOrg(['leave', '--member', 'bob', '--machine', 'mac2', '--json'])).toBe(0);
    expect(JSON.parse(logs.pop()!)).toMatchObject({ left: true, lanes: [{ lane: 'codex', share: 25 }] });
    expect(existsSync(joinRecordPath('bob', 'mac2', dir))).toBe(false);
    // A missing flag lists the records this computer actually holds.
    writeFileSync(joinRecordPath('bob', 'mac2', dir), JSON.stringify({
      v: 1, member: 'bob', machine: 'mac2', joinedAt: '2026-11-09T00:00:00.000Z', lanes: [] }));
    expect(await cmdOrg(['leave', '--member', 'bob', '--json'])).toBe(1);
    const failure = JSON.parse(logs.pop()!);
    expect(failure).toMatchObject({ schema: 'org.error.v1', command: 'leave', error: { code: 'rejected' } });
    expect(failure.error.message).toContain('leave needs --machine');
    expect(failure.error.message).toContain('bob.mac2');
    // Unsafe ids are refused before any path is built.
    expect(await cmdOrg(['leave', '--member', '../x', '--machine', 'mac2', '--json'])).toBe(1);
    expect(JSON.parse(logs.pop()!).error.message).toContain('member id');
    vi.unstubAllEnvs();
  });
});
