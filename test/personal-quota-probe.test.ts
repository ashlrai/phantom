/**
 * probePersonalQuota — the one bounded `codex app-server` read behind
 * `phm resource personal-usage` and `phm resource stale`. The child process is
 * replaced by an in-memory JSON-RPC peer (no real codex, no network, no real
 * HOME), so these pin the public contract on every platform: the exact
 * handshake, the validated usage shape, and that every malformed, hostile or
 * failed exchange collapses to one generic error with no provider detail.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Req = { id?: number; method: string; params?: unknown };
type Server = (req: Req, child: FakeChild) => void;

const spawnState = vi.hoisted(() => ({
  calls: [] as { cmd: string; args: string[]; opts: Record<string, unknown> }[],
  server: null as unknown as (req: { id?: number; method: string }, child: unknown) => void,
  last: null as unknown,
  emitError: false,
}));

class FakeChild extends EventEmitter {
  readonly requests: Req[] = [];
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killedWith: string | null = null;
  private closed = false;
  readonly stdin: Writable;
  exitCode = 0;

  constructor(private readonly server: Server) {
    super();
    let buffered = '';
    this.stdin = new Writable({
      write: (chunk: Buffer, _enc, cb) => {
        buffered += chunk.toString('utf8');
        let nl: number;
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const req = JSON.parse(buffered.slice(0, nl)) as Req;
          buffered = buffered.slice(nl + 1);
          this.requests.push(req);
          this.server(req, this);
        }
        cb();
      },
      final: (cb) => { cb(); this.close(this.exitCode, null); },
    });
  }

  reply(value: unknown): void { this.stdout.write(JSON.stringify(value) + '\n'); }
  raw(text: string): void { this.stdout.write(text); }
  kill(signal: string): boolean {
    this.killedWith = signal;
    this.close(null, signal);
    return true;
  }
  close(code: number | null, signal: string | null): void {
    if (this.closed) return;
    this.closed = true;
    // Let queued stdout chunks drain to the reader before 'close', as a real pipe does.
    setImmediate(() => this.emit('close', code, signal));
  }
}

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (cmd: string, args: string[], opts: Record<string, unknown>) => {
    spawnState.calls.push({ cmd, args, opts });
    const child = new FakeChild(spawnState.server as Server);
    spawnState.last = child;
    if (spawnState.emitError) setImmediate(() => child.emit('error', Object.assign(new Error('spawn codex ENOENT /secret/path'), { code: 'ENOENT' })));
    return child;
  },
}));

const { probePersonalQuota } = await import('../src/core/fleet/personal-quota-probe.js');

const GENERIC = 'Personal quota refresh unavailable';
let home: string;
const future = (): number => Math.floor(Date.now() / 1000) + 3600;

/** A well-behaved codex app-server answering with `payload` for the rate-limit read. */
const honest = (payload: () => unknown, initResult: () => unknown = () => ({ codexHome: home, userAgent: 'x' })): Server =>
  (req, child) => {
    if (req.id === 1 && req.method === 'initialize') child.reply({ id: 1, result: initResult() });
    else if (req.id === 2 && req.method === 'account/rateLimits/read') child.reply({ id: 2, result: payload() });
  };

const bucket = (over: Record<string, unknown> = {}) => ({
  limitId: 'codex',
  primary: { usedPercent: 42.5, resetsAt: future(), windowDurationMins: 300 },
  secondary: null,
  ...over,
});

const child = (): FakeChild => spawnState.last as FakeChild;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'phm-personal-quota-')));
  spawnState.calls.length = 0;
  spawnState.last = null;
  spawnState.emitError = false;
  spawnState.server = honest(() => ({ rateLimits: bucket() })) as never;
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

