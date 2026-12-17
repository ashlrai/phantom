/** `phm team view` setup guidance: empty and populated teams, role labels, one next action. */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_ENV_MARKERS, ownerConfigPath } from '../src/core/teams/identity.js';
import { appendEvent, updateWorkspace, localHumanActor } from '../src/core/teams/index.js';
import { cmdTeam, teamSetup } from '../src/cli/team.js';

const T = 'setup-guide';
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'team-setup-'));
  vi.stubEnv('ASHLR_HOME', home);
  for (const marker of AGENT_ENV_MARKERS) vi.stubEnv(marker, '');
  mkdirSync(dirname(ownerConfigPath()), { recursive: true });
  writeFileSync(ownerConfigPath(), JSON.stringify({ human: 'owner' }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

async function view(extra: string[] = []): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((l: unknown) => { lines.push(String(l)); });
  expect(await cmdTeam(['view', '--team', T, ...extra])).toBe(0);
  vi.restoreAllMocks();
  return lines.join('\n');
}

describe('team view setup guidance', () => {
  it('empty team: first step is join, with the command as the next action', async () => {
    const out = await view();
    expect(out).toContain('Setup: 0 humans, 0 agents');
    expect(out).toContain('phm team join --team setup-guide');
    expect(out).toMatch(/Next: .*phm team join --team setup-guide/);
    const json = JSON.parse(await view(['--json']));
    expect(json.setup).toMatchObject({ complete: false, humans: 0, agents: 0, next: 'phm team join --team setup-guide' });
  });

  it('owner only: next action is linking a repo, role label explains approval', async () => {
    appendEvent(T, localHumanActor(), 'member.joined', {});
    const out = await view();
    expect(out).toContain('human owner; approves consequential actions');
    expect(out).toContain('✓ human');
    expect(out).toMatch(/Next: phm team link <owner\/repo> --team setup-guide/);
  });

  it('populated team reports complete and points at review', async () => {
    const owner = localHumanActor();
    appendEvent(T, owner, 'member.joined', {});
    updateWorkspace(T, owner, { type: 'repo.linked', repo: 'acme/app' });
    appendEvent(T, { kind: 'agent', id: 'agent:bot' }, 'member.joined', {});
    const out = await view();
    expect(out).toContain('1 human, 1 agent — complete');
    expect(out).toContain('agent; cannot approve consequential actions');
    expect(out).toMatch(/Next: confirm your role and task/);
  });

  it('teamSetup is pure: agents alone never satisfy the human step', () => {
    const agent = { id: 'agent:a', kind: 'agent', role: 'agent', capabilities: [], lastSeen: '', online: true } as never;
    const s = teamSetup({ members: [agent], repos: ['a/b'] }, 't');
    expect(s.steps.find(x => x.id === 'human')?.done).toBe(false);
    expect(s.next).toBe('phm team join --team t');
  });
});
