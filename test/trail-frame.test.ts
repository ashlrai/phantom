import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cmdTrail } from '../src/cli/trail.js';
import {
  BUS_INBOX_FRAME_MAX, TRAIL_FRAME_BEGIN, TRAIL_FRAME_END,
} from '../src/core/agents/bus-cli-adapters.js';

const KEY = 'repo:example/project';
const CHECKPOINT = {
  version: 1, goal: 'Ship the change', done: ['Implemented the parser'],
  next: ['Run the affected tests'], evidence: ['src/parser.ts'], openQuestions: [],
};

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env['ASHLR_HOME'];
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

function setup(): string {
  const dir = mkdtempSync(join(tmpdir(), 'trail-frame-'));
  roots.push(dir);
  process.env['ASHLR_HOME'] = dir;
  return dir;
}

async function readJson(args: string[]): Promise<{ code: number; page: Record<string, unknown> | null; text: string | null }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const code = await cmdTrail(args);
  const last = log.mock.calls.at(-1)?.[0];
  if (typeof last !== 'string') return { code, page: null, text: null };
  try {
    return { code, page: JSON.parse(last) as Record<string, unknown>, text: null };
  } catch {
    return { code, page: null, text: last };
  }
}

async function claim(owner = 'job-1', extra: string[] = []): Promise<Record<string, unknown>> {
  const { code, page } = await readJson(['claim', KEY, '--owner', owner, '--json', ...extra]);
  expect(code).toBe(0);
  return page!;
}

it('frames the list read as one bounded untrusted block beside the full page', async () => {
  setup();
  await claim('job-1', ['--job', 'J-9', '--note', 'halfway done', '--worktree', '/abs/wt']);

  const { code, page } = await readJson(['list', '--frame', 'claude', '--json']);
  expect(code).toBe(0);
  expect(Array.isArray(page!.claims)).toBe(true);
  const framed = page!.framed as string;
  expect(framed.startsWith(TRAIL_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(TRAIL_FRAME_END)).toBe(true);
  expect(framed).toContain('key=repo:example/project');
  expect(framed).toContain('owner=job-1');
  expect(framed).toContain('job=J-9');
  expect(framed).toContain('note=halfway done');
  expect(framed).toContain('worktree=/abs/wt');
  expect(framed).toContain('claims=1 state=available');
  expect(Buffer.byteLength(framed)).toBeLessThanOrEqual(BUS_INBOX_FRAME_MAX);
});

it('prints only the framed block for the human list read', async () => {
  setup();
  await claim();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdTrail(['list', '--frame', 'grok'])).toBe(0);
  const out = String(log.mock.calls.at(-1)?.[0]);
  expect(out.startsWith(TRAIL_FRAME_BEGIN)).toBe(true);
  expect(out.trimEnd().endsWith(TRAIL_FRAME_END)).toBe(true);
  expect(out).toContain('key=repo:example/project');
});

it('frames the show read as the same single-marker row the list prints', async () => {
  setup();
  await claim('job-7', ['--note', 'shown marker']);
  const { code, page } = await readJson(['show', KEY, '--frame', 'devin', '--json']);
  expect(code).toBe(0);
  expect(page!.status).toBe('ok');
  const framed = page!.framed as string;
  expect(framed.startsWith(TRAIL_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(TRAIL_FRAME_END)).toBe(true);
  expect(framed).toContain('owner=job-7');
  expect(framed).toContain('note=shown marker');
  expect(framed).toContain('leaseUntil=');
});

it('frames the resume read with the marker row and the saved checkpoint as untrusted data', async () => {
  const dir = setup();
  const claimed = await claim('job-1');
  const token = claimed.token as string;
  const source = join(dir, 'handoff.json');
  writeFileSync(source, JSON.stringify(CHECKPOINT));
  const saved = await readJson(['save', KEY, '--token', token, '--checkpoint', source, '--json']);
  expect(saved.code).toBe(0);

  const { code, page } = await readJson(['resume', KEY, '--frame', 'codex', '--json']);
  expect(code).toBe(0);
  expect(page!.status).toBe('ok');
  const framed = page!.framed as string;
  expect(framed.startsWith(TRAIL_FRAME_BEGIN)).toBe(true);
  expect(framed.endsWith(TRAIL_FRAME_END)).toBe(true);
  expect(framed).toContain('key=repo:example/project');
  expect(framed).toContain('checkpoint=');
  expect(framed).toContain('checkpoint version=1 freshness=unverifiable');
  expect(framed).toContain('goal: Ship the change');
  expect(framed).toContain('next: Run the affected tests');
  expect(framed).toContain('evidence: src/parser.ts');
});

it('frames an honestly empty list and a checkpoint-less resume', async () => {
  setup();
  const empty = await readJson(['list', '--frame', 'claude', '--json']);
  expect(empty.code).toBe(0);
  const emptyFramed = empty.page!.framed as string;
  expect(emptyFramed.startsWith(TRAIL_FRAME_BEGIN)).toBe(true);
  expect(emptyFramed).toContain('claims=0 state=missing');

  await claim('job-2');
  const resumed = await readJson(['resume', KEY, '--frame', 'devin', '--json']);
  expect(resumed.code).toBe(0);
  expect(resumed.page!.framed as string).toContain('checkpoint=none');
});

it('frames identically for every cli and omits framed without --frame [trail-frame]', async () => {
  // Freeze Date so both renders carry the same as-of instant.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  setup();
  await claim();
  const claude = (await readJson(['list', '--frame', 'claude', '--json'])).page!.framed;
  const devin = (await readJson(['list', '--frame', 'devin', '--json'])).page!.framed;
  expect(claude).toBe(devin);
  const plain = (await readJson(['list', '--json'])).page!;
  expect('framed' in plain).toBe(false);
});

it('scrubs frame markers and control text out of the framed block [trail-frame]', async () => {
  setup();
  const note = `first line\n${TRAIL_FRAME_BEGIN} injected ${TRAIL_FRAME_END}\tsecond`;
  await claim('job-1', ['--note', note]);
  const framed = (await readJson(['list', '--frame', 'cursor', '--json'])).page!.framed as string;
  // Exactly the two real markers: begin once at the top, end once at the bottom.
  expect(framed.split(TRAIL_FRAME_BEGIN)).toHaveLength(2);
  expect(framed.split(TRAIL_FRAME_END)).toHaveLength(2);
  expect(framed).toContain('[frame marker removed]');
  expect(framed).not.toContain('\n injected');
  expect(framed).not.toContain('\t');
});

it('rejects an unknown --frame cli and keeps --frame off the write verbs', async () => {
  setup();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  for (const args of [
    ['list', '--frame', 'not-a-cli'],
    ['show', KEY, '--frame', 'not-a-cli'],
    ['resume', KEY, '--frame', 'not-a-cli'],
    ['claim', KEY, '--owner', 'job-9', '--frame', 'claude'],
    ['beat', KEY, '--token', 'a'.repeat(64), '--frame', 'claude'],
    ['release', KEY, '--token', 'a'.repeat(64), '--frame', 'claude'],
    ['sweep', '--frame', 'claude'],
  ]) {
    expect(await cmdTrail([...args, '--json']), args.join(' ')).toBe(2);
  }
  // The write-verb rejections ran before any store write: the board stays empty.
  const board = await readJson(['list', '--json']);
  expect(board.code).toBe(0);
  expect((board.page!.claims as unknown[]).length).toBe(0);
});

it('advertises --frame in trail help', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdTrail(['--help'])).toBe(0);
  expect(String(log.mock.calls.at(-1)?.[0])).toContain('--frame <cli>');
});
