/**
 * Covers the disabled native MCP reply tool: `callNativeTool` covers its
 * registration, required arguments, KILL and the refusal while caller
 * authentication is unavailable. Replies post through the fleet CLI verbs.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed per test into a mkdtemp root;
 * requests are seeded through `appendBusInbox` and replies are read back
 * through `listBusInboxAfter` — the same projections the CLI verbs write
 * into. The before/after store comparison injects a clock.
 * No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { appendBusInbox, listBusInboxAfter, type BusInboxOptions } from '../src/core/fleet/bus-inbox.js';

const NAME = 'ashlr_agent_bus_reply';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-reply-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

// fleetRoot is assigned in beforeEach — resolve it per call, never at module load.
const options = (): BusInboxOptions => ({ root: fleetRoot });

const request = (id = 'req-1') => ({
  id, from: 'requester', to: 'worker', priority: 'P1' as const, ttl: 60_000,
  body: { task: 'fixture' },
});
function seedRequest(id = 'req-1', opts: BusInboxOptions = options()) {
  const posted = appendBusInbox(request(id), opts);
  if (posted.status !== 'posted') throw new Error(`seed ${posted.status}`);
}
function stored(id: string) {
  const page = listBusInboxAfter(0, 100, options());
  if (page.status !== 'ok') throw new Error(`read ${page.status}`);
  return page.messages.find(row => row.envelope.id === id)?.envelope;
}

describe('ashlr_agent_bus_reply registration', () => {
  it('is an append-class native tool with the reply argument set', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['requestId', 'replyId'], additionalProperties: false,
      properties: {
        requestId: { type: 'string' }, replyId: { type: 'string' },
        body: { type: 'object' }, pr: { type: 'integer' },
        head: { type: 'string' }, tests: { type: 'string' },
        artifact: { type: 'string' }, blocked: { type: 'string' },
      },
    });
  });

  it('description states the disabled reason and names the working CLI verbs', () => {
    const tool = listNativeTools().find(candidate => candidate.name === NAME)!;
    expect(tool.description).toContain('disabled until the caller can be authenticated as the request recipient');
    for (const verb of ['phm fleet bus-reply', 'phm fleet bus-reply-stdin', 'phm fleet work-result']) {
      expect(tool.description).toContain(verb);
    }
    expect(tool.description).toContain('never a posted receipt');
  });

  it('docs/MCP-TOOLS.md carries the exact source description (no catalog drift)', () => {
    const tool = listNativeTools().find(candidate => candidate.name === NAME)!;
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    const row = md.match(/^\| `ashlr_agent_bus_reply` \| (.+) \|$/m);
    expect(row, 'ashlr_agent_bus_reply catalog row').not.toBeNull();
    expect(row![1]).toBe(tool.description);
  });
});

describe('ashlr_agent_bus_reply argument gates', () => {
  it('refuses a missing requestId or replyId before any store read', async () => {
    for (const args of [{}, { requestId: 'req-1' }, { replyId: 'rep-1' }, { requestId: '', replyId: 'rep-1' }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('is refused on every call while the kill switch is engaged', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    seedRequest();
    const result = await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', body: { text: 'x' } });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('kill switch');
    expect(stored('rep-1')).toBeUndefined();
  });

  it('refuses a valid MCP reply before writing to the bus store', async () => {
    seedRequest();
    const observedAt = Date.now();
    const readOptions = { ...options(), now: () => observedAt };
    const before = listBusInboxAfter(0, 100, readOptions);
    expect(before.status).toBe('ok');
    const result = await callNativeTool(NAME, { requestId: 'req-1', replyId: 'rep-1', body: { text: 'done' } });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('until the caller can be authenticated as the request recipient');
    expect(result.content[0]!.text).toContain('phm fleet bus-reply');
    expect(listBusInboxAfter(0, 100, readOptions)).toEqual(before);
  });
});
