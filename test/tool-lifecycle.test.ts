/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  foldVerseToolCallEvents, syncToolCallTelemetry,
} from '../src/core/metrics/tool-lifecycle.js';
import { readTelemetry } from '../src/core/metrics/telemetry.js';

const USE = '2026-10-28T10:00:00.000Z';
const RESULT = '2026-10-28T10:00:02.500Z';

const use = (over: Record<string, unknown> = {}) => JSON.stringify({
  seq: 1, at: USE, type: 'tool-use', turnId: 't1', toolUseId: 'u1', name: 'Bash', input: { command: 'ls' }, ...over,
});
const result = (over: Record<string, unknown> = {}) => JSON.stringify({
  seq: 2, at: RESULT, type: 'tool-result', turnId: 't1', toolUseId: 'u1', output: 'ok', isError: false, ...over,
});
const ATTR = { sessionId: 'sess-1', agent: 'claude', model: 'claude-opus' };

describe('foldVerseToolCallEvents', () => {
  it('pairs a tool-use with its tool-result into one candidate', () => {
    const fold = foldVerseToolCallEvents(`${use()}\n${result()}\n`, ATTR);
    expect(fold.candidates).toHaveLength(1);
    expect(fold.candidates[0]).toMatchObject({
      kind: 'tool.called', sessionId: 'sess-1', agent: 'claude', model: 'claude-opus',
      ts: USE, tool: 'Bash', ok: true, ms: 2500,
    });
    expect(fold.unpaired).toBe(0);
  });

  it('marks isError results ok:false and omits ms when the result stamp is unparseable', () => {
    const fold = foldVerseToolCallEvents(`${use()}\n${result({ isError: true, at: 'not-a-date' })}\n`, ATTR);
    expect(fold.candidates).toHaveLength(1);
    expect(fold.candidates[0]).toMatchObject({ ok: false });
    expect(fold.candidates[0]).not.toHaveProperty('ms');
  });

  it('skips unpaired uses and results without a use, counting both', () => {
    const fold = foldVerseToolCallEvents(
      `${use()}\n${use({ toolUseId: 'u2', seq: 3 })}\n${result()}\n${result({ toolUseId: 'u3', seq: 4 })}\n`,
      ATTR,
    );
    expect(fold.candidates).toHaveLength(1);
    expect(fold.uses).toBe(2);
    expect(fold.results).toBe(2);
    expect(fold.unpaired).toBe(1);
  });

  it('pairs by turnId+toolUseId so id reuse across turns stays separate', () => {
    const fold = foldVerseToolCallEvents(
      [
        use({ turnId: 't1', toolUseId: 'u1', seq: 1 }),
        result({ turnId: 't1', toolUseId: 'u1', seq: 2 }),
        use({ turnId: 't2', toolUseId: 'u1', seq: 3, at: '2026-10-28T11:00:00.000Z' }),
        result({ turnId: 't2', toolUseId: 'u1', seq: 4, at: '2026-10-28T11:00:01.000Z' }),
      ].join('\n'),
      ATTR,
    );
    expect(fold.candidates).toHaveLength(2);
    expect(fold.candidates.map((c) => c.ts)).toEqual([
      '2026-10-28T10:00:00.000Z', '2026-10-28T11:00:00.000Z',
    ]);
  });

  it('skips malformed lines, non-tool events, bad stamps and non-boolean isError', () => {
    const fold = foldVerseToolCallEvents(
      [
        'not json',
        JSON.stringify({ seq: 1, at: USE, type: 'text-delta', text: 'hi' }),
        use({ at: 'garbage' }),
        result({ toolUseId: 'uX', isError: 'yes' }),
        use({ toolUseId: 'u2', name: '' }),
        `${use({ toolUseId: 'u4' })}\n${result({ toolUseId: 'u4' })}`,
      ].join('\n'),
      ATTR,
    );
    expect(fold.candidates).toHaveLength(1);
    expect(fold.candidates[0].tool).toBe('Bash');
    expect(fold.invalidResults).toBe(1);
    expect(fold.uses).toBe(3); // every tool-use row counts, even ones skipped before pairing
  });

  it('never emits tool arguments or outputs — only name, verdict, duration', () => {
    const fold = foldVerseToolCallEvents(
      `${use({ input: { command: 'rm -rf /' } })}\n${result({ output: 'secret-output' })}\n`,
      ATTR,
    );
    const serialized = JSON.stringify(fold.candidates);
    expect(serialized).not.toContain('rm -rf');
    expect(serialized).not.toContain('secret-output');
  });
});

