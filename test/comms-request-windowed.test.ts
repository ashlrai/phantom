/**
 * Comms request queue coverage honesty — the request store is read through a
 * bounded newest-tail window, so a large requests.jsonl must be reported as
 * windowed everywhere a queue count is projected, never passed off as the
 * whole queue.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStatusText } from '../src/core/comms/telegram-channel.js';

let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), 'ashlr-comms-windowed-'));
  process.env.HOME = tmpHome;
});

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
});

function seedRequestsFile(contents: string): void {
  const dir = join(tmpHome, '.ashlr', 'comms');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'requests.jsonl'), contents, 'utf8');
}

describe('buildStatusText queue coverage', () => {
  it('marks the queue count as newest-tail-only when the store read was windowed', async () => {
    const live = { id: 'live', kind: 'test', type: 'question', text: 'live?', options: ['y'], status: 'pending', createdAt: new Date().toISOString() };
    seedRequestsFile(`${' '.repeat(8 * 1024 * 1024)}\n${JSON.stringify(live)}\n`);
    const text = await buildStatusText();
    expect(text).toContain('Queue: 1 pending (newest store tail only)');
  });

  it('prints a plain count when the store read covered the whole file', async () => {
    const live = { id: 'live', kind: 'test', type: 'question', text: 'live?', options: ['y'], status: 'pending', createdAt: new Date().toISOString() };
    seedRequestsFile(`${JSON.stringify(live)}\n`);
    const text = await buildStatusText();
    expect(text).toContain('Queue: 1 pending');
    expect(text).not.toContain('newest store tail only');
  });

  it('marks the queue count as a floor when the store read skipped damaged rows', async () => {
    const live = { id: 'live', kind: 'test', type: 'question', text: 'live?', options: ['y'], status: 'pending', createdAt: new Date().toISOString() };
    seedRequestsFile(`${JSON.stringify(live)}\n{not json\nnull\n`);
    const text = await buildStatusText();
    expect(text).toContain('Queue: 1 pending (2 damaged rows skipped)');
  });
});
