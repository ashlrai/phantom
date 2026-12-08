import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readReadyAdmission, type ReadyAdmissionIo } from '../src/core/fleet/ready-admission.js';
import {
  parseReadyMarketRows, readyAdmissionKey, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

let root = '';
let home = '';
const roots: string[] = [];

function tempdir(prefix: string): string {
  // Canonicalize: macOS tmpdir sits under the /var -> /private/var symlink and
  // dispatchd's literal prompts-prefix check compares realpath output, so a
  // non-canonical root would reject every prompt exactly like a symlinked
  // runs root does for the dispatcher.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  root = '';
  home = '';
});

/** A dispatchd-host fixture: runs root with queue/prompts plus a home whose
 * ~/Projects/ashlrai carries the given repo checkouts. */
function fixture(repos: string[] = ['phantom']): { prompts: string } {
  root = tempdir('ready-admission-runs-');
  home = tempdir('ready-admission-home-');
  const prompts = join(root, 'queue', 'prompts');
  mkdirSync(prompts, { recursive: true });
  for (const repo of repos) mkdirSync(join(home, 'Projects', 'ashlrai', repo), { recursive: true });
  return { prompts };
}

const row = (job: string, repo = 'phantom', prompt = '', lane = 'devin', tier = 'work') =>
  [job, repo, lane, tier, prompt].join('\t');

describe('readReadyAdmission', () => {
  it('returns undefined without ready text or without the dispatchd checkout root', async () => {
    const { prompts } = fixture();
    const prompt = join(prompts, 'a.md');
    writeFileSync(prompt, 'x');
    const ready = row('RQ-A', 'phantom', prompt) + '\n';
    expect(await readReadyAdmission(root, null)).toBeUndefined();
    // A home with no ~/Projects/ashlrai is not the dispatchd host: the gate
    // stays unmodelled rather than reading every repo as missing.
    const bare = tempdir('ready-admission-bare-');
    expect(await readReadyAdmission(root, ready, null, { home: bare })).toBeUndefined();
  });

  it('returns an empty map when every row passes the gate', async () => {
    const { prompts } = fixture();
    const prompt = join(prompts, 'ok.md');
    writeFileSync(prompt, 'x');
    const ready = [row('RQ-A', 'phantom', prompt), row('RQ-B', 'phantom', prompt), '# comment', ''].join('\n');
    const admission = await readReadyAdmission(root, ready, null, { home });
    expect(admission).toBeInstanceOf(Map);
    expect(admission!.size).toBe(0);
  });

  it('marks each failing leg with the dispatcher reason', async () => {
    const { prompts } = fixture(['phantom']);
    const ok = join(prompts, 'ok.md');
    writeFileSync(ok, 'x');
    const outside = join(root, 'queue', 'outside.md');
    writeFileSync(outside, 'x');
    const escape = join(prompts, 'escape.md');
    symlinkSync(outside, escape);
    const ready = [
      row('RQ-OK', 'phantom', ok),
      row('RQ-NOREPO', 'ghost', ok),
      row('RQ-NOPROMPT', 'phantom', join(prompts, 'gone.md')),
      row('RQ-OUTSIDE', 'phantom', outside),
      row('RQ-ESCAPE', 'phantom', escape),
      // A spec-invalid row never reaches the market, so the gate never probes it.
      [row('RQ-BADSPEC', 'ghost', join(root, 'nope.md')), '{"bogus":1}'].join('\t'),
    ].join('\n');
    const admission = await readReadyAdmission(root, ready, null, { home });
    expect(admission!.get(readyAdmissionKey('phantom', ok))).toBeUndefined();
    expect(admission!.get(readyAdmissionKey('ghost', ok))).toBe('repo_missing');
    expect(admission!.get(readyAdmissionKey('phantom', join(prompts, 'gone.md')))).toBe('prompt_missing');
    expect(admission!.get(readyAdmissionKey('phantom', outside))).toBe('prompt_outside_prompts');
    expect(admission!.get(readyAdmissionKey('phantom', escape))).toBe('prompt_outside_prompts');
    expect(admission!.get(readyAdmissionKey('ghost', join(root, 'nope.md')))).toBeUndefined();
    expect(admission!.size).toBe(4);
  });

  it('resolves a not-yet-written prompt through its deepest existing ancestor', async () => {
    const { prompts } = fixture();
    // prompts/sub does not exist: realpath must walk up to prompts/ and keep
    // the literal prefix, so the row fails isfile — not the prefix check.
    const missing = join(prompts, 'sub', 'deep.md');
    const ready = row('RQ-A', 'phantom', missing) + '\n';
    const admission = await readReadyAdmission(root, ready, null, { home });
    expect(admission!.get(readyAdmissionKey('phantom', missing))).toBe('prompt_missing');
  });

  it('rejects every prompt cell when a symlink sits between the runs root and queue/prompts', async () => {
    const { prompts } = fixture();
    const prompt = join(prompts, 'ok.md');
    writeFileSync(prompt, 'x');
    // dispatchd compares realpath(prompt) to the LITERAL Q + "/prompts/"
    // prefix: a symlinked runs root makes realpath diverge, so even a valid
    // prompt file fails the gate — the same semantics the size-hint replay
    // applies. Pass the unresolved alias as the runs root.
    const alias = join(tempdir('ready-admission-alias-'), 'runs-link');
    symlinkSync(root, alias, 'dir');
    const linkedPrompt = join(alias, 'queue', 'prompts', 'ok.md');
    const ready = row('RQ-A', 'phantom', linkedPrompt) + '\n';
    const admission = await readReadyAdmission(alias, ready, null, { home });
    expect(admission!.get(readyAdmissionKey('phantom', linkedPrompt))).toBe('prompt_outside_prompts');
  });

  it('probes through injected io seams without touching the filesystem', async () => {
    const dirs = new Set([join('/home', 'Projects', 'ashlrai'), join('/home', 'Projects', 'ashlrai', 'phantom')]);
    const files = new Set(['/runs/queue/prompts/ok.md']);
    const io: ReadyAdmissionIo = {
      isDirectory: async path => dirs.has(path),
      isFile: async path => files.has(path),
      realpath: async path => path,
    };
    const ready = [
      row('RQ-OK', 'phantom', '/runs/queue/prompts/ok.md'),
      row('RQ-NOREPO', 'ghost', '/runs/queue/prompts/ok.md'),
      row('RQ-NOPROMPT', 'phantom', '/runs/queue/prompts/gone.md'),
      row('RQ-OUTSIDE', 'phantom', '/elsewhere/x.md'),
    ].join('\n');
    const admission = await readReadyAdmission('/runs', ready, null, { home: '/home', io });
    expect(admission!.get(readyAdmissionKey('phantom', '/runs/queue/prompts/ok.md'))).toBeUndefined();
    expect(admission!.get(readyAdmissionKey('ghost', '/runs/queue/prompts/ok.md'))).toBe('repo_missing');
    expect(admission!.get(readyAdmissionKey('phantom', '/runs/queue/prompts/gone.md'))).toBe('prompt_missing');
    expect(admission!.get(readyAdmissionKey('phantom', '/elsewhere/x.md'))).toBe('prompt_outside_prompts');
  });
});

