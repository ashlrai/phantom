import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOP_LEVEL_COMMANDS } from '../src/cli/completions.js';
import { explainDaemonRefusal, unknownCommandRedirect } from '../src/cli/errors.js';
import { wireEditor } from '../src/core/integrations/editors.js';

const VERBS = ['stop', 'kill', 'pause', 'resume', 'start', 'retry', 'rerun', 'history', 'logs', 'tail', 'cost', 'costs', 'model', 'chat',
  'approve', 'reject', 'show', 'inspect', 'view', 'list', 'diff', 'review', 'login', 'signin', 'logout', 'whoami', 'restart', 'cancel', 'abort', 'remove', 'delete', 'rm'];

describe('unknown verbs people type from other CLIs', () => {
  it.each(VERBS)('%s points at a real phm command', (verb) => {
    const text = unknownCommandRedirect(verb);
    expect(text).toMatch(/`phm /);
    for (const [, top] of text!.matchAll(/`phm ([a-z][\w-]*)/g)) {
      expect(TOP_LEVEL_COMMANDS, `${verb} -> phm ${top}`).toContain(top);
    }
  });

  it('leaves real typos to the edit-distance suggestion', () => {
    expect(unknownCommandRedirect('docter')).toBeNull();
    expect(unknownCommandRedirect('constructor')).toBeNull();
  });

  it('prints the redirect, not a wrong suggestion, from the real CLI', () => {
    const home = mkdtempSync(join(tmpdir(), 'phm-errmsg-'));
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/index.ts', 'kill'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, ASHLR_HOME: join(home, '.ashlr'), NO_COLOR: '1', ASHLR_TELEMETRY: '0' },
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('Unknown command: kill');
    expect(run.stderr).toContain('phm authority stop');
    expect(run.stderr).not.toContain('Did you mean');
    expect(run.stderr).not.toMatch(/\n\s+at /);
  }, 60_000);
});

describe('explainDaemonRefusal', () => {
  it.each([
    ['activation-permit-cannot-authorize-requested-start-shape', '--once --dry-run'],
    ['no-trusted-activation-roots', 'phm authority resident status'],
    ['kill-switch-is-on', 'phm authority clear-stop'],
    ['daemon-reentrancy-guard', 'unset ASHLR_IN_DAEMON'],
    ['daemon-singleton-lock-busy', 'phm daemon status'],
    ['permit-expired', 'phm daemon doctor'],
    ['activation-permit-v1-unsupported-on-windows', 'macOS or Linux'],
    ['standing-lane-unavailable', 'phm authority resident status'],
    ['daemon-state-corrupt', '--clear-stale'],
    ['guard-health-degraded', 'phm daemon doctor'],
    ['some-future-code', 'phm daemon doctor'],
  ])('%s names a fix', (code, fix) => {
    const hint = explainDaemonRefusal(code);
    expect(hint.why.length).toBeGreaterThan(10);
    expect(hint.fix).toContain(fix);
  });
});

describe('wire codex messages', () => {
  const result = (over: Record<string, unknown>) => ({ ok: false, code: 1, stdout: '', stderr: '', timedOut: false, ...over });
  const wire = (r: Record<string, unknown>) => {
    const dir = mkdtempSync(join(tmpdir(), 'phm-wire-'));
    return wireEditor('codex', { configPath: join(dir, 'config.toml'), runCommand: async () => result(r) as never });
  };

  it('tells how to create a missing CODEX_HOME', async () => {
    const wired = await wire({ stderr: 'WARNING: CODEX_HOME points to "/x/.codex", but that path does not exist\nError: failed to resolve CODEX_HOME' });
    expect(wired.ok).toBe(false);
    expect(wired.detail).toContain('mkdir -p');
    expect(wired.detail).toContain('phm wire codex');
  });

  it('tells how to install a missing Codex CLI', async () => {
    const wired = await wire({ code: null, launchError: 'ENOENT' });
    expect(wired.detail).toContain('npm i -g @openai/codex');
  });
});
