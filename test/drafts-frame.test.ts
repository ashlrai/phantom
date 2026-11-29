import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDraft, rejectDraft } from '../src/core/cos/drafts.js';
import { cmdDrafts } from '../src/cli/drafts.js';
import { OUTBOUND_DRAFT_FRAME_BEGIN, OUTBOUND_DRAFT_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

let root: string;
let runsDir: string;
let logs: string[];
const input = { to: 'Client@Example.test', subject: 'Quote', body: 'Hello,\n\nthe quote is attached.\n', source: 'a.reply.eml' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'drafts-frame-'));
  runsDir = join(root, 'runs');
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('phm drafts --frame', () => {
  it('frames the list read as one bounded untrusted block without the body', async () => {
    const a = await createDraft(input, runsDir);
    await createDraft({ ...input, source: 'b.reply.eml', subject: 'Second' }, runsDir);
    expect(await cmdDrafts(['list', '--frame', 'claude'], { runsDir })).toBe(0);
    const framed = logs.pop()!;
    expect(framed.split('\n')[0]).toBe(OUTBOUND_DRAFT_FRAME_BEGIN);
    expect(framed.trimEnd().split('\n').at(-1)).toBe(OUTBOUND_DRAFT_FRAME_END);
    expect(framed).toContain(`to client@example.test`);
    expect(framed).toContain(`id=${a.id}`);
    expect(framed).toContain('Quote');
    expect(framed).toContain('Second');
    // The list verb is metadata-only: the frame carries no body either.
    expect(framed).not.toContain('the quote is attached');
  });

  it('carries the framed block beside the full result under --json', async () => {
    const a = await createDraft(input, runsDir);
    expect(await cmdDrafts(['list', '--frame', 'codex', '--json'], { runsDir })).toBe(0);
    const page = JSON.parse(logs.pop()!);
    expect(page.ok).toBe(true);
    expect(page.drafts).toHaveLength(1);
    expect(JSON.stringify(page.drafts)).not.toContain('the quote is attached');
    expect(page.framed).toContain(OUTBOUND_DRAFT_FRAME_BEGIN);
    expect(page.framed).toContain(OUTBOUND_DRAFT_FRAME_END);
    expect(page.framed).toContain(`id=${a.id}`);
  });

  it('frames the show read with the draft body line by line', async () => {
    const a = await createDraft(input, runsDir);
    expect(await cmdDrafts(['show', a.id, '--frame', 'devin'], { runsDir })).toBe(0);
    const framed = logs.pop()!;
    const lines = framed.split('\n');
    expect(lines[0]).toBe(OUTBOUND_DRAFT_FRAME_BEGIN);
    expect(lines.at(-1)).toBe(OUTBOUND_DRAFT_FRAME_END);
    // Header row names the routing fields; body rows keep the source lines.
    expect(lines[1]).toContain(`[pending email to client@example.test id=${a.id}`);
    expect(lines[1]).toContain('Quote');
    expect(lines[1]).toContain(`digest=${a.digest}`);
    expect(lines).toContain('Hello,');
    expect(lines).toContain('the quote is attached.');
  });

  it('carries the framed block beside the full draft under --json', async () => {
    const a = await createDraft(input, runsDir);
    expect(await cmdDrafts(['show', a.id, '--frame', 'grok', '--json'], { runsDir })).toBe(0);
    const page = JSON.parse(logs.pop()!);
    expect(page.ok).toBe(true);
    expect(page.draft.body).toBe(input.body);
    expect(page.framed).toContain(OUTBOUND_DRAFT_FRAME_BEGIN);
    expect(page.framed).toContain('the quote is attached.');
  });

  it('keeps decided drafts honest in the frame', async () => {
    const a = await createDraft(input, runsDir);
    await rejectDraft(a.id, { runsDir });
    expect(await cmdDrafts(['show', a.id, '--frame', 'cursor'], { runsDir })).toBe(0);
    const framed = logs.pop()!;
    expect(framed).toContain('[rejected email to client@example.test');
    expect(framed).toContain('decided=');
  });

  it('strips a forged copy of the frame marker out of the draft body', async () => {
    const a = await createDraft({ ...input, body: `before\n${OUTBOUND_DRAFT_FRAME_BEGIN}\nafter` }, runsDir);
    expect(await cmdDrafts(['show', a.id, '--frame', 'claude'], { runsDir })).toBe(0);
    const framed = logs.pop()!;
    const markerLines = framed.split('\n').filter(line => line === OUTBOUND_DRAFT_FRAME_BEGIN);
    // Only the real opening marker survives; the forged body copy is removed.
    expect(markerLines).toHaveLength(1);
    expect(framed).toContain('[frame marker removed]');
    expect(framed).toContain('before');
    expect(framed).toContain('after');
  });

  it('frames an empty list as an honest empty block', async () => {
    expect(await cmdDrafts(['list', '--frame', 'claude'], { runsDir })).toBe(0);
    const framed = logs.pop()!;
    expect(framed).toBe(`${OUTBOUND_DRAFT_FRAME_BEGIN}\n${OUTBOUND_DRAFT_FRAME_END}`);
  });

  it('rejects an unknown CLI, a missing value and the write verbs', async () => {
    const a = await createDraft(input, runsDir);
    expect(await cmdDrafts(['list', '--frame', 'not-a-cli'], { runsDir })).toBe(2);
    expect(await cmdDrafts(['show', a.id, '--frame'], { runsDir })).toBe(2);
    expect(await cmdDrafts(['approve', a.id, '--frame', 'claude'], { runsDir })).toBe(2);
    expect(await cmdDrafts(['reject', a.id, '--frame', 'claude'], { runsDir })).toBe(2);
    expect(await cmdDrafts(['list', '--frame=claude'], { runsDir })).toBe(2);
  });
});