describe('admission verdicts in the market replay', () => {
  const admission = new Map([
    [readyAdmissionKey('ghost', '/p/ok.md'), 'repo_missing' as const],
    [readyAdmissionKey('phantom', '/p/gone.md'), 'prompt_missing' as const],
    [readyAdmissionKey('phantom', '/elsewhere/x.md'), 'prompt_outside_prompts' as const],
  ]);
  const ready = [
    row('RQ-OK', 'phantom', '/p/ok.md'),
    row('RQ-NOREPO', 'ghost', '/p/ok.md'),
    row('RQ-NOPROMPT', 'phantom', '/p/gone.md'),
    row('RQ-OUTSIDE', 'phantom', '/elsewhere/x.md'),
  ].join('\n');

  it('marks candidate-gate rejections invalid in readyMarketLine and parseReadyMarketRows', () => {
    expect(readyMarketLine(ready.split('\n')[0]!, null, null, admission)).not.toBe('invalid');
    expect(readyMarketLine(ready.split('\n')[1]!, null, null, admission)).toBe('invalid');
    expect(readyMarketLine(ready.split('\n')[2]!, null, null, admission)).toBe('invalid');
    expect(readyMarketLine(ready.split('\n')[3]!, null, null, admission)).toBe('invalid');
    const parsed = parseReadyMarketRows(ready, null, null, admission);
    expect(parsed.rows.map(r => r.id)).toEqual(['RQ-OK']);
    expect(parsed.invalid).toBe(3);
    // Without verdicts the same rows stay live supply — the gate is opt-in.
    expect(parseReadyMarketRows(ready).invalid).toBe(0);
    expect(parseReadyMarketRows(ready, null, null, null).rows).toHaveLength(4);
  });

  it('does not let admission resurrect rows the market already rejects', () => {
    // A bad tier stays invalid with or without verdicts; a spec-invalid row
    // is invalid before the gate is ever consulted.
    const bad = [
      ['RQ-TIER', 'phantom', 'devin', 'bogus', '/p/ok.md'].join('\t'),
      [row('RQ-SPEC', 'phantom', '/p/ok.md'), 'not-json'].join('\t'),
    ].join('\n');
    const parsed = parseReadyMarketRows(bad, null, null, admission);
    expect(parsed.rows).toHaveLength(0);
    expect(parsed.invalid).toBe(2);
  });
});
