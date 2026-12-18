/**
 * `phm onboard --ecosystem` — the bundle onboarding boundary. The published
 * contract: preview prints detected capabilities (names/state only, never
 * credentials), a grant requires `--grant --plan <planId> --select <ids>`,
 * `--yes` is never bundle approval, argument/refusal exits are 2, and JSON mode
 * reports refusals as `{ok:false}`.
 *
 * The detection and grant machinery lives in src/core/onboard/* and is covered
 * by onboard-ecosystem.test.ts; this file covers only the CLI wrapper in
 * src/cli/onboard-ecosystem.ts, with both cores mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EcosystemPlan } from '../src/core/onboard/ecosystem.js';
import type { EcosystemReceipt } from '../src/core/onboard/ecosystem-grant.js';
import { detectEcosystem } from '../src/core/onboard/ecosystem.js';
import { grantEcosystem, EcosystemGrantError } from '../src/core/onboard/ecosystem-grant.js';
import { cmdOnboardEcosystem } from '../src/cli/onboard-ecosystem.js';

vi.mock('../src/core/onboard/ecosystem.js', () => ({ detectEcosystem: vi.fn() }));
vi.mock('../src/core/onboard/ecosystem-grant.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/core/onboard/ecosystem-grant.js')>();
  return { ...original, grantEcosystem: vi.fn() };
});

const detect = vi.mocked(detectEcosystem);
const grant = vi.mocked(grantEcosystem);

const plan: EcosystemPlan = {
  schemaVersion: 1,
  phase: 'preview',
  planId: 'a'.repeat(64),
  capabilities: [
    { id: 'lexicon', label: 'Lexicon speech corrections', kind: 'lexicon', state: 'detected', names: ['lexicon'], selected: true, action: 'enable-mcp', next: null },
    { id: 'stack', label: 'Ashlr Stack', kind: 'service', state: 'missing', names: [], selected: false, action: 'install-plugin', next: 'Install Ashlr Stack first' },
  ],
};

const receipt = (phase: 'complete' | 'incomplete'): EcosystemReceipt => ({
  schemaVersion: 1,
  phase,
  grantId: 'grant-1',
  planId: plan.planId,
  results: [
    { id: 'lexicon', status: phase === 'complete' ? 'configured' : 'failed', detail: 'MCP server enabled', next: phase === 'complete' ? null : 'Retry the grant' },
  ],
});

let out: string[];
let err: string[];

beforeEach(() => {
  out = [];
  err = [];
  detect.mockReset().mockResolvedValue(plan);
  grant.mockReset();
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true; });
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { out.push(line === undefined ? '' : String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { err.push(line === undefined ? '' : String(line)); });
});

afterEach(() => vi.restoreAllMocks());

const stdout = () => out.join('');
const stderr = () => err.join('');

describe('phm onboard --ecosystem — preview contract', () => {
  it('prints capabilities as names/state only and exits 0 (non-TTY preview)', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem'])).toBe(0);
    const text = stdout();
    expect(text).toContain('Ecosystem onboarding');
    expect(text).toContain('[x] lexicon: Lexicon speech corrections (detected): lexicon');
    expect(text).toContain('[ ] stack: Ashlr Stack (missing)');
    expect(text).toContain(`Plan: ${plan.planId}`);
    // Non-TTY mode is preview-only: it must name the grant path, never grant.
    expect(text).toContain('phm onboard --ecosystem --grant --plan <planId> --select <id,id> --json');
    expect(grant).not.toHaveBeenCalled();
  });

  it('emits the plan verbatim in --json mode', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem', '--json'])).toBe(0);
    expect(JSON.parse(stdout())).toEqual(plan);
    expect(grant).not.toHaveBeenCalled();
  });

  it('prints usage on --help and exits 0', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem', '--help'])).toBe(0);
    expect(stdout()).toContain('phm onboard --ecosystem --grant --plan <planId>');
    expect(detect).not.toHaveBeenCalled();
  });
});

describe('phm onboard --ecosystem — refusal contract', () => {
  it('refuses an unknown option with exit 2 and {ok:false} in JSON mode', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem', '--bogus'])).toBe(2);
    expect(await cmdOnboardEcosystem(['--ecosystem', '--bogus', '--json'])).toBe(2);
    const report = JSON.parse(stdout()) as { ok: boolean; error: string };
    expect(report.ok).toBe(false);
    expect(report.error).toContain('Unknown ecosystem option');
    expect(detect).not.toHaveBeenCalled();
  });

  it('refuses --plan/--select without --grant', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem', '--plan', 'x'])).toBe(2);
    expect(stderr()).toContain('--plan and --select require --grant');
    expect(await cmdOnboardEcosystem(['--ecosystem', '--select', 'lexicon'])).toBe(2);
  });

  it('refuses a grant missing --plan or --select', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan', 'x'])).toBe(2);
    expect(stderr()).toContain('A grant needs --plan and --select');
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--select', 'lexicon'])).toBe(2);
    expect(grant).not.toHaveBeenCalled();
  });

  it('refuses --yes as bundle approval even with --grant --plan --select', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan', 'x', '--select', 'lexicon', '--yes'])).toBe(2);
    expect(stderr()).toContain('--yes is not bundle approval');
    expect(grant).not.toHaveBeenCalled();
  });

  it('refuses --plan/--select missing a value or followed by a flag', async () => {
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan'])).toBe(2);
    expect(stderr()).toContain('Missing option value');
    err = [];
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan', '--select', 'lexicon'])).toBe(2);
    expect(stderr()).toContain('Missing option value');
  });

  it('reports a grant-layer refusal as exit 2 without leaking internals', async () => {
    grant.mockRejectedValue(new EcosystemGrantError('Detection changed. Review a fresh preview before granting.'));
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan', plan.planId, '--select', 'lexicon', '--json'])).toBe(2);
    expect(JSON.parse(stdout())).toEqual({ ok: false, error: 'Detection changed. Review a fresh preview before granting.' });
  });
});

describe('phm onboard --ecosystem — grant contract', () => {
  it('passes the reviewed planId and explicit ids to the grant layer', async () => {
    grant.mockResolvedValue(receipt('complete'));
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan', plan.planId, '--select', 'lexicon,stack'])).toBe(0);
    expect(grant).toHaveBeenCalledWith({ planId: plan.planId, selected: ['lexicon', 'stack'] });
    expect(stdout()).toContain('lexicon: configured. MCP server enabled');
    // A grant never runs a detection preview first.
    expect(detect).not.toHaveBeenCalled();
  });

  it('emits the receipt verbatim in --json mode and exits 0 on complete', async () => {
    grant.mockResolvedValue(receipt('complete'));
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan', plan.planId, '--select', 'lexicon', '--json'])).toBe(0);
    expect(JSON.parse(stdout())).toEqual(receipt('complete'));
  });

  it('exits 1 on an incomplete receipt and names the next step', async () => {
    grant.mockResolvedValue(receipt('incomplete'));
    expect(await cmdOnboardEcosystem(['--ecosystem', '--grant', '--plan', plan.planId, '--select', 'lexicon'])).toBe(1);
    expect(stdout()).toContain('lexicon: failed. MCP server enabled Next: Retry the grant');
  });
});
