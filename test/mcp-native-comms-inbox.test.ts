/**
 * `ashlr_comms_inbox` — the native-gateway read of the ranked unified comms
 * inbox (`phm comms inbox`, `fleet_comms_inbox`, GET /api/verse/comms/inbox).
 * The tool shares the core parseUnifiedInboxToolArgs + readUnifiedInboxTool
 * pair `fleet_comms_inbox` re-exports, so argument gates and the
 * comms.unified-inbox.v1 projection can never drift from the fleet surface.
 * Hermetic: the runs root resolves through fixedOwnerRunsDir() to the
 * worker's relocated HOME.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { fixedOwnerRunsDir } from '../src/core/comms/owner-channel.js';

const text = (result: { content: Array<{ type: string; text?: string }> }): string =>
  result.content.map(part => part.type === 'text' ? part.text ?? '' : '').join('');

interface InboxResult {
  schema?: string;
  unavailable?: boolean;
  total?: number;
  omitted?: number;
  filter?: Record<string, unknown>;
  items: Array<{ id: string; source: string; kind: string; title: string | null }>;
}

describe('ashlr_comms_inbox', () => {
  afterEach(() => {
    rmSync(join(fixedOwnerRunsDir(), 'NEEDS-MASON.md'), { force: true });
  });

  it('is registered as a read tool with the unified-inbox argument set', () => {
    const tool = listNativeTools().find(candidate => candidate.name === 'ashlr_comms_inbox');
    expect(tool).toBeDefined();
    expect(nativeToolSafety('ashlr_comms_inbox')).toBe('read');
    expect(Object.keys((tool!.inputSchema as { properties: Record<string, unknown> }).properties))
      .toEqual(['limit', 'source', 'kind', 'severity', 'priority', 'blocking', 'id', 'job', 'key', 'repo', 'since', 'before', 'contains', 'channel', 'topic']);
  });

  it('refuses malformed arguments before any store read', async () => {
    for (const args of [
      { limit: 0 }, { limit: 201 }, { limit: 1.5 }, { limit: '5' },
      { source: 'bogus' }, { source: 5 },
      { kind: 'bogus' }, { kind: 'BUS-WORK' },
      { severity: 'critical' }, { severity: true },
      // The attention-priority vocabulary only — a bus envelope's P0..P3 band refuses.
      { priority: 'P0' }, { priority: 'NOW' }, { priority: true },
      { blocking: 'yes' }, { blocking: 1 },
      { id: '' }, { id: 'has space' }, { id: 'x'.repeat(257) },
      { job: '' }, { job: 'has space' }, { job: 'x'.repeat(129) },
      // The claim-key grammar every bus read's --key validates under.
      { key: '' }, { key: 'bogus' }, { key: 'repo:' }, { key: 'path:ashlrai/phantom' }, { key: 5 },
      // The owner/name slug grammar every bus read's --repo validates under.
      { repo: '' }, { repo: 'phantom' }, { repo: 'ashlrai/phantom/extra' }, { repo: 'has space' }, { repo: 5 },
      { since: 'not-a-time' }, { since: '' }, { since: 1735689600000 },
      { before: 'not-a-time' }, { before: '' }, { before: true },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
      { channel: 'Eng' }, { channel: '-eng' }, { channel: 'x'.repeat(33) }, { channel: 5 },
      { topic: 'Eng' }, { topic: '-eng' }, { topic: 'x'.repeat(33) }, { topic: 5 },
      { unexpected: true }, { runsDir: '/tmp/decoy' }, { root: '/tmp/decoy' },
    ]) {
      const result = await callNativeTool('ashlr_comms_inbox', args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('serves the comms.unified-inbox.v1 projection and honors the shared filters', async () => {
    const runsDir = fixedOwnerRunsDir();
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    const marker = 'native-comms-inbox-marker-7f3a';
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), `- ${marker} needs a human decision\n`, { mode: 0o600 });

    const all = await callNativeTool('ashlr_comms_inbox', {});
    expect(all.isError).toBeUndefined();
    const page = JSON.parse(text(all)) as InboxResult;
    expect(page.schema).toBe('comms.unified-inbox.v1');
    expect(page.unavailable).toBeUndefined();
    const mine = page.items.filter(item => item.title !== null && item.title.includes(marker));
    expect(mine.length).toBeGreaterThan(0);
    expect(mine[0]!.source).toBe('needs-you');
    expect(mine[0]!.kind).toBe('needs-you');

    // The same filter dimensions fleet_comms_inbox and the CLI flags share:
    // source keeps one store's items, contains searches title/detail, and the
    // applied filter echoes on the result while sources stay unfiltered truth.
    const filtered = await callNativeTool('ashlr_comms_inbox', { source: 'needs-you', contains: marker });
    expect(filtered.isError).toBeUndefined();
    const filteredPage = JSON.parse(text(filtered)) as InboxResult;
    expect(filteredPage.filter).toEqual({ source: 'needs-you', contains: marker });
    expect(filteredPage.items.length).toBeGreaterThan(0);
    expect(filteredPage.items.every(item => item.source === 'needs-you')).toBe(true);
    expect(filteredPage.items.some(item => item.title !== null && item.title.includes(marker))).toBe(true);

    const noMatch = await callNativeTool('ashlr_comms_inbox', { contains: 'no-such-needle-zzz-9' });
    expect(noMatch.isError).toBeUndefined();
    const emptyPage = JSON.parse(text(noMatch)) as InboxResult;
    expect(emptyPage.items.every(item => item.title === null || !item.title.includes('no-such-needle-zzz-9'))).toBe(true);

    // limit caps the returned page while total still reports the matched count.
    const limited = await callNativeTool('ashlr_comms_inbox', { limit: 1 });
    expect(limited.isError).toBeUndefined();
    const limitedPage = JSON.parse(text(limited)) as InboxResult;
    expect(limitedPage.items.length).toBeLessThanOrEqual(1);
    expect(typeof limitedPage.total).toBe('number');
    expect(limitedPage.omitted).toBe(Math.max(0, (limitedPage.total ?? 0) - limitedPage.items.length));
  });
});
