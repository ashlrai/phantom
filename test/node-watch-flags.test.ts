import { describe, expect, it } from 'vitest';
import {
  NODE_WATCH_DEFAULT_SECONDS, NODE_WATCH_MAX_SECONDS, NODE_WATCH_MIN_SECONDS,
  hasNodeWatchFlag, parseNodeWatchFlags, runNodeWatchLoop, type NodeWatchFlags,
} from '../src/cli/node-watch.js';

describe('hasNodeWatchFlag', () => {
  it('routes both watch spellings and the interval flag to the watch parser', () => {
    for (const args of [['--watch'], ['--watch=1'], ['--every', '5'], ['--every=5'], ['x', '--json', '--watch']]) {
      expect(hasNodeWatchFlag(args)).toBe(true);
    }
  });
  it('leaves ordinary verb arguments alone', () => {
    expect(hasNodeWatchFlag([])).toBe(false);
    expect(hasNodeWatchFlag(['--json', 'node-1', '--watcher'])).toBe(false);
  });
});

describe('parseNodeWatchFlags', () => {
  it('strips the watch flags, passes everything else through verbatim and uses the default interval', () => {
    expect(parseNodeWatchFlags(['--json', '--watch', 'node-1'])).toEqual({
      base: ['--json', 'node-1'], everyMs: NODE_WATCH_DEFAULT_SECONDS * 1000, everySeconds: NODE_WATCH_DEFAULT_SECONDS,
    });
  });
  it('accepts --every as a separate value or inline, including fractions', () => {
    expect(parseNodeWatchFlags(['--watch', '--every', '5'])).toMatchObject({ base: [], everyMs: 5000, everySeconds: 5 });
    expect(parseNodeWatchFlags(['--every=2.5', '--watch'])).toMatchObject({ everyMs: 2500, everySeconds: 2.5 });
  });
  it('accepts both interval bounds and refuses anything outside them', () => {
    expect(parseNodeWatchFlags(['--watch', '--every', String(NODE_WATCH_MIN_SECONDS)])).toMatchObject({ everySeconds: NODE_WATCH_MIN_SECONDS });
    expect(parseNodeWatchFlags(['--watch', '--every', String(NODE_WATCH_MAX_SECONDS)])).toMatchObject({ everySeconds: NODE_WATCH_MAX_SECONDS });
    for (const bad of ['0', '0.5', '26', '-3', '1e1', 'abc', '', '5s', '.5']) {
      expect(parseNodeWatchFlags(['--watch', '--every', bad]), bad).toEqual({
        error: `--every must be a number of seconds at least ${NODE_WATCH_MIN_SECONDS} and at most ${NODE_WATCH_MAX_SECONDS}.`,
      });
    }
  });
  it('names the missing value when --every is last or followed by a flag', () => {
    const error = { error: '--every needs a number of seconds.' };
    expect(parseNodeWatchFlags(['--watch', '--every'])).toEqual(error);
    expect(parseNodeWatchFlags(['--every', '--watch'])).toEqual(error);
  });
  it('refuses doubled and valued switches', () => {
    expect(parseNodeWatchFlags(['--watch', '--watch'])).toEqual({ error: '--watch was given more than once.' });
    expect(parseNodeWatchFlags(['--watch=true'])).toEqual({ error: '--watch takes no value; pass it on its own.' });
    expect(parseNodeWatchFlags(['--watch', '--every', '2', '--every=3'])).toEqual({ error: '--every was given more than once.' });
  });
  it('says --every needs --watch instead of reporting the documented flag unknown', () => {
    const result = parseNodeWatchFlags(['--every', '5']);
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toContain('--watch');
  });
});

function flags(base: string[] = [], everySeconds = 5): NodeWatchFlags {
  return { base, everyMs: everySeconds * 1000, everySeconds };
}

