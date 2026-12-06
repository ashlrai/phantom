import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendInboxEntry, inboxWriteHealth } from '../src/core/fleet/mason-inbox.js';

let runsDir: string;
const inboxPath = (): string => join(runsDir, 'leader', 'MASON-INBOX.md');

beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'inbox-probe-'));
  await mkdir(join(runsDir, 'leader'));
});
afterEach(async () => { await rm(runsDir, { recursive: true, force: true }); });

describe('inbox write probe reasons', () => {
  it('reports a directory as write-failed and leaves it intact', async () => {
    await mkdir(inboxPath());
    expect(await appendInboxEntry('fake message', { runsDir })).toEqual({ ok: false, reason: 'write-failed' });
    expect((await stat(inboxPath())).isDirectory()).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('reports a read-only file as permission denied without changing it', async () => {
    await writeFile(inboxPath(), 'existing fake message');
    await chmod(inboxPath(), 0o444);
    expect(await appendInboxEntry('fake message', { runsDir })).toEqual({ ok: false, reason: 'inbox-permission-denied' });
    expect(await readFile(inboxPath(), 'utf8')).toBe('existing fake message');
  });

  it('maps a directory write failure to permission-denied in health', async () => {
    await mkdir(inboxPath());
    expect(await inboxWriteHealth(runsDir)).toBe('permission-denied');
  });
});
