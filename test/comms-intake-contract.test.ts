import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMS_INTAKE_MAX_MESSAGES, intakeCommsInbox } from '../src/core/comms-agent/intake.js';
import { appendArchive, commsDir, readInbox } from '../src/core/comms-agent/store.js';

let runs: string;
beforeEach(() => { runs = mkdtempSync(join(tmpdir(), 'comms-intake-')); });
afterEach(() => rmSync(runs, { recursive: true, force: true }));

const msg = (id: string, extra: Record<string, unknown> = {}) => ({ id, transport: 'email', from: 'a@example.com', subject: 's', body: 'b', ...extra });

describe('intakeCommsInbox', () => {
  it('rejects documents that are not comms inboxes and writes nothing', async () => {
    await expect(intakeCommsInbox(runs, { nope: true })).rejects.toThrow('not a Comms inbox document');
    await expect(intakeCommsInbox(runs, { messages: [msg('1', { transport: 'carrier-pigeon' })] })).rejects.toThrow('not a Comms inbox document');
    expect((await readInbox(runs)).messages).toEqual([]);
  });

  it('enforces the batch cap', async () => {
    const messages = Array.from({ length: COMMS_INTAKE_MAX_MESSAGES + 1 }, (_, i) => msg(`m${i}`));
    await expect(intakeCommsInbox(runs, { messages })).rejects.toThrow(String(COMMS_INTAKE_MAX_MESSAGES));
  });

  it('accepts new mail, keeps unused fields, and trims ids', async () => {
    const result = await intakeCommsInbox(runs, { messages: [msg('  m1  ', { custom: 'kept' })] });
    expect(result).toEqual({ accepted: 1, duplicates: 0, pending: 1, archiveSkipped: 0 });
    const inbox = await readInbox(runs);
    expect(inbox.messages[0]!.id).toBe('m1');
    expect(inbox.rows[0]).toMatchObject({ id: 'm1', custom: 'kept' });
    if (process.platform !== 'win32') expect(statSync(join(commsDir(runs), 'inbox.json')).mode & 0o077).toBe(0);
  });

  it('is idempotent: a retried drop adds nothing and does not rewrite the inbox', async () => {
    const doc = { messages: [msg('m1'), msg('m2')] };
    await intakeCommsInbox(runs, doc);
    const file = join(commsDir(runs), 'inbox.json');
    const before = statSync(file).mtimeMs;
    await new Promise(r => setTimeout(r, 20));
    const again = await intakeCommsInbox(runs, doc);
    expect(again).toEqual({ accepted: 0, duplicates: 2, pending: 2, archiveSkipped: 0 });
    expect(statSync(file).mtimeMs).toBe(before);
  });

  it('dedupes repeats inside one document, and ids that differ only by padding', async () => {
    const result = await intakeCommsInbox(runs, { messages: [msg('m1'), msg(' m1 '), msg('m2')] });
    expect(result).toMatchObject({ accepted: 2, duplicates: 1, pending: 2 });
  });

  it('never resurrects an archived message', async () => {
    await appendArchive(runs, { id: 'old' });
    const result = await intakeCommsInbox(runs, { messages: [msg('old'), msg('fresh')] });
    expect(result).toMatchObject({ accepted: 1, duplicates: 1, pending: 1 });
    expect((await readInbox(runs)).messages.map(m => m.id)).toEqual(['fresh']);
  });

  it('merges into existing pending mail in order', async () => {
    await intakeCommsInbox(runs, { messages: [msg('a')] });
    const result = await intakeCommsInbox(runs, { messages: [msg('b'), msg('c')] });
    expect(result.pending).toBe(3);
    expect((await readInbox(runs)).messages.map(m => m.id)).toEqual(['a', 'b', 'c']);
  });
});
