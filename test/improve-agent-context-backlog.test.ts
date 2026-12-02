import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_CONTEXT_BACKLOG_MAX_ITEMS,
  AGENT_CONTEXT_MIN_UNITS,
  CONTEXT_NEAR_CAP_RATIO,
  agentContextBacklogItems,
  contextEvidence,
  foldAgentContextEvidence,
  parseAgentContextEntry,
  parseAgentContextPartition,
  type AgentContextRow,
  type AgentContextSummary,
} from '../src/core/improve/agent-context-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-agent-context-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const D1 = '2026-11-28';
const D2 = '2026-11-29';
const D3 = '2026-11-30';

/** A healthy local-context summary: under-cap ratios, hits injected, no loss. */
const HEALTHY: AgentContextSummary = {
  promptBudgetRatio: 0.4,
  truncated: false,
  droppedChars: 0,
  retrievalSource: 'local-context',
  hitCount: 2,
  injectedHitCount: 2,
  requestedLimit: 4,
};

const TRUNCATED: AgentContextSummary = {
  promptBudgetRatio: 1,
  truncated: true,
  droppedChars: 900,
  compressionSource: 'local-context',
  retrievalSource: 'local-context',
  hitCount: 2,
  injectedHitCount: 2,
  requestedLimit: 4,
};

const LAYERS_DROPPED: AgentContextSummary = {
  droppedLayers: ['memory', 'tool'],
  droppedChars: 640,
  compressionSource: 'prompt-budget',
  retrievalSource: 'local-context',
  hitCount: 1,
  injectedHitCount: 1,
  requestedLimit: 4,
};

const NEAR_CAP: AgentContextSummary = {
  promptBudgetRatio: 0.95,
  contextWindowRatio: 0.91,
  truncated: false,
  retrievalSource: 'local-context',
  hitCount: 3,
  injectedHitCount: 3,
  requestedLimit: 4,
};

const RETRIEVAL_EMPTY: AgentContextSummary = {
  retrievalSource: 'local-context',
  hitCount: 0,
  injectedHitCount: 0,
  requestedLimit: 4,
};

const RETRIEVAL_DROPPED: AgentContextSummary = {
  retrievalSource: 'genome',
  hitCount: 3,
  injectedHitCount: 0,
  candidateCount: 5,
  corpusEntries: 120,
};

/** Nest the flat parsed shape back into the journal's prompt/retrieval/compression blocks. */
const toJournalContext = (ctx: AgentContextSummary): Record<string, unknown> => ({
  prompt: {
    ...(ctx.promptBudgetRatio !== undefined ? { promptBudgetRatio: ctx.promptBudgetRatio } : {}),
    ...(ctx.contextWindowRatio !== undefined ? { contextWindowRatio: ctx.contextWindowRatio } : {}),
  },
  retrieval: {
    ...(ctx.retrievalSource !== undefined ? { source: ctx.retrievalSource } : {}),
    ...(ctx.hitCount !== undefined ? { hitCount: ctx.hitCount } : {}),
    ...(ctx.injectedHitCount !== undefined ? { injectedHitCount: ctx.injectedHitCount } : {}),
    ...(ctx.requestedLimit !== undefined ? { requestedLimit: ctx.requestedLimit } : {}),
    ...(ctx.candidateCount !== undefined ? { candidateCount: ctx.candidateCount } : {}),
    ...(ctx.corpusEntries !== undefined ? { corpusEntries: ctx.corpusEntries } : {}),
  },
  compression: {
    ...(ctx.compressionSource !== undefined ? { source: ctx.compressionSource } : {}),
    ...(ctx.truncated !== undefined ? { truncated: ctx.truncated } : {}),
    ...(ctx.droppedLayers !== undefined ? { droppedLayers: ctx.droppedLayers } : {}),
    ...(ctx.droppedChars !== undefined ? { droppedChars: ctx.droppedChars } : {}),
  },
});

const runRow = (day: string, hour: number, context: AgentContextSummary | null, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: 1,
    ts: `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`,
    actor: 'agent',
    kind: 'maintenance',
    outcome: 'ok',
    action: 'sandboxed-engine:run',
    summary: 'sandboxed-engine:run outcome=ok backend=local-coder source=goal ref=abc123def456',
    backend: 'local-coder',
    source: 'goal',
    tier: 'local',
    repo: 'ashlrai/phantom',
    ...(context === null ? {} : { runEventSummary: { runId: 'run-1', contextSummary: toJournalContext(context) } }),
    ...over,
  });

