import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  compressorOutcomesBacklogItems,
  foldCompressorOutcomes,
  parseCompressorOutcomeLine,
  COMPRESSOR_OUTCOME_MIN_ROWS,
} from '../src/core/improve/compressor-outcomes-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
  delete process.env.ASHLR_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-compressor-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-28T12:00:00Z');
const iso = (daysAgo: number, hourOffset = 0): string =>
  new Date(NOW.getTime() - daysAgo * 86_400_000 + hourOffset * 3_600_000).toISOString();

/** One compressor-outcomes.jsonl row in the writer's recorded shape. */
const outcomeRow = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    agent: 'unknown', role: 'tier3_contextCollapse', triggeredAt: iso(1),
    tokensSaved: 1200, costImpactUsd: 0.004, queryLatencyMs: 0, ...over,
  });

/** Write <root>/.ashlr/compressor-outcomes.jsonl and return the journal path. */
const writeJournal = (root: string, text: string): string => {
  const dir = path.join(home, root, '.ashlr');
  fs.mkdirSync(dir, { recursive: true });
  const journal = path.join(dir, 'compressor-outcomes.jsonl');
  fs.writeFileSync(journal, text);
  return journal;
};

/** A window of `n` valid rows: `dominant` rows on one role, the rest spread, all agent 'unknown' unless overridden. */
const windowRows = (n: number, dominantRole: string, agent = 'unknown'): string => {
  const rows: string[] = [];
  const dominantCount = Math.ceil(n * 0.6);
  const roles = ['tier1_autoCompact', 'tier2_snipCompact', 'tier3_contextCollapse', 'tier4_treeCompact'];
  for (let i = 0; i < n; i++) {
    const role = i < dominantCount ? dominantRole : roles[(i + dominantRole.length) % roles.length]!;
    rows.push(outcomeRow({ agent, role, triggeredAt: iso(1 + (i % 20)) }));
  }
  return rows.join('\n') + '\n';
};

describe('parseCompressorOutcomeLine', () => {
  it('accepts the recorded shape and preserves values exactly', () => {
    const row = parseCompressorOutcomeLine(outcomeRow({ agent: 'claude', role: 'tier2_snipCompact', tokensSaved: 0, costImpactUsd: 0 }));
    expect(row).toMatchObject({ agent: 'claude', role: 'tier2_snipCompact', tokensSaved: 0, costImpactUsd: 0, queryLatencyMs: 0 });
    expect(row?.triggeredAtMs).toBe(Date.parse(iso(1)));
  });

  it.each([
    ['not json', '{nope'],
    ['a JSON array', '[1,2]'],
    ['missing agent', JSON.stringify({ role: 'r', triggeredAt: iso(1), tokensSaved: 1, costImpactUsd: 0, queryLatencyMs: 0 })],
    ['empty role', JSON.stringify({ agent: 'a', role: ' ', triggeredAt: iso(1), tokensSaved: 1, costImpactUsd: 0, queryLatencyMs: 0 })],
    ['unparseable timestamp', JSON.stringify({ agent: 'a', role: 'r', triggeredAt: 'soon', tokensSaved: 1, costImpactUsd: 0, queryLatencyMs: 0 })],
    ['negative measure', JSON.stringify({ agent: 'a', role: 'r', triggeredAt: iso(1), tokensSaved: -1, costImpactUsd: 0, queryLatencyMs: 0 })],
    ['string measure', JSON.stringify({ agent: 'a', role: 'r', triggeredAt: iso(1), tokensSaved: '12', costImpactUsd: 0, queryLatencyMs: 0 })],
    ['missing measure', JSON.stringify({ agent: 'a', role: 'r', triggeredAt: iso(1), tokensSaved: 1, costImpactUsd: 0 })],
  ])('rejects %s', (_label, line) => {
    expect(parseCompressorOutcomeLine(line)).toBeNull();
  });
});