describe('runNodeWatchLoop', () => {
  it('repeats the pass on the interval until the stop signal, then prints the stop text and exits 0', async () => {
    const ac = new AbortController();
    const logs: string[] = [];
    const sleeps: number[] = [];
    const seen: string[][] = [];
    const code = await runNodeWatchLoop({
      command: 'beat', flags: flags(['node-1']), stoppedText: 'Stopped watching.', signal: ac.signal,
      run: async args => { seen.push(args); return 0; },
      sleep: async ms => { sleeps.push(ms); if (sleeps.length === 3) ac.abort(); },
      log: line => logs.push(line),
    });
    expect(code).toBe(0);
    expect(seen).toEqual([['node-1'], ['node-1'], ['node-1']]);
    expect(sleeps).toEqual([5000, 5000, 5000]);
    expect(logs).toEqual(['Stopped watching.']);
  });

  it('emits a JSON stop envelope when --json is among the verb arguments', async () => {
    const ac = new AbortController();
    const logs: string[] = [];
    await runNodeWatchLoop({
      command: 'renew', flags: flags(['--json'], 7), stoppedText: 'ignored', signal: ac.signal,
      run: async () => 0, sleep: async () => ac.abort(), log: line => logs.push(line),
    });
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({ schemaVersion: 1, command: 'renew', watch: { stopped: 'signal', everySeconds: 7 } });
  });

  it('does not run a pass when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    let runs = 0;
    const code = await runNodeWatchLoop({
      command: 'beat', flags: flags(), stoppedText: 'bye', signal: ac.signal,
      run: async () => { runs++; return 0; }, log: () => undefined,
    });
    expect(code).toBe(0);
    expect(runs).toBe(0);
  });

  it('ends with the verb exit code on the first failing pass, without a stop line or another sleep', async () => {
    const logs: string[] = [];
    let sleeps = 0;
    const codes = [0, 3];
    const code = await runNodeWatchLoop({
      command: 'beat', flags: flags(), stoppedText: 'bye', signal: new AbortController().signal,
      run: async () => codes.shift()!, sleep: async () => { sleeps++; }, log: line => logs.push(line),
    });
    expect(code).toBe(3);
    expect(sleeps).toBe(1);
    expect(logs).toEqual([]);
  });

  it('keeps watching when recover handles the failure, and returns the code when it does not', async () => {
    const ac = new AbortController();
    const codes = [4, 0];
    const recovered: number[] = [];
    let passes = 0;
    const code = await runNodeWatchLoop({
      command: 'beat', flags: flags(), stoppedText: 'bye', signal: ac.signal,
      run: async () => { passes++; return codes.shift() ?? 0; },
      recover: async failed => { recovered.push(failed); return true; },
      sleep: async () => { if (passes === 3) ac.abort(); }, log: () => undefined,
    });
    expect(code).toBe(0);
    expect(recovered).toEqual([4]);

    const refused = await runNodeWatchLoop({
      command: 'beat', flags: flags(), stoppedText: 'bye', signal: new AbortController().signal,
      run: async () => 9, recover: async () => false, sleep: async () => undefined, log: () => undefined,
    });
    expect(refused).toBe(9);
  });

  it('builds each pass from argsFor and never consults recover for a passing exit', async () => {
    const ac = new AbortController();
    const seen: string[][] = [];
    let recoverCalls = 0;
    let n = 0;
    await runNodeWatchLoop({
      command: 'beat', flags: flags(['a']), stoppedText: 'bye', signal: ac.signal,
      argsFor: base => [...base, `pass-${++n}`],
      run: async args => { seen.push(args); return 0; },
      recover: async () => { recoverCalls++; return true; },
      sleep: async () => { if (n === 2) ac.abort(); }, log: () => undefined,
    });
    expect(seen).toEqual([['a', 'pass-1'], ['a', 'pass-2']]);
    expect(recoverCalls).toBe(0);
  });

  it('stops promptly on SIGINT from the real timer when no signal is injected, and removes its handlers', async () => {
    const before = process.listenerCount('SIGINT');
    const beforeTerm = process.listenerCount('SIGTERM');
    const logs: string[] = [];
    const done = runNodeWatchLoop({
      command: 'beat', flags: flags([], 25), stoppedText: 'Stopped watching.',
      run: async () => 0, log: line => logs.push(line),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(process.listenerCount('SIGINT')).toBe(before + 1);
    process.emit('SIGINT');
    expect(await done).toBe(0);
    expect(logs).toEqual(['Stopped watching.']);
    expect(process.listenerCount('SIGINT')).toBe(before);
    expect(process.listenerCount('SIGTERM')).toBe(beforeTerm);
  });
});
