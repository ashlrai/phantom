/**
 * Actionable errors for `phm autopilot`, `phm comms ask`, `phm daily-fix`
 * and the shared `failureMessage` helper: each says what happened and the
 * exact command that fixes it, and never leaks a stack trace.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdAutopilot } from '../src/cli/autopilot.js';
import { cmdComms } from '../src/cli/comms.js';
import { cmdDailyFix } from '../src/cli/daily-fix.js';
import { failureMessage } from '../src/cli/errors.js';

afterEach(() => vi.restoreAllMocks());

async function errorsOf(run: () => Promise<number>): Promise<{ code: number; text: string }> {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = await run();
  return { code, text: err.mock.calls.flat().join('\n') };
}

describe('failureMessage', () => {
  it('appends the caller fix when the cause is not recognised, and keeps stacks out', () => {
    const e = new Error('boom\n    at secret (/x/y.ts:1:1)');
    const text = failureMessage('digest', e, 'run `phm comms diagnose`, then retry.');
    expect(text).toBe('digest failed: boom\nFix: run `phm comms diagnose`, then retry.');
  });

  it('keeps the recognised Why/Fix instead of adding a second fix', () => {
    const e = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED', port: 11434 });
    const text = failureMessage('director', e, 'FALLBACK');
    expect(text).toContain('Fix: Start it with `ollama serve`');
    expect(text).not.toContain('FALLBACK');
  });
});

describe('autopilot errors', () => {
  it('names a bad PR argument and the accepted forms', async () => {
    const { code, text } = await errorsOf(() => cmdAutopilot(['main']));
    expect(code).toBe(2);
    expect(text).toContain('`main` is not a pull request');
    expect(text).toContain('`phm autopilot 123`');
    expect(text).toContain('`phm autopilot --all`');
  });

  it('gives an example for a value flag with no value', async () => {
    const { code, text } = await errorsOf(() => cmdAutopilot(['#1', '--repo', 'o/r', '--verify']));
    expect(code).toBe(2);
    expect(text).toContain('--verify needs a value, e.g. `phm autopilot 123 --verify "npm test"`');
  });

  it('echoes the bad number and a working example', async () => {
    const pushes = await errorsOf(() => cmdAutopilot(['#1', '--repo', 'o/r', '--max-pushes', 'lots']));
    expect(pushes.text).toContain('got "lots"');
    expect(pushes.text).toContain('phm autopilot 123 --max-pushes 3');
    const interval = await errorsOf(() => cmdAutopilot(['#1', '--repo', 'o/r', '--interval', 'soon']));
    expect(interval.text).toContain('got "soon"');
    expect(interval.text).toContain('--interval 90');
  });
});

describe('comms ask errors', () => {
  it('tells the user how to add answer options', async () => {
    const { code, text } = await errorsOf(() => cmdComms(['ask', 'Ship it?']));
    expect(code).toBe(2);
    expect(text).toContain('needs at least one answer option');
    expect(text).toContain('phm comms ask "Ship it?" -o yes -o no');
  });
});

describe('daily-fix errors', () => {
  it('shows a runnable command when validate or dispatch get no inputs', async () => {
    const validate = await errorsOf(() => cmdDailyFix(['validate']));
    expect(validate.code).toBe(2);
    expect(validate.text).toContain('phm daily-fix validate --jobs ci,mac-general');
    const dispatch = await errorsOf(() => cmdDailyFix(['dispatch']));
    expect(dispatch.code).toBe(2);
    expect(dispatch.text).toContain('phm daily-fix dispatch --jobs ci');
  });
});