describe('foldCompressorOutcomes', () => {
  it('folds in-window rows, skips stale ones and counts corrupt lines', () => {
    const text = [
      outcomeRow({ role: 'tier3_contextCollapse', triggeredAt: iso(2) }),
      outcomeRow({ role: 'tier3_contextCollapse', triggeredAt: iso(40) }), // outside the 30d window
      outcomeRow({ role: 'tier1_autoCompact', agent: 'devin', triggeredAt: iso(3) }),
      '{broken',
      '',
    ].join('\n');
    const fold = foldCompressorOutcomes(text, NOW.getTime());
    expect(fold.rows).toBe(2);
    expect(fold.roles.get('tier3_contextCollapse')).toBe(1);
    expect(fold.roles.get('tier1_autoCompact')).toBe(1);
    expect(fold.agents.get('unknown')).toBe(1);
    expect(fold.agents.get('devin')).toBe(1);
    expect(fold.corrupt).toBe(1);
    expect(fold.tokensSaved).toBe(2400);
    expect(fold.costImpactUsd).toBeCloseTo(0.008);
  });
});

describe('compressorOutcomesBacklogItems', () => {
  it('emits role-dominant and agent-unattributed items at the recurring bars', async () => {
    const journalText = windowRows(COMPRESSOR_OUTCOME_MIN_ROWS + 4, 'tier3_contextCollapse');
    const items = await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', journalText, now: NOW });
    expect(items.map((i) => i.id).sort()).toEqual([
      'fleet-compressor-outcome-agent-unattributed',
      'fleet-compressor-outcome-role-dominant-tier3_contextCollapse',
    ]);
    for (const item of items) {
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'fleet-compressor-outcomes' });
    }
    const role = items.find((i) => i.id.includes('role-dominant'))!;
    expect(role.prompt).toContain('tier3_contextCollapse');
    expect(role.prompt).toContain('compressor-outcomes.jsonl');
    expect(role.prompt).toContain('no-change');
    const agent = items.find((i) => i.id.includes('agent-unattributed'))!;
    expect(agent.prompt).toContain("agent 'unknown'");
    expect(agent.prompt).toContain('attribution');
  });

  it('suppresses role-dominant when the mix is spread and agent-unattributed when agents are recorded', async () => {
    // 24 rows spread across four roles (6 each — no dominant), all attributed.
    const roles = ['tier1_autoCompact', 'tier2_snipCompact', 'tier3_contextCollapse', 'tier4_treeCompact'];
    const rows = Array.from({ length: 24 }, (_, i) =>
      outcomeRow({ agent: `agent-${i % 4}`, role: roles[i % 4]!, triggeredAt: iso(1 + (i % 20)) })).join('\n') + '\n';
    expect(await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', journalText: rows, now: NOW })).toEqual([]);
  });

  it('stays quiet below the volume bar unless corrupt lines alone reach their bar', async () => {
    const sparse = windowRows(COMPRESSOR_OUTCOME_MIN_ROWS - 1, 'tier3_contextCollapse');
    expect(await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', journalText: sparse, now: NOW })).toEqual([]);

    const corrupt = Array.from({ length: 12 }, () => '{torn').join('\n') + '\n';
    const items = await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', journalText: corrupt, now: NOW });
    expect(items.map((i) => i.id)).toEqual(['fleet-compressor-outcome-corrupt-lines']);
    expect(items[0]!.prompt).toContain('12');
  });

  it('emits nothing for another repository, a missing journal or an unreadable path', async () => {
    const journalText = windowRows(COMPRESSOR_OUTCOME_MIN_ROWS + 4, 'tier3_contextCollapse');
    expect(await compressorOutcomesBacklogItems({ repo: 'ashlrai/other', journalText, now: NOW })).toEqual([]);
    expect(await compressorOutcomesBacklogItems({ repo: 'other-owner/phantom', journalText, now: NOW })).toEqual([]);
    expect(await compressorOutcomesBacklogItems({
      repo: 'ashlrai/phantom', journalPath: path.join(home, 'no-such-dir', 'compressor-outcomes.jsonl'), now: NOW,
    })).toEqual([]);
    const dirAsFile = path.join(home, 'dir-journal');
    fs.mkdirSync(dirAsFile);
    expect(await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', journalPath: dirAsFile, now: NOW })).toEqual([]);
    const caseItems = await compressorOutcomesBacklogItems({
      repo: 'AshlrAI/Phantom', journalText, now: NOW,
    });
    expect(caseItems.map((i) => i.id).sort()).toEqual([
      'fleet-compressor-outcome-agent-unattributed',
      'fleet-compressor-outcome-role-dominant-tier3_contextCollapse',
    ]);
    expect(caseItems.every((i) => i.repo === 'AshlrAI/Phantom')).toBe(true);
  });

  it('reads the default <home>/.ashlr journal path and honours $ASHLR_HOME', async () => {
    writeJournal('runs-home', windowRows(COMPRESSOR_OUTCOME_MIN_ROWS + 4, 'tier4_treeCompact'));
    const items = await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', homeDir: path.join(home, 'runs-home'), now: NOW });
    expect(items.map((i) => i.id)).toContain('fleet-compressor-outcome-role-dominant-tier4_treeCompact');

    // $ASHLR_HOME (absolute) wins over the homeDir default spelling.
    const relocated = path.join(home, 'relocated');
    fs.mkdirSync(relocated, { recursive: true });
    fs.writeFileSync(path.join(relocated, 'compressor-outcomes.jsonl'), windowRows(COMPRESSOR_OUTCOME_MIN_ROWS + 4, 'tier2_snipCompact'));
    process.env.ASHLR_HOME = relocated;
    try {
      const relocatedItems = await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', homeDir: path.join(home, 'runs-home'), now: NOW });
      expect(relocatedItems.map((i) => i.id)).toContain('fleet-compressor-outcome-role-dominant-tier2_snipCompact');
    } finally {
      delete process.env.ASHLR_HOME;
    }
  });

  it('derives stable ids across refreshes and dedupes through discovery', async () => {
    const journalText = windowRows(COMPRESSOR_OUTCOME_MIN_ROWS + 4, 'tier3_contextCollapse');
    const first = await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', journalText, now: NOW });
    const second = await compressorOutcomesBacklogItems({ repo: 'ashlrai/phantom', journalText, now: NOW });
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeGreaterThan(0);
  });

  it('appends compressor items through discovery and dedupes on refresh', async () => {
    const savedRuns = process.env.ASHLR_RUNS_DIR;
    process.env.ASHLR_RUNS_DIR = path.join(home, '.ashlr-runs');
    try {
      // discoverBacklog anchors the fold at the real clock; stamp rows
      // relative to it inside the 30-day window.
      const recent = (daysAgo: number): string => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
      const rows = Array.from({ length: COMPRESSOR_OUTCOME_MIN_ROWS + 4 }, (_, i) =>
        JSON.stringify({
          agent: 'unknown',
          role: i % 5 === 0 ? 'tier1_autoCompact' : 'tier3_contextCollapse',
          triggeredAt: recent(1 + (i % 20)), tokensSaved: 500, costImpactUsd: 0.001, queryLatencyMs: 0,
        })).join('\n') + '\n';
      writeJournal('', rows);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const tagged = first.items.filter((i) => i.id.startsWith('fleet-compressor-outcome-'));
      expect(tagged.map((i) => i.id).sort()).toEqual([
        'fleet-compressor-outcome-agent-unattributed',
        'fleet-compressor-outcome-role-dominant-tier3_contextCollapse',
      ]);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(tagged)).toBe(2);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-compressor-outcome-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-compressor-outcome-'))).toHaveLength(2);
    } finally {
      if (savedRuns === undefined) delete process.env.ASHLR_RUNS_DIR;
      else process.env.ASHLR_RUNS_DIR = savedRuns;
    }
  });
});
