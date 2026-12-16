/**
 * Behavior tests for the `ashlr spec` command surface (src/cli/spec.ts).
 *
 * Pins the public contract real users hit:
 *   - exit codes: 0 success, 1 error / not-found, 2 bad usage
 *   - `--json` writes one JSON document on stdout; errors stay on stderr
 *   - `spec <verb> -h` explains itself and never authors a spec
 *   - `spec new/list/show/refine` read and write the file-backed store
 *     (<project>/.ashlr/specs with --project, ~/.ashlr/specs otherwise)
 *   - `spec new` is idempotent for the same goal and `refine` never
 *     overwrites prior versions
 *
 * The model boundary is mocked at provider-client so no real model or
 * network call is made; everything else (parsing, the real spec-store,
 * files on disk) runs for real.
 */

import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpecArtifact } from '../src/core/types.js';

const chat = vi.hoisted(() => vi.fn());
vi.mock('../src/core/run/provider-client.js', () => ({
  getActiveClient: vi.fn().mockResolvedValue({
    id: 'mock',
    supportsTools: false,
    chat,
  }),
}));

import { cmdSpec } from '../src/cli/spec.js';

const MODEL_BODY = [
  '## Context',
  'Body for the goal.',
  '',
  '## North Star',
  'A crisp outcome.',
  '',
  '## Operating Principles',
  '- Local-first',
  '',
  '## Pillars',
  '- One',
  '',
  '## Roadmap',
  '### Phase 1',
  '- Scaffold',
  '',
  '## Verification',
  '- Tests pass',
].join('\n');

let home: string;
const temps: string[] = [];

function scratch(prefix = 'cli-spec-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const ESC = '\u001b';

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    err.push(String(chunk));
    return true;
  });
  const lo = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => out.push(parts.join(' ') + '\n'));
  const le = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => err.push(parts.join(' ') + '\n'));
  try {
    return { code: await cmdSpec(args), stdout: out.join(''), stderr: err.join('') };
  } finally {
    so.mockRestore();
    se.mockRestore();
    lo.mockRestore();
    le.mockRestore();
  }
}

function seedSpec(dir: string, id: string, version: number, goal: string, updatedAt = '2026-12-01T00:00:00.000Z', project: string | null = null): SpecArtifact {
  mkdirSync(dir, { recursive: true });
  const meta: SpecArtifact = {
    id,
    goal,
    version,
    project,
    path: join(dir, `${id}-v${version}.md`),
    status: 'draft',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt,
  };
  writeFileSync(join(dir, `${id}-v${version}.json`), JSON.stringify(meta, null, 2));
  writeFileSync(meta.path, `# ${goal}\n\n## Context\nBody for ${id} v${version}.\n\n## Verification\n- done\n`);
  return meta;
}

beforeEach(() => {
  home = scratch('home-');
  process.env.HOME = home;
  chat.mockReset().mockResolvedValue({ content: MODEL_BODY, usage: { tokensIn: 10, tokensOut: 100 } });
});