describe('syncToolCallTelemetry', () => {
  let directory: string;
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };

  const writeLog = (id: string, name: string, text: string): void => {
    const dir = join(directory, 'verse', 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}${name}`), text);
  };

  beforeEach(() => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'tool-lifecycle-')));
    chmodSync(directory, 0o700);
    home = join(directory, 'home');
    mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
    chmodSync(home, 0o700);
    process.env.HOME = home;
  });
  afterEach(() => {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.ASHLR_HOME === undefined) delete process.env.ASHLR_HOME; else process.env.ASHLR_HOME = saved.ASHLR_HOME;
    rmSync(directory, { recursive: true, force: true });
  });

  const meta = (engine = 'claude', model: string | null = 'claude-opus') =>
    new Map([['sess-1', { engine, model }]]);

  it('reports missing when the sessions dir does not exist', async () => {
    const result = await syncToolCallTelemetry({ verseDir: join(directory, 'verse') });
    expect(result.state).toBe('missing');
    expect(result.recorded).toBe(0);
  });

  it('folds paired calls into the telemetry journal with session attribution', async () => {
    writeLog('sess-1', '.events.jsonl', `${use()}\n${result()}\n`);
    const sync = await syncToolCallTelemetry({
      verseDir: join(directory, 'verse'), sessionMetadata: meta(),
    });
    expect(sync.state).toBe('read');
    expect(sync.recorded).toBe(1);
    const rows = readTelemetry().filter((e) => e.kind === 'tool.called');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 'sess-1', agent: 'claude', model: 'claude-opus',
      tool: 'Bash', ok: true, ms: 2500, ts: USE,
    });
  });

  it('is idempotent — a second sync records nothing new', async () => {
    writeLog('sess-1', '.events.jsonl', `${use()}\n${result()}\n`);
    const opts = { verseDir: join(directory, 'verse'), sessionMetadata: meta() };
    await syncToolCallTelemetry(opts);
    const second = await syncToolCallTelemetry(opts);
    expect(second.skippedRecorded).toBe(1);
    expect(second.recorded).toBe(0);
    expect(readTelemetry().filter((e) => e.kind === 'tool.called')).toHaveLength(1);
  });

  it('attributes agent unknown when the session record cannot be read', async () => {
    writeLog('sess-1', '.events.jsonl', `${use()}\n${result()}\n`);
    const sync = await syncToolCallTelemetry({
      verseDir: join(directory, 'verse'),
      sessionMetadata: new Map([['sess-1', null]]),
    });
    expect(sync.recorded).toBe(1);
    const row = readTelemetry().find((e) => e.kind === 'tool.called');
    expect(row?.agent).toBe('unknown');
    expect(row).not.toHaveProperty('model');
  });

  it('reads archive logs and ignores non-event files and bad session ids', async () => {
    writeLog('sess-1', '.events.archive.jsonl', `${use()}\n${result()}\n`);
    writeLog('sess-1', '.json', '{}');
    writeLog('bad id!', '.events.jsonl', `${use()}\n${result()}\n`);
    writeLog('sess-2', '.launch.json', '{}');
    const sync = await syncToolCallTelemetry({
      verseDir: join(directory, 'verse'), sessionMetadata: meta(),
    });
    expect(sync.filesScanned).toBe(1);
    expect(sync.sessions).toBe(1);
    expect(sync.recorded).toBe(1);
  });

  it('honors maxLogFiles by scanning hottest logs first', async () => {
    writeLog('sess-1', '.events.jsonl', `${use()}\n${result()}\n`);
    writeLog('sess-2', '.events.jsonl', `${use({ toolUseId: 'u9' })}\n${result({ toolUseId: 'u9' })}\n`);
    const sync = await syncToolCallTelemetry({
      verseDir: join(directory, 'verse'), maxLogFiles: 1,
      sessionMetadata: new Map([
        ['sess-1', { engine: 'claude', model: null }],
        ['sess-2', { engine: 'codex', model: null }],
      ]),
    });
    expect(sync.filesScanned).toBe(1);
    expect(sync.sessions).toBe(1);
    expect(sync.recorded).toBe(1);
  });

  it('caps emitted candidates and counts the overflow', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 3; i++) {
      const at = `2026-10-28T10:00:0${i}.000Z`;
      const atResult = `2026-10-28T10:00:0${i}.500Z`;
      lines.push(use({ toolUseId: `u${i}`, seq: i * 2 + 1, at }));
      lines.push(result({ toolUseId: `u${i}`, seq: i * 2 + 2, at: atResult }));
    }
    writeLog('sess-1', '.events.jsonl', `${lines.join('\n')}\n`);
    const sync = await syncToolCallTelemetry({
      verseDir: join(directory, 'verse'), maxCandidates: 2, sessionMetadata: meta(),
    });
    expect(sync.candidates).toBe(2);
    expect(sync.capped).toBe(1);
    expect(sync.recorded).toBe(2);
  });
});
