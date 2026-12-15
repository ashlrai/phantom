import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const deps = vi.hoisted(() => ({ read: vi.fn(), configure: vi.fn(), call: vi.fn(), capacity: vi.fn(), worker: vi.fn(), lanes: vi.fn() }));
vi.mock('../src/core/drive/nodes/pool-host.js', () => ({ readPoolConfig: deps.read, configurePool: deps.configure, callPool: deps.call }));
vi.mock('../src/core/drive/nodes/worker.js', () => ({ probeNodeLanes: deps.lanes, runNodeWorker: deps.worker }));
vi.mock('../src/core/drive/nodes/capacity.js', () => ({ readNodeCapacity: deps.capacity }));
import { cmdNode } from '../src/cli/node.js';
import { cmdNodePool } from '../src/cli/node-pool.js';
const config = { role: 'worker', node: 'air', owner: 'mason', primary: 'primary-mac', backup: 'backup-mac' };
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  deps.read.mockReturnValue(config);
  deps.capacity.mockReturnValue({ slots: 2, held: null });
  deps.lanes.mockReturnValue(['codex']);
  deps.call.mockImplementation((_config, verb) => ({ demoted: false, result: verb === 'join' ? { session: 3 } : { left: true } }));
});
describe('repeatable Mac enrollment', () => {
  it('holds an explicit rejoin under pressure before contacting the witness', async () => {
    deps.capacity.mockReturnValue({ slots: 0, held: 'memory-pressure' });
    expect(await cmdNodePool('join', ['--node', 'air', '--slots', '3', '--json'])).toBe(1);
    expect(deps.call).not.toHaveBeenCalled();
    expect(JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0])).toMatchObject({
      registered: false, capacity: { held: 'memory-pressure' }, error: { code: 'held' },
    });
  });
  it('includes local host slot exhaustion in pool status', async () => {
    deps.capacity.mockReturnValue({ slots: 0, held: 'host-slots-exhausted' });
    expect(await cmdNodePool('status', ['--json'])).toBe(0);
    expect(JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0])).toMatchObject({ capacity: { slots: 0, held: 'host-slots-exhausted' } });
  });
  it('writes a private metrics snapshot beneath an existing shared metrics directory', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'muse-metrics-')));
    vi.stubEnv('HOME', home);
    try {
      mkdirSync(join(home, '.ashlr-runs', 'metrics'), { recursive: true, mode: 0o755 });
      deps.read.mockReturnValue({ ...config, owner: 'ashlr' });
      deps.call.mockReturnValue({ demoted: false, result: { nodes: [], jobs: [] } });
      expect(await cmdNode(['light', 'restock', '--apply', '--json'])).toBe(0);
      const file = join(home, '.ashlr-runs', 'metrics', 'muse-light', 'status.json');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ schema: 'muse.light.v1', museCompleted: 0 });
      if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
  });
  it('passes the opt-in light profile to the host-owned worker', async () => {
    deps.worker.mockResolvedValue({ slots: 2, attempts: [] });
    expect(await cmdNodePool('worker', ['--runner', '/reviewed/light-runner', '--light', '--json'])).toBe(0);
    expect(deps.worker).toHaveBeenCalledWith(config, '/reviewed/light-runner', true);
  });
  it('routes light previews through the configured pool without enqueue', async () => {
    deps.read.mockReturnValue({ ...config, owner: 'ashlr' });
    deps.call.mockReturnValue({ demoted: false, result: { nodes: [], jobs: [] } });
    expect(await cmdNode(['light', 'restock', '--json'])).toBe(0);
    expect(deps.call).toHaveBeenCalledWith(expect.objectContaining({ owner: 'ashlr' }), 'status', ['--owner', 'ashlr']);
    expect(deps.call).toHaveBeenCalledTimes(1);
    deps.call.mockClear();
    // `--apply` belongs to `restock` alone: on `status` it is a usage error
    // (exit 2), refused before any pool call — the split cmdNodeLight landed.
    expect(await cmdNode(['light', 'status', '--apply', '--json'])).toBe(2);
    expect(deps.call).not.toHaveBeenCalled();
  });
  it('routes zero-argument join through the pool and preserves stored identity', async () => {
    // cmdNodeFleet delegates to the pool only when a config file exists; the
    // mocked readPoolConfig supplies its contents, so any valid file marks it configured.
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'node-pool-home-')));
    vi.stubEnv('ASHLR_HOME', home);
    try {
      mkdirSync(join(home, 'node-pool'), { recursive: true });
      writeFileSync(join(home, 'node-pool', 'config.json'), JSON.stringify(config));
      expect(await cmdNode(['join', '--json'])).toBe(0);
      expect(deps.configure).not.toHaveBeenCalled();
      expect(deps.call).toHaveBeenCalledWith(config, 'join', ['--node', 'air', '--caps', 'codex', '--slots', '2']);
      expect(deps.call).toHaveBeenCalledWith(config, 'leave', ['--node', 'air', '--session', '3']);
    } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
  });
  it('retains explicit live-session join for existing router clients', async () => {
    const args = ['--node', 'air', '--owner', 'mason', '--caps', 'codex', '--slots', '2', '--json'];
    expect(await cmdNodePool('join', args)).toBe(0);
    expect(deps.call).toHaveBeenCalledWith(config, 'join', args);
    expect(deps.call.mock.calls.some(c => c[1] === 'leave')).toBe(false);
  });
  it('names the missing --node on an explicit pool join instead of the masked pool refusal', async () => {
    // --caps/--slots route join past enrollment to the raw pool verb; the
    // pool-side parser still requires --node but its refusal crosses SSH as
    // 'held: inactive-runner'. The client names the flag before any dial.
    expect(await cmdNodePool('join', ['--caps', 'codex', '--json'])).toBe(2);
    expect(await cmdNodePool('join', ['--slots', '2', '--json'])).toBe(2);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { code: string; message: string } };
    expect(out.error.code).toBe('usage');
    expect(out.error.message).toContain('--node');
    expect(deps.call).not.toHaveBeenCalled();
  });
  it('names a valued join flag spelled with no value before dialing the pool', async () => {
    // `--caps` last on the line or followed by another flag reads through the
    // pre-check's take() exactly like an absent flag, so it used to cross SSH
    // and come back masked as a pool failure — the pool parser's
    // missing-value refusal is a usage error this side names at exit 2.
    const lastError = () => (JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { code: string; message: string } }).error;
    for (const [flag, args] of [
      ['--caps', ['--node', 'air', '--caps', '--json']],
      ['--caps', ['--node', 'air', '--caps']],
      // --owner only reaches this pre-check beside --caps/--slots: without
      // them join takes the enrollment path, whose own flag parser already
      // refuses a valueless --owner.
      ['--owner', ['--node', 'air', '--caps', 'codex', '--owner', '--json']],
      ['--slots', ['--node', 'air', '--slots', '--json']],
    ] as const) {
      expect(await cmdNodePool('join', [...args])).toBe(2);
      expect(lastError().code).toBe('usage');
      expect(lastError().message).toContain(flag);
    }
    expect(deps.call).not.toHaveBeenCalled();
    // `--flag=` and an empty-string value still carry a value: an empty caps
    // list is a legitimate lane-less join pool-side, not a missing value.
    expect(await cmdNodePool('join', ['--node', 'air', '--caps=', '--json'])).toBe(0);
    expect(await cmdNodePool('join', ['--node', 'air', '--caps', '', '--json'])).toBe(0);
  });
  it('refuses join that mixes enrollment and explicit flags before dialing', async () => {
    // --primary/--backup enroll (probed lanes/capacity); --caps/--slots are the
    // explicit router-client form. Mixing them used to flip to the explicit
    // path and leak the enrollment flags into the pool call as a masked
    // refusal — or "no node pool configuration" on a fresh Mac.
    const lastError = () => (JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { code: string; message: string } }).error;
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--caps', 'codex', '--json'])).toBe(2);
    expect(lastError().code).toBe('usage');
    expect(lastError().message).toContain('--primary/--backup');
    expect(lastError().message).toContain('--caps/--slots');
    deps.call.mockClear();
    expect(await cmdNodePool('join', ['--backup', 'backup-mac', '--slots=2', '--owner', 'mason', '--json'])).toBe(2);
    expect(lastError().message).toContain('cannot combine');
    expect(deps.call).not.toHaveBeenCalled();
    // The pure forms still pass the guard: enrollment-only and explicit-only.
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(0);
    expect(deps.call).toHaveBeenCalled();
  });
  it('routes a lone --backup join to the pool alias check instead of flag rejection', async () => {
    // --backup has no standalone join meaning; the dispatcher must send it to
    // the pool path so the operator hears which alias flag is missing, not
    // "flag not supported by 'phm node join'".
    deps.read.mockReturnValue(null);
    expect(await cmdNode(['join', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(2);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { code: string; message: string } };
    expect(out.error.code).toBe('usage');
    expect(out.error.message).toContain('Add --primary <alias>');
    expect(deps.call).not.toHaveBeenCalled();
    deps.read.mockReturnValue(config);
  });
  it('accepts --flag=value spellings on the explicit join path', async () => {
    expect(await cmdNodePool('join', ['--node=air', '--caps=codex', '--slots=2', '--json'])).toBe(0);
    expect(deps.call).toHaveBeenCalledWith(config, 'join', ['--node=air', '--caps=codex', '--slots=2', '--json']);
  });
  it('accepts --flag=value spellings on first pool enrollment', async () => {
    // The standalone fleet parser and the explicit-join pre-check already take
    // --flag=value; first enrollment refused the same spelling, dead-ending a
    // community joiner's natural `--owner=scope --primary=mac` command.
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('join', ['--owner=mason', '--primary=primary-mac', '--backup=backup-mac', '--node=air', '--json'])).toBe(0);
    expect(deps.configure).toHaveBeenCalledWith(expect.objectContaining({ role: 'worker', node: 'air', owner: 'mason', primary: 'primary-mac', backup: 'backup-mac' }));
    expect(deps.call).toHaveBeenCalledWith(expect.objectContaining({ owner: 'mason', primary: 'primary-mac', backup: 'backup-mac' }), 'join', expect.any(Array));
    deps.configure.mockClear(); deps.call.mockClear();
    // Mixed spellings parse identically.
    expect(await cmdNodePool('join', ['--owner', 'mason', '--primary=primary-mac', '--backup', 'backup-mac', '--json'])).toBe(0);
    expect(deps.configure).toHaveBeenCalled();
  });
  it('accepts --flag=value on the other pool verbs', async () => {
    deps.worker.mockResolvedValue({ slots: 2, attempts: [] });
    expect(await cmdNodePool('worker', ['--runner=/reviewed/runner', '--light', '--json'])).toBe(0);
    expect(deps.worker).toHaveBeenCalledWith(config, '/reviewed/runner', true);
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('pool', ['--role=backup', '--node=air', '--owner=mason', '--primary=primary-mac', '--backup=backup-mac', '--json'])).toBe(0);
    expect(deps.configure).toHaveBeenCalledWith(expect.objectContaining({ role: 'backup', node: 'air' }));
  });
  it('names the witness watch as the next step after pool configure', async () => {
    // `pool --role` only writes this Mac's pool identity — primary and backup
    // still owe the SSH approvals and the foreground `phm node watch`
    // heartbeat (docs/AGENT-NETWORK.md). The reply must carry the same
    // `command` envelope every sibling emit has and name that next command,
    // or a first-run operator is left holding a configured pool with no
    // witness and no pointer to the step that starts one.
    expect(await cmdNodePool('pool', ['--role', 'primary', '--node', 'air', '--owner', 'mason', '--primary', 'primary-mac', '--backup', 'backup-mac', '--json'])).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as Record<string, unknown>;
    expect(out).toMatchObject({ command: 'pool', configured: true, role: 'primary', next: 'phm node watch --json' });
    expect(out['approvalSteps']).toHaveLength(2);
  });
  it('still refuses a repeated flag across spellings and a valued --json', async () => {
    const lastError = () => (JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { code: string; message: string } }).error;
    expect(await cmdNodePool('join', ['--owner', 'mason', '--owner=other', '--json'])).toBe(2);
    expect(lastError().message).toContain('Duplicate');
    expect(await cmdNodePool('join', ['--json=true', '--json'])).toBe(2);
    expect(lastError().message).toContain('Invalid node pool flags');
    expect(deps.call).not.toHaveBeenCalled();
  });
  it('shows pool-scoped join help for the --primary= spelling too', async () => {
    expect(await cmdNode(['join', '--primary=primary-mac', '--backup=backup-mac', '--help'])).toBe(0);
    const help = vi.mocked(console.log).mock.calls.at(-1)![0] as string;
    expect(help).toContain('Multi-Mac pool');
    expect(help).toContain('phm node join');
    expect(help).not.toContain('Usage: phm node bootstrap');
  });
  it('refuses a foreign --owner, a bad --node, bad caps and a bad slot bound before dialing', async () => {
    const lastError = () => (JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { message: string } }).error.message;
    expect(await cmdNodePool('join', ['--node', 'air', '--owner', 'other', '--caps', 'codex', '--json'])).toBe(2);
    expect(lastError()).toContain('--owner');
    expect(await cmdNodePool('join', ['--node', 'bad node!', '--caps', 'codex', '--json'])).toBe(2);
    expect(lastError()).toContain('--node');
    expect(await cmdNodePool('join', ['--node', 'air', '--caps', 'Codex', '--json'])).toBe(2);
    expect(lastError()).toContain('--caps');
    expect(await cmdNodePool('join', ['--node', 'air', '--caps', 'codex', '--slots', '65', '--json'])).toBe(2);
    expect(lastError()).toContain('--slots');
    expect(await cmdNodePool('join', ['--node', 'air', '--caps', 'codex', '--slots', 'two', '--json'])).toBe(2);
    expect(lastError()).toContain('--slots');
    expect(deps.call).not.toHaveBeenCalled();
  });
  it('still dials an explicit join whose --owner matches the pool scope or is absent', async () => {
    expect(await cmdNodePool('join', ['--node', 'air', '--caps', 'codex', '--json'])).toBe(0);
    expect(deps.call).toHaveBeenCalledWith(config, 'join', ['--node', 'air', '--caps', 'codex', '--json']);
    deps.call.mockClear();
    // An empty --caps value is an empty caps list pool-side, not a refusal.
    expect(await cmdNodePool('join', ['--node', 'air', '--owner', 'mason', '--caps', '', '--json'])).toBe(0);
    expect(deps.call).toHaveBeenCalledWith(config, 'join', ['--node', 'air', '--owner', 'mason', '--caps', '', '--json']);
  });
  it('preserves a backup role and never resets its witness', async () => {
    deps.read.mockReturnValue({ ...config, role: 'backup' });
    expect(await cmdNodePool('join', ['--json'])).toBe(0);
    expect(deps.configure).not.toHaveBeenCalled();
  });
  it('rejects attempts to silently switch pool identity', async () => {
    expect(await cmdNodePool('join', ['--owner', 'other', '--json'])).toBe(2);
    expect(deps.call).not.toHaveBeenCalled();
  });
  it('derives node identity on first enrollment after proving the route', async () => {
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(0);
    expect(deps.configure).toHaveBeenCalledWith(expect.objectContaining({ role: 'worker', node: expect.stringMatching(/^[a-zA-Z0-9_.-]+$/) }));
  });
  it('folds a spaced hostname the same way a bare join does, keeping .local', async () => {
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'],
      { hostname: () => 'My MacBook Pro.local' })).toBe(0);
    expect(deps.configure).toHaveBeenCalledWith(expect.objectContaining({ node: 'My-MacBook-Pro.local' }));
    expect(deps.call).toHaveBeenCalledWith(expect.objectContaining({ node: 'My-MacBook-Pro.local' }), 'join',
      ['--node', 'My-MacBook-Pro.local', '--caps', 'codex', '--slots', '2']);
  });
  it('refuses a hostname that cannot form a node id before dialing the pool', async () => {
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'],
      { hostname: () => '_hidden' })).toBe(2);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { message: string } };
    expect(out.error.message).toContain('hostname cannot form a node id');
    expect(deps.call).not.toHaveBeenCalled();
    expect(deps.configure).not.toHaveBeenCalled();
  });
  it('rejects incomplete identity and ignored role flags before contacting SSH', async () => {
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--json'])).toBe(2);
    expect(await cmdNodePool('join', ['--role', 'primary', '--json'])).toBe(2);
    expect(deps.call).not.toHaveBeenCalled();
  });
  it('names which pool identity flag failed instead of one generic refusal', async () => {
    deps.read.mockReturnValue(null);
    const lastError = () => (JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { message: string } }).error.message;
    // First enrollment missing --owner names the flag and what it is for.
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--json'])).toBe(2);
    expect(lastError()).toContain('--owner');
    // One SSH alias for both pool hosts is its own refusal.
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'primary-mac', '--owner', 'mason', '--json'])).toBe(2);
    expect(lastError()).toContain('--primary and --backup');
    // A malformed --node on join names the flag.
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--node', 'bad node!', '--json'])).toBe(2);
    expect(lastError()).toContain('--node');
    // Pool setup has no hostname default: a missing --node is named as missing.
    expect(await cmdNodePool('pool', ['--role', 'primary', '--owner', 'mason', '--primary', 'primary-mac', '--backup', 'backup-mac', '--json'])).toBe(2);
    expect(lastError()).toContain('--node');
    // A missing pool alias names its own flag, like --owner and --node do.
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--owner', 'mason', '--json'])).toBe(2);
    expect(lastError()).toContain('Add --backup <alias>');
    expect(await cmdNodePool('pool', ['--role', 'primary', '--node', 'air', '--owner', 'mason', '--json'])).toBe(2);
    expect(lastError()).toContain('Add --primary <alias> and --backup <alias>');
    // A malformed alias names the flag it arrived on.
    expect(await cmdNodePool('join', ['--primary', 'bad host!', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(2);
    expect(lastError()).toContain('--primary is not a valid SSH config alias');
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'bad host!', '--owner', 'mason', '--json'])).toBe(2);
    expect(lastError()).toContain('--backup is not a valid SSH config alias');
    expect(deps.call).not.toHaveBeenCalled();
    expect(deps.configure).not.toHaveBeenCalled();
  });
  it('names the flag a repeat join tried to change', async () => {
    expect(await cmdNodePool('join', ['--owner', 'other', '--json'])).toBe(2);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as { error: { message: string } };
    expect(out.error.message).toContain('--owner');
    expect(deps.call).not.toHaveBeenCalled();
  });
  it('never configures a failed registration', async () => {
    deps.read.mockReturnValue(null);
    deps.call.mockImplementation(() => { throw new Error('offline'); });
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(1);
    expect(deps.configure).not.toHaveBeenCalled();
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: false, approvalSteps: [expect.stringContaining('ssh-copy-id primary-mac'), expect.stringContaining('ssh-copy-id backup-mac')] });
    expect(out.approvalSteps[0]).toContain('phm on the SSH PATH');
  });
  it('refuses repeat join while this node id holds a live pool session', async () => {
    deps.call.mockImplementation((_config, verb) => verb === 'status'
      ? { demoted: false, result: { nodes: [{ nodeId: 'air', live: true }, { nodeId: 'other', live: true }] } }
      : { demoted: false, result: { session: 3 } });
    expect(await cmdNodePool('join', ['--json'])).toBe(1);
    expect(deps.call.mock.calls.some(c => c[1] === 'join')).toBe(false);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ command: 'join', registered: false, error: { code: 'node-live' } });
    expect(out.error.fix).toContain('phm node status --json');
  });
  it('joins when only a different node id holds a live session', async () => {
    deps.call.mockImplementation((_config, verb) => verb === 'status'
      ? { demoted: false, result: { nodes: [{ nodeId: 'other', live: true }] } }
      : { demoted: false, result: verb === 'join' ? { session: 3 } : { left: true } });
    expect(await cmdNodePool('join', ['--json'])).toBe(0);
    expect(deps.call).toHaveBeenCalledWith(config, 'join', ['--node', 'air', '--caps', 'codex', '--slots', '2']);
  });
  it('falls through to the join attempt when the status pre-check cannot reach the pool', async () => {
    deps.call.mockImplementation((_config, verb) => {
      if (verb === 'status') throw new Error('offline');
      return { demoted: false, result: verb === 'join' ? { session: 3 } : { left: true } };
    });
    expect(await cmdNodePool('join', ['--json'])).toBe(0);
    expect(deps.call).toHaveBeenCalledWith(config, 'join', ['--node', 'air', '--caps', 'codex', '--slots', '2']);
  });
  it('reports a held registration without approval steps when the pool answers without a session', async () => {
    deps.read.mockReturnValue(null);
    deps.call.mockImplementation((_config, verb) => verb === 'status'
      ? { demoted: false, result: { nodes: [] } }
      : { demoted: false, result: {} });
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(1);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: false, error: { code: 'held' } });
    expect(out.approvalSteps).toBeUndefined();
    expect(deps.configure).not.toHaveBeenCalled();
  });
  it('names the active witness and its remedy when a standby holds the join at the custody layer', async () => {
    // A demoted reply is not the "live session / witness moved" case: the
    // standby witness answered because the pool's active witness did not
    // field the request — usually unreachable over SSH while the standby
    // still counts it live. The held error must name which witness holds
    // authority and point at restoring it (or waiting out the custody
    // timeout), not send the operator to check live sessions.
    deps.read.mockReturnValue(null);
    deps.call.mockImplementation((_config, verb) => verb === 'status'
      ? { demoted: false, result: { nodes: [] } }
      : { schemaVersion: 1, active: 'primary', epoch: 4, demoted: true, result: { held: 'inactive-runner' } });
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(1);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]) as
      { registered: boolean; error: { code: string; message: string; fix: string } };
    expect(out).toMatchObject({ registered: false, error: { code: 'held' } });
    expect(out.error.message).toContain("'primary'");
    expect(out.error.message).toContain('custody');
    expect(out.error.fix).toContain('primary witness is reachable');
    expect(out.error.fix).toContain('phm node watch --json');
    expect(out.error.fix).not.toContain('phm node status --json');
    expect(deps.configure).not.toHaveBeenCalled();
  });
  it('still enrolls when releasing the probe session fails, and says so', async () => {
    deps.call.mockImplementation((_config, verb) => {
      if (verb === 'leave') throw new Error('offline');
      return { demoted: false, result: verb === 'join' ? { session: 3 } : { nodes: [] } };
    });
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, session: 3 });
    expect(out.note).toContain('expires within about 30 seconds');
    expect(out.note).not.toContain('--caps');
  });
  it('reports a local config write failure after remote registration succeeded', async () => {
    deps.read.mockReturnValue(null);
    deps.configure.mockImplementation(() => { throw new Error('EACCES'); });
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'])).toBe(1);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, configured: false, error: { code: 'error' } });
  });
  it('names why a registered join is not ready when no sign-in lanes were detected', async () => {
    deps.lanes.mockReturnValue([]);
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: false, lanes: [] });
    expect(out.note).toContain('no capabilities');
    expect(out.note).toContain('phm node join --json');
  });
  it('names installed community CLIs and the explicit --caps join when no lanes were detected', async () => {
    // A member whose only agent tools are community harnesses (aider, gemini,
    // ...) still has a way onto the pool: an explicit join advertises exactly
    // the caps it names. The enrollment reply names the installed CLIs — the
    // same installedClis field the standalone join reports — and the note
    // prints that join instead of leaving provider sign-in as the only fix.
    deps.lanes.mockReturnValue([]);
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => ['aider', 'gemini'] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: false, lanes: [], installedClis: ['aider', 'gemini'] });
    expect(out.note).toContain('aider, gemini');
    expect(out.note).toContain('phm node join --node air --caps aider,gemini --slots 2 --json');
    expect(out.note).toContain('phm node join --json');
  });
  it('still names the generic --caps path when no community CLI is installed', async () => {
    deps.lanes.mockReturnValue([]);
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: false });
    expect(out.installedClis).toBeUndefined();
    expect(out.note).toContain('phm node join --node air --caps <cap[,cap]> --slots 2 --json');
  });
  it('reports capsHint and the explicit re-join note on a ready join with installed CLIs', async () => {
    // A ready join still leaves installed community CLIs unadvertised: the
    // reply carries the standalone join's capsHint field — here the full
    // probed lane set plus the CLIs, since the pool-side join takes --caps
    // verbatim — and a note naming the explicit re-join that adds them.
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => ['goose'] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: true, installedClis: ['goose'], capsHint: 'codex,goose' });
    expect(out.note).toContain('goose');
    expect(out.note).toContain('phm node join --node air --caps codex,goose --slots 2 --json');
  });
  it('keeps every probed lane, local-model caps included, in the pool capsHint', async () => {
    // Unlike the standalone capsHint — which carries only sign-in lanes
    // because local-model and version caps re-derive at join — the pool
    // hint must name the probed omlx caps too: --caps replaces the whole
    // advertisement pool-side, so omitting them would drop the lanes.
    deps.lanes.mockReturnValue(['codex', 'omlx-qwen']);
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => ['aider'] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: true, capsHint: 'aider,codex,omlx-qwen' });
    expect(out.note).toContain('--caps aider,codex,omlx-qwen');
  });
  it('carries capsHint on an empty-lanes join without a second explicit-join note', async () => {
    // With no probed lanes the readiness note already prints the explicit
    // join; capsHint still rides the reply for --json consumers, and the
    // caps note stays quiet so the same command is not printed twice.
    deps.lanes.mockReturnValue([]);
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => ['aider', 'gemini'] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: false, capsHint: 'aider,gemini' });
    expect(out.note).toContain('phm node join --node air --caps aider,gemini --slots 2 --json');
    expect(out.note.match(/phm node join --node/g)).toHaveLength(1);
  });
  it('stays quiet on a ready join when no community CLI is installed', async () => {
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: true });
    expect(out.capsHint).toBeUndefined();
    expect(out.note).toBeUndefined();
  });
  it('names the capacity hold keeping a registered join from taking work', async () => {
    deps.capacity.mockReturnValue({ slots: 0, held: 'memory-pressure' });
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out).toMatchObject({ registered: true, ready: false });
    expect(out.note).toContain('memory pressure');
    expect(out.note).toContain('phm node measure');
  });
  it('keeps a ready join quiet and still warns when the probe release fails', async () => {
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const ready = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(ready).toMatchObject({ registered: true, ready: true });
    expect(ready.note).toBeUndefined();
    deps.call.mockImplementation((_config, verb) => {
      if (verb === 'leave') throw new Error('offline');
      return { demoted: false, result: verb === 'join' ? { session: 3 } : { nodes: [] } };
    });
    deps.lanes.mockReturnValue([]);
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const both = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(both.note).toContain('node-already-live once');
    expect(both.note).toContain('no capabilities');
  });
  it('names the reviewed-runner recipe on first enrollment and on a runner-less worker call', async () => {
    // `next` prints a placeholder --runner path; first enrollment is the
    // moment the runner question exists, so the note names the recipe doc
    // instead of leaving the command unrunnable for a new contributor.
    deps.read.mockReturnValue(null);
    expect(await cmdNodePool('join', ['--primary', 'primary-mac', '--backup', 'backup-mac', '--owner', 'mason', '--json'], { installedClis: () => [] })).toBe(0);
    const first = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(first).toMatchObject({ registered: true });
    expect(first.note).toContain('docs/NODES.md');
    expect(first.note).toContain('--runner');
    // A repeat join on a configured Mac does not repeat the setup note. The
    // installed-CLI probe is pinned empty so a developer machine's real CLIs
    // cannot add the caps note this assertion does not cover.
    deps.read.mockReturnValue(config);
    expect(await cmdNodePool('join', ['--json'], { installedClis: () => [] })).toBe(0);
    const again = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(again).toMatchObject({ registered: true, ready: true });
    expect(again.note).toBeUndefined();
    // The worker refusal names the same recipe rather than the bare flag.
    expect(await cmdNodePool('worker', ['--json'])).toBe(2);
    const out = JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0]);
    expect(out.error.code).toBe('usage');
    expect(out.error.message).toContain('--runner');
    expect(out.error.message).toContain('docs/NODES.md');
  });
});
