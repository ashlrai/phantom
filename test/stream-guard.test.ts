import { describe, expect, it } from 'vitest';

import { dispatchStreamedSteps, StreamGuard, type StreamDelta } from '../src/core/vision/stream-guard.js';

const d = (text: string, offset: number, attempt = 0): StreamDelta => ({ text, offset, attempt });

describe('StreamGuard', () => {
  it('releases each complete line once, holding the partial tail', () => {
    const g = new StreamGuard();
    expect(g.push(d('step one\nstep t', 0)).lines).toEqual(['step one']);
    expect(g.push(d('wo\nstep three', 15)).lines).toEqual(['step two']);
    expect(g.finish().lines).toEqual(['step three']);
    expect(g.released).toBe(3);
  });

  it('drops a repeated chunk and an overlapping resend', () => {
    const g = new StreamGuard();
    expect(g.push(d('a\nb\n', 0)).lines).toEqual(['a', 'b']);
    expect(g.push(d('a\nb\n', 0)).lines).toEqual([]);
    expect(g.push(d('b\nc\n', 2)).lines).toEqual(['c']);
    expect(g.halted).toBeNull();
  });

  it('waits for a gap before releasing an out-of-order chunk', () => {
    const g = new StreamGuard();
    expect(g.push(d('c\n', 4)).lines).toEqual([]);
    expect(g.push(d('b\n', 2)).lines).toEqual([]);
    expect(g.push(d('a\n', 0)).lines).toEqual(['a', 'b', 'c']);
  });

  it('replays a reconnect without re-running steps that already ran', () => {
    const g = new StreamGuard();
    expect(g.push(d('click 10 20\ntype hi\npre', 0, 0)).lines).toEqual(['click 10 20', 'type hi']);
    expect(g.push(d('click 10 20\n', 0, 1)).lines).toEqual([]);
    expect(g.push(d('type hi\npress enter\n', 12, 1)).lines).toEqual(['press enter']);
    expect(g.push(d('stale\n', 99, 0)).lines).toEqual([]);
  });

  it('halts when a retry diverges from a step that already ran', () => {
    const g = new StreamGuard();
    g.push(d('merge #1\nmerge #2\n', 0, 0));
    expect(g.push(d('merge #1\nclose #2\n', 0, 1))).toEqual({ lines: [], halted: 'diverged' });
    expect(g.push(d('anything\n', 0, 2))).toEqual({ lines: [], halted: 'diverged' });
    expect(g.finish().halted).toBe('diverged');
  });

  it('halts when a same-attempt resend disagrees with held text', () => {
    const g = new StreamGuard();
    g.push(d('abc', 0));
    expect(g.push(d('xbc', 0)).halted).toBe('diverged');
  });

  it('halts on invalid deltas and overflow', () => {
    expect(new StreamGuard().push(d('x', -1)).halted).toBe('invalid');
    expect(new StreamGuard().push({ text: 'x', offset: 0, attempt: 0.5 }).halted).toBe('invalid');
    expect(new StreamGuard(8).push(d('123456789', 0)).halted).toBe('overflow');
    const g = new StreamGuard(1000, 2);
    g.push(d('x', 10)); g.push(d('y', 20));
    expect(g.push(d('z', 30)).halted).toBe('overflow');
  });

  it('skips blank lines and strips CR', () => {
    expect(new StreamGuard().push(d('a\r\n\n  \nb\n', 0)).lines).toEqual(['a', 'b']);
  });
});

async function* chunks(items: (StreamDelta | string)[], gate?: { started: Promise<void> }): AsyncGenerator<StreamDelta | string> {
  for (let i = 0; i < items.length; i++) {
    if (i === 1 && gate) await gate.started;
    yield items[i]!;
  }
}

describe('dispatchStreamedSteps', () => {
  it('starts the first step before later lines arrive', async () => {
    let resolveStarted!: () => void;
    const started = new Promise<void>(r => { resolveStarted = r; });
    const order: string[] = [];
    const result = await dispatchStreamedSteps(chunks(['one\n', 'two\nthree'], { started }), (line) => {
      order.push(line);
      if (line === 'one') resolveStarted();
    });
    expect(result).toEqual({ status: 'complete', executed: ['one', 'two', 'three'] });
    expect(order).toEqual(['one', 'two', 'three']);
  });

  it('never runs a step twice across duplicate chunks and a reconnect', async () => {
    const runs: string[] = [];
    const result = await dispatchStreamedSteps(chunks([d('a\nb\n', 0), d('a\nb\n', 0), d('a\n', 0, 1), d('b\nc\n', 2, 1)]), (l) => { runs.push(l); });
    expect(result.status).toBe('complete');
    expect(runs).toEqual(['a', 'b', 'c']);
  });

  it('stops on divergence and runs nothing from the diverged plan', async () => {
    const runs: string[] = [];
    let closed = false;
    async function* s() {
      try { yield d('a\nb\n', 0); yield d('a\nX\n', 0, 1); yield d('more\n', 4, 1); } finally { closed = true; }
    }
    const result = await dispatchStreamedSteps(s(), (l) => { runs.push(l); });
    expect(result.status).toBe('diverged');
    expect(runs).toEqual(['a', 'b']);
    expect(closed).toBe(true);
  });

  it('stops after an executor failure without running later steps', async () => {
    const runs: string[] = [];
    const result = await dispatchStreamedSteps(chunks(['a\nb\nc\n']), (l) => { if (l === 'b') throw new Error('boom'); runs.push(l); });
    expect(result).toMatchObject({ status: 'failed', failedLine: 'b', error: 'boom', executed: ['a'] });
    expect(runs).toEqual(['a']);
  });

  it('honors an abort signal', async () => {
    const ac = new AbortController();
    const runs: string[] = [];
    const result = await dispatchStreamedSteps(chunks(['a\nb\n', 'c\n']), (l) => { runs.push(l); if (l === 'a') ac.abort(); }, { signal: ac.signal });
    expect(result.status).toBe('aborted');
    expect(runs).toEqual(['a']);
    const pre = new AbortController(); pre.abort();
    expect((await dispatchStreamedSteps(chunks(['x\n']), () => { throw new Error('never'); }, { signal: pre.signal })).status).toBe('aborted');
  });

  it('reports a stream error as failed', async () => {
    async function* bad() { yield 'a\n'; throw new Error('socket closed'); }
    const result = await dispatchStreamedSteps(bad(), () => {});
    expect(result.status).toBe('failed');
    expect(result.error).toBe('socket closed');
  });
});