/** Three records across three UTC days — past both recurring bars for one cell. */
const recurring = (line: (day: string) => string): string[] => [line(D1), line(D2), line(D3)];
/** The same span for already-parsed rows feeding the pure fold. */
const recurringRow = (make: (day: string) => AgentContextRow): AgentContextRow[] => [make(D1), make(D2), make(D3)];

const actionsDirFor = async (name: string, files: Record<string, readonly string[]>): Promise<string> => {
  const dir = join(home, name);
  await mkdir(dir, { recursive: true });
  for (const [file, lines] of Object.entries(files)) {
    await writeFile(join(dir, file), lines.join('\n') + '\n');
  }
  return dir;
};

const row = (day: string, hour: number, context: AgentContextSummary | null, over: Partial<AgentContextRow> = {}): AgentContextRow => ({
  atMs: Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`),
  utcDay: day,
  actor: 'agent',
  kind: 'maintenance',
  action: 'sandboxed-engine:run',
  outcome: 'ok',
  backend: 'local-coder',
  source: 'goal',
  tier: 'local',
  repo: '',
  context,
  ...over,
});

describe('parseAgentContextEntry / parseAgentContextPartition', () => {
  it('accepts the writer contract and extracts the bounded context summary', () => {
    const parsed = parseAgentContextEntry(JSON.parse(runRow(D1, 8, TRUNCATED)));
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      action: 'sandboxed-engine:run', outcome: 'ok',
      backend: 'local-coder', source: 'goal', tier: 'local', utcDay: D1,
    });
    expect(parsed!.context).toMatchObject({
      promptBudgetRatio: 1, truncated: true, droppedChars: 900,
      compressionSource: 'local-context', retrievalSource: 'local-context',
      hitCount: 2, injectedHitCount: 2, requestedLimit: 4,
    });
    // schemaVersion 2 rows (token-evidence carriers) parse identically.
    const v2 = parseAgentContextEntry(JSON.parse(runRow(D1, 8, HEALTHY, { schemaVersion: 2 })));
    expect(v2).not.toBeNull();
    expect(v2!.context).not.toBeNull();
  });

  it('keeps valid rows whose context summary is absent or unusable', () => {
    // No runEventSummary at all — a valid row carrying no context evidence.
    const bare = parseAgentContextEntry(JSON.parse(runRow(D1, 8, null)));
    expect(bare).not.toBeNull();
    expect(bare!.context).toBeNull();
    // runEventSummary without contextSummary.
    const noContext = JSON.parse(runRow(D1, 8, null));
    noContext['runEventSummary'] = { runId: 'run-2', tokensIn: 10 };
    const parsedNoContext = parseAgentContextEntry(noContext);
    expect(parsedNoContext).not.toBeNull();
    expect(parsedNoContext!.context).toBeNull();
    // contextSummary present but not a record, or sub-blocks mistyped:
    // the row stays valid, the unusable fields simply stay absent.
    const weird = JSON.parse(runRow(D1, 8, null));
    weird['runEventSummary'] = { contextSummary: 'not-a-record' };
    expect(parseAgentContextEntry(weird)!.context).toBeNull();
    const mistyped = JSON.parse(runRow(D1, 8, null));
    mistyped['runEventSummary'] = {
      contextSummary: {
        prompt: { promptBudgetRatio: 'high', contextWindowRatio: 1.4 },
        compression: { truncated: 'yes', droppedLayers: 'memory', droppedChars: 'lots' },
        retrieval: { hitCount: 'zero', injectedHitCount: -1, requestedLimit: 'many', source: 7 },
      },
    };
    const parsedWeird = parseAgentContextEntry(mistyped)!;
    expect(parsedWeird.context).not.toBeNull();
    expect(parsedWeird.context).toEqual({
      contextWindowRatio: 1, // finite numbers clamp into the writer's [0,1] contract
    });
  });

  it('counts malformed and off-contract lines without guessing', () => {
    const { rows, invalidRows } = parseAgentContextPartition([
      'not json',
      '{"schemaVersion":1}',
      runRow(D1, 8, TRUNCATED),
      '',
      runRow(D2, 8, HEALTHY, { outcome: 'bogus' }),
      runRow(D3, 8, HEALTHY, { backend: 'not-an-engine' }),
    ].join('\n'));
    expect(rows).toHaveLength(1);
    expect(invalidRows).toBe(4);
  });
});

describe('contextEvidence', () => {
  it('derives each recorded adverse signal and nothing else', () => {
    expect(contextEvidence(row(D1, 8, HEALTHY))).toEqual([]);
    expect(contextEvidence(row(D1, 8, null))).toEqual([]);
    expect(contextEvidence(row(D1, 8, TRUNCATED))).toEqual([
      { signal: 'context-truncated', detail: 'local-context' },
    ]);
    expect(contextEvidence(row(D1, 8, LAYERS_DROPPED))).toEqual([
      { signal: 'context-layers-dropped', detail: 'memory,tool' },
    ]);
    expect(contextEvidence(row(D1, 8, NEAR_CAP))).toEqual([
      { signal: 'context-near-cap', detail: 'prompt-budget+context-window' },
    ]);
    expect(contextEvidence(row(D1, 8, RETRIEVAL_EMPTY))).toEqual([
      { signal: 'retrieval-empty', detail: 'local-context' },
    ]);
    expect(contextEvidence(row(D1, 8, RETRIEVAL_DROPPED))).toEqual([
      { signal: 'retrieval-dropped', detail: 'genome' },
    ]);
  });

  it('yields near-cap to the stronger overflow signals on the same row', () => {
    // A row at the cap AND truncated evidences truncation only — the
    // overflow is the recorded loss; near-cap is the pre-loss band.
    const both: AgentContextSummary = { ...NEAR_CAP, truncated: true, droppedChars: 10 };
    expect(contextEvidence(row(D1, 8, both))).toEqual([
      { signal: 'context-truncated', detail: '' },
    ]);
    const droppedAndCap: AgentContextSummary = { ...NEAR_CAP, droppedLayers: ['memory'] };
    expect(contextEvidence(row(D1, 8, droppedAndCap)).map((e) => e.signal)).toEqual(['context-layers-dropped']);
  });

  it('requires the journal to prove each retrieval signal', () => {
    // Zero hits without recorded demand is ambiguous — not evidence.
    expect(contextEvidence(row(D1, 8, { retrievalSource: 'local-context', hitCount: 0 }))).toEqual([]);
    // Hits found but injection count absent is unknown, not a drop.
    expect(contextEvidence(row(D1, 8, { hitCount: 2 }))).toEqual([]);
    // A recorded zero injectedHitCount with hits above zero is the drop.
    expect(contextEvidence(row(D1, 8, { hitCount: 2, injectedHitCount: 0 }))).toEqual([
      { signal: 'retrieval-dropped', detail: '' },
    ]);
  });

  it('counts the near-cap boundary itself and ignores just-below ratios', () => {
    expect(contextEvidence(row(D1, 8, { promptBudgetRatio: CONTEXT_NEAR_CAP_RATIO }))).toEqual([
      { signal: 'context-near-cap', detail: 'prompt-budget' },
    ]);
    expect(contextEvidence(row(D1, 8, { promptBudgetRatio: CONTEXT_NEAR_CAP_RATIO - 0.001 }))).toEqual([]);
    // A single crossed ratio names only that field.
    expect(contextEvidence(row(D1, 8, { promptBudgetRatio: 0.5, contextWindowRatio: 0.97 }))).toEqual([
      { signal: 'context-near-cap', detail: 'context-window' },
    ]);
  });
});

describe('foldAgentContextEvidence', () => {
  it('folds each signal cell at the recurring bars and lets one row feed several', () => {
    const lines = [
      ...recurring((d) => runRow(d, 8, TRUNCATED)),
      ...recurring((d) => runRow(d, 9, NEAR_CAP)),
      ...recurring((d) => runRow(d, 10, RETRIEVAL_EMPTY)),
      // Healthy rows and rows with no context block never evidence.
      ...recurring((d) => runRow(d, 11, HEALTHY)),
      ...recurring((d) => runRow(d, 12, null)),
    ];
    const { rows: parsed } = parseAgentContextPartition(lines.join('\n'));
    const folded = foldAgentContextEvidence(parsed, { nowMs: NOW_MS });
    expect(folded.records).toBe(15);
    expect(folded.contextRows).toBe(12);
    expect(folded.cells.map((c) => c.signal).sort()).toEqual([
      'context-near-cap',
      'context-truncated',
      'retrieval-empty',
    ]);
    const truncated = folded.cells.find((c) => c.signal === 'context-truncated')!;
    expect(truncated.units).toBe(AGENT_CONTEXT_MIN_UNITS);
    expect(truncated.days.size).toBe(3);
    expect(truncated.maxDroppedChars).toBe(900);
    const nearCap = folded.cells.find((c) => c.signal === 'context-near-cap')!;
    expect(nearCap.maxRatio).toBeCloseTo(0.95);
    const empty = folded.cells.find((c) => c.signal === 'retrieval-empty')!;
    expect(empty.maxRetrievalDemand).toBe(4);
  });

  it('splits cells on signal, detail and the recorded qualifiers', () => {
    const rows = [
      ...recurringRow((d) => row(d, 8, TRUNCATED)),
      // Same action, different backend → separate cell.
      ...recurringRow((d) => row(d, 8, TRUNCATED, { backend: 'llama-server' })),
      // Same signal, different dropped-layer detail → separate cell.
      ...recurringRow((d) => row(d, 9, { droppedLayers: ['base'] })),
    ];
    const folded = foldAgentContextEvidence(rows, { nowMs: NOW_MS });
    expect(folded.cells).toHaveLength(3);
    expect(folded.cells.filter((c) => c.backend === 'llama-server')).toHaveLength(1);
    expect(folded.cells.filter((c) => c.signal === 'context-layers-dropped')).toHaveLength(1);
  });

  it('stays quiet below the recurring bars and outside the window', () => {
    // Three records on ONE UTC day only.
    const oneDay = foldAgentContextEvidence(
      [row(D3, 8, TRUNCATED), row(D3, 9, TRUNCATED), row(D3, 10, TRUNCATED)],
      { nowMs: NOW_MS },
    );
    expect(oneDay.cells).toEqual([]);
    // Two records across two days — under the units bar.
    const two = foldAgentContextEvidence([row(D1, 8, TRUNCATED), row(D2, 8, TRUNCATED)], { nowMs: NOW_MS });
    expect(two.cells).toEqual([]);
    // Records outside the 14-day window never count.
    const ancient = foldAgentContextEvidence(
      [row('2026-11-10', 8, TRUNCATED), row('2026-11-11', 8, TRUNCATED), row('2026-11-12', 8, TRUNCATED), row('2026-11-13', 8, TRUNCATED)],
      { nowMs: NOW_MS },
    );
    expect(ancient.records).toBe(0);
    expect(ancient.outsideWindow).toBe(4);
    expect(ancient.cells).toEqual([]);
  });
});

describe('agentContextBacklogItems', () => {
  it('emits one item per recurring cell with stable ids, prompts and metadata', async () => {
    const dir = await actionsDirFor('context-all', {
      [`${D1}.jsonl`]: [
        runRow(D1, 8, TRUNCATED), runRow(D1, 9, NEAR_CAP), runRow(D1, 10, RETRIEVAL_EMPTY),
        runRow(D1, 11, HEALTHY), runRow(D1, 12, null),
      ],
      [`${D2}.jsonl`]: [runRow(D2, 8, TRUNCATED), runRow(D2, 9, NEAR_CAP), runRow(D2, 10, RETRIEVAL_EMPTY)],
      [`${D3}.jsonl`]: [runRow(D3, 8, TRUNCATED), runRow(D3, 9, NEAR_CAP), runRow(D3, 10, RETRIEVAL_EMPTY)],
      // Partitions outside the window and non-partition names are ignored.
      'notes.txt': ['ignored'],
      '2026-10-01.jsonl': [runRow('2026-10-01', 8, TRUNCATED), runRow('2026-10-01', 9, TRUNCATED), runRow('2026-10-01', 10, TRUNCATED)],
    });
    const items = await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.priority === 3 && i.area === 'agent-context' && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
    expect(items.every((i) => i.id.startsWith('agent-context-') && i.id.length <= 120)).toBe(true);

    const truncated = items.find((i) => i.prompt.includes('truncation'))!;
    const nearCap = items.find((i) => i.prompt.includes('near its cap') || i.prompt.includes('pressed against its cap'))!;
    const retrieval = items.find((i) => i.prompt.includes('retrieval misses'))!;
    expect(truncated.title).toContain('sandboxed-engine:run');
    expect(truncated.prompt).toContain('MAX_BUNDLE_CHARS');
    expect(truncated.prompt).toContain('900');
    expect(truncated.prompt).toContain('context summary');
    expect(truncated.prompt).toContain('no-change');
    expect(nearCap.prompt).toContain('0.950');
    expect(retrieval.prompt).toContain('recorded 0');
    expect(retrieval.prompt).toContain('recall()');
  });

  it('emits nothing below the bars, on missing dirs, or for another repository', async () => {
    // Below the units bar: two records across two days.
    const few = await actionsDirFor('context-few', {
      [`${D1}.jsonl`]: [runRow(D1, 8, TRUNCATED)],
      [`${D2}.jsonl`]: [runRow(D2, 8, TRUNCATED)],
    });
    expect(await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: few, now: new Date(NOW_MS) })).toEqual([]);

    // Below the days bar: three records on one UTC day.
    const oneDay = await actionsDirFor('context-oneday', {
      [`${D3}.jsonl`]: [runRow(D3, 8, TRUNCATED), runRow(D3, 9, TRUNCATED), runRow(D3, 10, TRUNCATED)],
    });
    expect(await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: oneDay, now: new Date(NOW_MS) })).toEqual([]);

    // Healthy rows only: recorded context is not evidence.
    const healthy = await actionsDirFor('context-healthy', {
      [`${D1}.jsonl`]: [runRow(D1, 8, HEALTHY)],
      [`${D2}.jsonl`]: [runRow(D2, 8, HEALTHY)],
      [`${D3}.jsonl`]: [runRow(D3, 8, HEALTHY)],
    });
    expect(await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: healthy, now: new Date(NOW_MS) })).toEqual([]);

    // Missing dir, empty dir, and a file where the dir should be.
    expect(await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: join(home, 'no-such'), now: new Date(NOW_MS) })).toEqual([]);
    const empty = await actionsDirFor('context-empty', {});
    expect(await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: empty, now: new Date(NOW_MS) })).toEqual([]);
    const file = join(home, 'context-file');
    await writeFile(file, 'x');
    expect(await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: file, now: new Date(NOW_MS) })).toEqual([]);

    // Garbage partitions are not evidence.
    const junk = await actionsDirFor('context-junk', { [`${D1}.jsonl`]: ['not json', '{"schemaVersion":1}'], [`${D2}.jsonl`]: ['also not json'] });
    expect(await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: junk, now: new Date(NOW_MS) })).toEqual([]);

    // Another repository never inherits this install's evidence.
    const dir = await actionsDirFor('context-repo', {
      [`${D1}.jsonl`]: [runRow(D1, 8, TRUNCATED)],
      [`${D2}.jsonl`]: [runRow(D2, 8, TRUNCATED)],
      [`${D3}.jsonl`]: [runRow(D3, 8, TRUNCATED)],
    });
    expect(await agentContextBacklogItems({ repo: 'ashlrai/other', agentActionsDirPath: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await agentContextBacklogItems({ repo: 'another-owner/phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await agentContextBacklogItems({ repo: 'AshlrAI/Phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) })).toHaveLength(1);
  });

  it('reads the writer-resolved agent-actions dir under the relocated home when no override is given', async () => {
    const dir = join(home, '.ashlr', 'agent-actions');
    await mkdir(dir, { recursive: true });
    for (const d of [D1, D2, D3]) {
      await writeFile(join(dir, `${d}.jsonl`), [runRow(d, 8, RETRIEVAL_EMPTY)].join('\n') + '\n');
    }
    const items = await agentContextBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('sandboxed-engine:run');
  });

  it('honours the item limit and derives stable ids across calls', async () => {
    const dir = await actionsDirFor('context-stable', {
      [`${D1}.jsonl`]: [runRow(D1, 8, TRUNCATED), runRow(D1, 9, NEAR_CAP), runRow(D1, 10, RETRIEVAL_EMPTY), runRow(D1, 11, RETRIEVAL_DROPPED)],
      [`${D2}.jsonl`]: [runRow(D2, 8, TRUNCATED), runRow(D2, 9, NEAR_CAP), runRow(D2, 10, RETRIEVAL_EMPTY), runRow(D2, 11, RETRIEVAL_DROPPED)],
      [`${D3}.jsonl`]: [runRow(D3, 8, TRUNCATED), runRow(D3, 9, NEAR_CAP), runRow(D3, 10, RETRIEVAL_EMPTY), runRow(D3, 11, RETRIEVAL_DROPPED)],
    });
    const opts = { repo: 'ashlrai/phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) };
    const first = await agentContextBacklogItems(opts);
    const second = await agentContextBacklogItems(opts);
    expect(first).toHaveLength(4);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const limited = await agentContextBacklogItems({ ...opts, limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited.length).toBeLessThanOrEqual(Math.min(AGENT_CONTEXT_BACKLOG_MAX_ITEMS, 25));
    // The retrieval-dropped prompt names the drop, not a miss.
    const dropped = first.find((i) => i.prompt.includes('dropped before injection'))!;
    expect(dropped.prompt).toContain('injectedHitCount');
    expect(dropped.prompt).toContain('120');
  });

  it('scrubs secret-shaped text out of journal strings before it reaches a prompt', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    const dir = await actionsDirFor('context-secret', {
      [`${D1}.jsonl`]: [runRow(D1, 8, { ...RETRIEVAL_EMPTY, retrievalSource: `local-context ${token}` })],
      [`${D2}.jsonl`]: [runRow(D2, 8, { ...RETRIEVAL_EMPTY, retrievalSource: `local-context ${token}` })],
      [`${D3}.jsonl`]: [runRow(D3, 8, { ...RETRIEVAL_EMPTY, retrievalSource: `local-context ${token}` })],
    });
    const items = await agentContextBacklogItems({ repo: 'ashlrai/phantom', agentActionsDirPath: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('appends agent-context items through discovery and dedupes on refresh', async () => {
    // discoverBacklog anchors the evidence window on the wall clock, so
    // the fixtures use days relative to real now — three distinct UTC
    // days inside the window, like the fixed-date fixtures above.
    const dayAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
    const iso = (d: number): string => `${dayAgo(d)}T08:00:00.000Z`;
    const truncated = (d: number): string => JSON.stringify({
      schemaVersion: 1, ts: iso(d), actor: 'agent', kind: 'maintenance', outcome: 'ok',
      action: 'sandboxed-engine:run',
      summary: 'sandboxed-engine:run outcome=ok backend=local-coder source=goal ref=abc123def456',
      backend: 'local-coder', source: 'goal', tier: 'local',
      runEventSummary: { contextSummary: { compression: { source: 'local-context', truncated: true, droppedChars: 500 } } },
    });
    const empty = (d: number): string => JSON.stringify({
      schemaVersion: 1, ts: iso(d), actor: 'agent', kind: 'maintenance', outcome: 'ok',
      action: 'sandboxed-engine:run',
      summary: 'sandboxed-engine:run outcome=ok backend=local-coder source=goal ref=abc123def456',
      backend: 'local-coder', source: 'goal', tier: 'local',
      runEventSummary: { contextSummary: { retrieval: { source: 'local-context', requestedLimit: 4, hitCount: 0, injectedHitCount: 0 } } },
    });
    const dir = join(home, '.ashlr', 'agent-actions');
    await mkdir(dir, { recursive: true });
    for (const d of [1, 2, 3]) {
      await writeFile(join(dir, `${dayAgo(d)}.jsonl`), [truncated(d), empty(d)].join('\n') + '\n');
    }
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const contextItems = first.items.filter((i) => i.id.startsWith('agent-context-'));
    expect(contextItems).toHaveLength(2);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(contextItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('agent-context-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('agent-context-'))).toHaveLength(2);
  });
});
