import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it } from 'vitest';
import { readHandoffFiles } from '../src/core/fleet/handoff-files.js';
import { createFleetHandoffsApi, VERSE_FLEET_HANDOFFS_PATH } from '../src/core/verse/fleet-handoffs-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
it('reports absent, empty, populated, unavailable and partial reads truthfully', async () => {
  const root = await mkdtemp(join(tmpdir(), 'handoff-truth-')); roots.push(root);
  async function call(fail?: string) {
    const readDir = (async (...args: Parameters<typeof readdir>) => {
      if (String(args[0]).endsWith(fail ?? '\0')) throw new Error('private path');
      return readdir(...args);
    }) as typeof readdir;
    const api = createFleetHandoffsApi({ runsDir: root, ...(fail ? { read: dir => readHandoffFiles(dir, readDir) } : {}) });
    let body = '';
    const res = { writeHead() { return this; }, end(text: string) { body = text; } } as unknown as ServerResponse;
    await api({ cfg: {}, allowDispatch: true } as VerseApiContext, new PassThrough() as unknown as IncomingMessage, res, VERSE_FLEET_HANDOFFS_PATH, 'GET');
    expect(body).not.toContain(root);
    expect(body).not.toContain('private path');
    return JSON.parse(body);
  }
  expect((await call()).state).toBe('absent');
  expect((await call()).coverage).toEqual({ matched: 0, omitted: 0 });
  await mkdir(join(root, 'handoff', 'good'), { recursive: true });
  expect((await call()).handoffs).toEqual([]);
  await writeFile(join(root, 'handoff', 'good', 'note.md'), 'retained context');
  const populated = await call();
  expect(populated.handoffs[0].preview).toBe('retained context');
  expect(populated.coverage).toEqual({ matched: 1, omitted: 0 });
  const unavailable = await call('handoff');
  expect(unavailable.state).toBe('unavailable');
  expect(unavailable.coverage).toEqual({ matched: null, omitted: null });
  await mkdir(join(root, 'handoff', 'bad'));
  const partial = await call('bad');
  expect(partial.state).toBe('partial');
  expect(partial.handoffs).toHaveLength(1);
  // A folder that cannot be enumerated makes the total unknown, never a floor.
  expect(partial.coverage).toEqual({ matched: null, omitted: null });
});