afterEach(() => {
  process.env.HOME = join(tmpdir(), 'unused-cli-spec-home');
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('spec usage surface', () => {
  for (const args of [[], ['--help'], ['-h'], ['help']] as const) {
    it(`prints help and exits 0 for ${JSON.stringify(args)}`, async () => {
      const r = await run([...args]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('ashlr spec');
      expect(r.stdout).toContain('refine');
      expect(r.stderr).toBe('');
    });
  }

  it.each([
    ['new', '-h'],
    ['list', '--help'],
    ['show', 'abc', '-h'],
    ['refine', 'abc', 'note', '-h'],
  ])('spec %s %s explains itself without touching the store', async (...args) => {
    const r = await run(args);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Usage:');
    expect(chat).not.toHaveBeenCalled();
    // A `--project` value is an operand, not a help request.
  });

  it('treats a -h-looking --project value as an operand', async () => {
    const project = scratch('proj-');
    const r = await run(['list', '--project', project, '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
  });

  it('rejects an unknown subcommand with exit 2', async () => {
    const r = await run(['frobnicate']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Unknown subcommand: frobnicate');
  });

  it.each([
    [['new']],
    [['new', '--project']],
    [['new', 'goal', '--bogus']],
    [['show']],
    [['refine']],
    [['refine', 'only-id']],
    [['refine', 'id', 'note', '--project']],
    [['list', '--bogus']],
  ])('rejects bad usage %j with exit 2 and an error on stderr', async (args) => {
    const r = await run(args);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('error:');
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('spec list', () => {
  it('prints a friendly empty state', async () => {
    const r = await run(['list']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('No specs found');
  });

  it('emits [] under --json when the store is empty', async () => {
    const r = await run(['list', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
  });

  it('lists the newest version per spec, sorted by updatedAt desc', async () => {
    const dir = join(home, '.ashlr', 'specs');
    seedSpec(dir, 'alpha-aaa', 1, 'Alpha goal', '2026-12-01T00:00:00.000Z');
    seedSpec(dir, 'beta-bbb', 1, 'Beta goal', '2026-12-02T00:00:00.000Z');
    seedSpec(dir, 'beta-bbb', 2, 'Beta goal', '2026-12-03T00:00:00.000Z');

    const r = await run(['list', '--json']);
    expect(r.code).toBe(0);
    const specs = JSON.parse(r.stdout) as SpecArtifact[];
    expect(specs.map(s => `${s.id}@${s.version}`)).toEqual(['beta-bbb@2', 'alpha-aaa@1']);
  });

  it('scopes --project listing to <project>/.ashlr/specs', async () => {
    const project = scratch('proj-');
    seedSpec(join(project, '.ashlr', 'specs'), 'proj-ccc', 1, 'Project goal');
    seedSpec(join(home, '.ashlr', 'specs'), 'global-ddd', 1, 'Global goal');

    const r = await run(['list', '--project', project, '--json']);
    expect(r.code).toBe(0);
    const specs = JSON.parse(r.stdout) as SpecArtifact[];
    expect(specs.map(s => s.id)).toEqual(['proj-ccc']);
  });
});

describe('spec show', () => {
  it('shows the highest-version metadata and body under --json', async () => {
    const dir = join(home, '.ashlr', 'specs');
    seedSpec(dir, 'demo-eee', 1, 'Demo goal');
    seedSpec(dir, 'demo-eee', 2, 'Demo goal', '2026-12-05T00:00:00.000Z');

    const r = await run(['show', 'demo-eee', '--json']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { meta: SpecArtifact; body: string };
    expect(out.meta.version).toBe(2);
    expect(out.meta.goal).toBe('Demo goal');
    expect(out.body).toContain('v2');
  });

  it('prints the spec body in the human view', async () => {
    const dir = join(home, '.ashlr', 'specs');
    seedSpec(dir, 'demo-fff', 1, 'Demo goal');

    const r = await run(['show', 'demo-fff']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('demo-fff');
    expect(r.stdout).toContain('Body for demo-fff v1.');
  });

  it('exits 1 for an unknown id, with the error on stderr', async () => {
    const r = await run(['show', 'nope-123']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Spec not found: nope-123');
    expect(r.stdout).toBe('');
  });

  it('emits a JSON error envelope on stdout for an unknown id under --json', async () => {
    const r = await run(['show', 'nope-123', '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'Spec not found: nope-123' });
  });

  it('finds a project-scoped spec through --project', async () => {
    const project = scratch('proj-');
    seedSpec(join(project, '.ashlr', 'specs'), 'proj-ggg', 1, 'Scoped goal');

    const r = await run(['show', 'proj-ggg', '--project', project, '--json']);
    expect(r.code).toBe(0);
    expect((JSON.parse(r.stdout) as { meta: SpecArtifact }).meta.id).toBe('proj-ggg');
  });
});

describe('spec new', () => {
  it('authors a spec through the store and emits the artifact under --json', async () => {
    const r = await run(['new', 'Build a widget', '--json']);
    expect(r.code).toBe(0);
    const artifact = JSON.parse(r.stdout) as SpecArtifact;
    expect(artifact).toMatchObject({ goal: 'Build a widget', version: 1, status: 'draft', project: null });
    expect(artifact.path).toContain(join(home, '.ashlr', 'specs'));
    expect(existsSync(artifact.path)).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('prints the authored spec summary in the human view', async () => {
    const r = await run(['new', 'Build a widget']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Goal:');
    expect(r.stdout).toContain('Build a widget');
    expect(r.stdout).toContain('Sections:');
    expect(r.stdout).toContain('Context');
  });

  it('writes into <project>/.ashlr/specs with --project', async () => {
    const project = scratch('proj-');
    const r = await run(['new', 'Build a widget', '--project', project, '--json']);
    expect(r.code).toBe(0);
    const artifact = JSON.parse(r.stdout) as SpecArtifact;
    expect(artifact.project).toBe(project);
    expect(artifact.path).toContain(join(project, '.ashlr', 'specs'));
  });

  it('still shows the section summary after new --project (not the minimal fallback)', async () => {
    const project = scratch('proj-');
    const r = await run(['new', 'Build a widget', '--project', project]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Sections:');
    expect(r.stdout).not.toContain('Spec created:');
  });

  it('is idempotent: a second spec new for the same goal does not call the model again', async () => {
    const project = scratch('proj-');
    const first = await run(['new', 'Same goal', '--project', project, '--json']);
    const second = await run(['new', 'Same goal', '--project', project, '--json']);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect((JSON.parse(second.stdout) as SpecArtifact).id).toBe((JSON.parse(first.stdout) as SpecArtifact).id);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('spec refine', () => {
  it('produces v+1 under --json and never overwrites v1', async () => {
    const project = scratch('proj-');
    const dir = join(project, '.ashlr', 'specs');
    seedSpec(dir, 'demo-hhh', 1, 'Demo goal', '2026-12-01T00:00:00.000Z', project);

    chat.mockResolvedValueOnce({ content: MODEL_BODY + '\n\n## Phase 2\n- More\n', usage: { tokensIn: 5, tokensOut: 50 } });
    const r = await run(['refine', 'demo-hhh', 'Add a phase', '--project', project, '--json']);
    expect(r.code).toBe(0);
    const artifact = JSON.parse(r.stdout) as SpecArtifact;
    expect(artifact).toMatchObject({ id: 'demo-hhh', version: 2, goal: 'Demo goal' });
    // v1 files survive alongside v2.
    const names = readdirSync(dir).sort();
    expect(names).toEqual(expect.arrayContaining(['demo-hhh-v1.json', 'demo-hhh-v1.md', 'demo-hhh-v2.json', 'demo-hhh-v2.md']));
  });

  it('exits 1 for an unknown id without calling the model', async () => {
    const r = await run(['refine', 'nope-999', 'note']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Spec not found: nope-999');
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('spec output discipline', () => {
  it('keeps ANSI codes and chatter off stdout under --json', async () => {
    const project = scratch('proj-');
    seedSpec(join(project, '.ashlr', 'specs'), 'proj-iii', 1, 'Scoped');
    const r = await run(['show', 'proj-iii', '--project', project, '--json']);
    expect(r.stdout).not.toContain(ESC);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
  });
});