describe('probePersonalQuota — handshake and result', () => {
  it('runs one initialize → initialized → rateLimits/read exchange in a minimal environment', async () => {
    const usage = await probePersonalQuota(home);
    expect(spawnState.calls).toHaveLength(1);
    const { cmd, args, opts } = spawnState.calls[0]!;
    expect(cmd).toBe('codex');
    expect(args).toEqual(['app-server', '--stdio', '-c', 'analytics.enabled=false']);
    expect(opts).toMatchObject({ cwd: home, shell: false });
    // Only the four allowlisted variables reach the child: no inherited credentials.
    expect(Object.keys(opts.env as object).sort()).toEqual(['CODEX_HOME', 'HOME', 'LANG', 'PATH']);
    expect(opts.env).toMatchObject({ HOME: home, CODEX_HOME: home, LANG: 'C.UTF-8' });
    expect(child().requests.map(r => r.method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read']);
    expect(child().requests.map(r => r.id)).toEqual([1, undefined, 2]);

    expect(usage).toMatchObject({
      accountId: 'codex-personal', slot: 'secondary',
      primary: { usedPercent: 42.5, windowMinutes: 300 }, secondary: null,
      rateLimitReachedType: null, spendControlReached: null, individualLimit: null,
      planType: null, limitId: null, limitName: null, model: null, credits: null,
    });
    expect(Number.isFinite(Date.parse(usage.observedAt!))).toBe(true);
    expect(child().killedWith).toBeNull();
  });

  it('prefers the codex entry of rateLimitsByLimitId and never echoes extra provider fields', async () => {
    const reset = future();
    spawnState.server = honest(() => ({
      rateLimits: bucket({ primary: { usedPercent: 1, resetsAt: reset } }),
      rateLimitsByLimitId: {
        codex: bucket({ primary: null, secondary: { usedPercent: 99, resetsAt: reset }, email: 'leak@example.invalid' }),
      },
      accountEmail: 'leak@example.invalid',
    })) as never;
    const usage = await probePersonalQuota(home);
    expect(usage.primary).toBeNull();
    expect(usage.secondary).toEqual({ usedPercent: 99, resetsAt: reset, windowMinutes: null });
    expect(JSON.stringify(usage)).not.toContain('leak@');
  });

  it('reports ordinaryUsageAllowed:false as rate_limit_reached and carries the individual limit', async () => {
    const reset = future();
    spawnState.server = honest(() => ({
      ordinaryUsageAllowed: false,
      rateLimits: bucket({ spendControlReached: true, individualLimit: { remainingPercent: 12, resetsAt: reset } }),
    })) as never;
    const usage = await probePersonalQuota(home);
    expect(usage.rateLimitReachedType).toBe('rate_limit_reached');
    expect(usage.spendControlReached).toBe(true);
    expect(usage.individualLimit).toEqual({ remainingPercent: 12, resetsAt: reset });
  });

  it('keeps a known rateLimitReachedType verbatim and ignores unrelated notifications', async () => {
    spawnState.server = ((req, c) => {
      if (req.id === 1) { c.reply({ method: 'session/notice', params: {} }); c.reply({ id: 1, result: { codexHome: home } }); }
      else if (req.id === 2) c.reply({ id: 2, result: { rateLimits: bucket({ rateLimitReachedType: 'workspace_member_credits_depleted' }) } });
    }) as Server as never;
    expect((await probePersonalQuota(home)).rateLimitReachedType).toBe('workspace_member_credits_depleted');
  });
});

describe('probePersonalQuota — refuses unsafe homes before spawning', () => {
  it.each([
    ['a relative path', () => 'relative/home'],
    ['a padded path', () => ` ${home}`],
    ['a control character', () => `${home}\u0007`],
    ['a .codex component', () => join(home, '.codex')],
    // Built by hand: path.join would normalize the `..` away.
    ['a .. component', () => `${home}${sep}..${sep}${basename(home)}`],
    ['the filesystem root', () => (process.platform === 'win32' ? 'C:\\' : '/')],
    ['a path that does not exist (no raw ENOENT or path escapes)', () => join(home, 'missing')],
  ])('rejects %s', async (_label, value) => {
    const err = await probePersonalQuota(value()).then(() => null, (e: unknown) => e as Error);
    expect(err?.message).toBe(GENERIC);
    expect(spawnState.calls).toHaveLength(0);
  });

  it('rejects a home that is a file, not a directory', async () => {
    const file = join(home, 'file');
    writeFileSync(file, 'x');
    await expect(probePersonalQuota(file)).rejects.toThrow(GENERIC);
    expect(spawnState.calls).toHaveLength(0);
  });

  it('accepts a nested directory and answers with its canonical path', async () => {
    const nested = join(home, 'nested');
    mkdirSync(nested);
    spawnState.server = honest(() => ({ rateLimits: bucket() }), () => ({ codexHome: nested })) as never;
    await expect(probePersonalQuota(nested)).resolves.toMatchObject({ accountId: 'codex-personal' });
    expect(spawnState.calls[0]!.opts.cwd).toBe(nested);
  });
});

describe('probePersonalQuota — every bad exchange is one generic failure', () => {
  const rejects = async (server: Server): Promise<void> => {
    spawnState.server = server as never;
    const err = await probePersonalQuota(home).then(() => null, (e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toBe(GENERIC);
  };

  it('a different codexHome in the initialize answer (wrong account root)', async () => {
    await rejects(honest(() => ({ rateLimits: bucket() }), () => ({ codexHome: join(home, 'other') })));
    expect(child().killedWith).toBe('SIGKILL');
    expect(child().requests.map(r => r.method)).toEqual(['initialize']);
  });

  it('a JSON-RPC error response', async () => {
    await rejects((req, c) => { if (req.id === 1) c.reply({ id: 1, error: { message: 'token /secret/x expired' } }); });
  });

  it('a server-to-client request (approval prompt) or account/updated notification', async () => {
    await rejects((req, c) => { if (req.id === 1) c.reply({ id: 9, method: 'applyPatchApproval', params: {} }); });
    await rejects((req, c) => { if (req.id === 1) c.reply({ method: 'account/updated', params: {} }); });
  });

  it('an answer with the wrong id, a non-object line or invalid JSON', async () => {
    await rejects((req, c) => { if (req.id === 1) c.reply({ id: 2, result: { codexHome: home } }); });
    await rejects((req, c) => { if (req.id === 1) c.reply([1, 2]); });
    await rejects((req, c) => { if (req.id === 1) c.raw('{not json\n'); });
  });

  it.each([
    ['usedPercent above 100', () => bucket({ primary: { usedPercent: 101, resetsAt: future() } })],
    ['a reset already in the past', () => bucket({ primary: { usedPercent: 5, resetsAt: 1 } })],
    ['a non-integer window', () => bucket({ primary: { usedPercent: 5, resetsAt: future(), windowDurationMins: 1.5 } })],
    ['no window at all', () => bucket({ primary: null, secondary: null })],
    ['a different limit id', () => bucket({ limitId: 'other' })],
    ['an unknown rateLimitReachedType', () => bucket({ rateLimitReachedType: 'made_up' })],
    ['a non-boolean spendControlReached', () => bucket({ spendControlReached: 'yes' })],
    ['an individual limit out of range', () => bucket({ individualLimit: { remainingPercent: -1 } })],
  ])('a rate-limit payload with %s', async (_label, make) => {
    await rejects(honest(() => ({ rateLimits: make() })));
  });

  it('trailing output after the answer, or a non-zero exit', async () => {
    await rejects((req, c) => {
      if (req.id === 1) c.reply({ id: 1, result: { codexHome: home } });
      else if (req.id === 2) { c.reply({ id: 2, result: { rateLimits: bucket() } }); c.raw('partial'); }
    });
    await rejects((req, c) => {
      c.exitCode = 3;
      honest(() => ({ rateLimits: bucket() }))(req, c);
    });
  });

  it('output beyond the 256 KiB bound', async () => {
    await rejects((req, c) => { if (req.id === 1) c.stderr.write(Buffer.alloc(300 * 1024, 0x61)); });
    expect(child().killedWith).toBe('SIGKILL');
  });

  it('a spawn failure never leaks the native error', async () => {
    spawnState.emitError = true;
    await rejects(() => {});
  });

  it('a peer that never answers is killed after the 8 s bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    spawnState.server = (() => {}) as never;
    const pending = probePersonalQuota(home).then(() => null, (e: unknown) => e as Error);
    while (spawnState.calls.length === 0) await new Promise(r => setImmediate(r));
    vi.advanceTimersByTime(7_999);
    expect(child().killedWith).toBeNull();
    vi.advanceTimersByTime(1);
    expect((await pending)?.message).toBe(GENERIC);
    expect(child().killedWith).toBe('SIGKILL');
  });
});
