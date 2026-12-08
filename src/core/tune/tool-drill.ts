/** Fixture-only tool drills. This module never invokes tools or models. */
import { digest } from './dataset.js';

export interface DrillFixture {
  id: string;
  prompt: string;
  expected: string;
}
export interface DrillTool {
  id: string;
  cli?: string;
  mcp?: string;
  fixtures: DrillFixture[];
}
export interface ToolDrill {
  id: string;
  tool: string;
  interface: 'cli' | 'mcp';
  prompt: string;
  expected: string;
}
export interface DrillAnswer {
  id: string;
  answer: string;
}
export interface DrillGradeRow {
  id: string;
  result: 'pass' | 'fail' | 'missing';
}
export interface DrillGradeReport {
  schema: 'tune.drill-grade.v1';
  drills: number;
  answered: number;
  passed: number;
  failed: number;
  missing: number;
  unmatchedAnswers: number;
  duplicateAnswers: number;
  verdicts: DrillGradeRow[];
}

/** Only explicitly supplied fixtures are used; no profile command is executed. */
export function generateToolDrills(tools: DrillTool[]): ToolDrill[] {
  if (tools.length > 1000) throw new Error('Tool limit exceeded');
  const ids = new Set<string>();
  const drills: ToolDrill[] = [];
  const valid = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 10_000;
  for (const tool of tools) {
    if (!valid(tool.id) || (!valid(tool.cli) && !valid(tool.mcp)) || !Array.isArray(tool.fixtures) || tool.fixtures.length > 1000) throw new Error('Invalid tool fixture');
    for (const fixture of tool.fixtures) {
      if (!fixture || !valid(fixture.id) || !valid(fixture.prompt) || !valid(fixture.expected)) throw new Error('Invalid drill fixture');
      const id = digest(JSON.stringify([tool.id, fixture.id]));
      if (ids.has(id)) throw new Error('Duplicate drill fixture');
      ids.add(id);
      drills.push({ id, tool: tool.id, interface: valid(tool.cli) ? 'cli' : 'mcp', prompt: fixture.prompt, expected: fixture.expected });
    }
  }
  return drills;
}

/** Exact matching is intentionally conservative; no model output is executed. */
export function gradeToolDrill(drill: ToolDrill, answer: string): boolean {
  return typeof answer === 'string' && answer.trim() === drill.expected.trim();
}

/** Bound on JSONL rows one drill file may carry; the CLI already bounds bytes. */
const MAX_DRILL_FILE_ROWS = 100_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function jsonlRows(raw: string): unknown[] {
  const rows = raw.split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line));
  if (rows.length > MAX_DRILL_FILE_ROWS) throw new Error('Drill file row bound exceeded');
  return rows;
}

/**
 * Parse a drills JSONL stream — one ToolDrill per line, the shape
 * generateToolDrills emits. Strict: every row must carry the full drill
 * shape and ids must be unique, so a malformed or ambiguous file refuses
 * rather than grading partial evidence. Extra fields are ignored.
 */
export function parseToolDrills(raw: string): ToolDrill[] {
  const drills: ToolDrill[] = [];
  const ids = new Set<string>();
  for (const row of jsonlRows(raw)) {
    if (!isRecord(row)) throw new Error('Invalid drill row');
    const id = row['id'];
    const tool = row['tool'];
    const iface = row['interface'];
    const prompt = row['prompt'];
    const expected = row['expected'];
    if (!nonempty(id) || !nonempty(tool) || (iface !== 'cli' && iface !== 'mcp')
      || !nonempty(prompt) || !nonempty(expected)) throw new Error('Invalid drill row');
    if (ids.has(id)) throw new Error('Duplicate drill id');
    ids.add(id);
    drills.push({ id, tool, interface: iface, prompt, expected });
  }
  return drills;
}

/**
 * Parse an answers JSONL stream — one {id, answer} row per line, where id
 * names the drill the answer is for. `answer` must be a string (an empty
 * answer simply fails its drill); extra fields are ignored.
 */
export function parseDrillAnswers(raw: string): DrillAnswer[] {
  const answers: DrillAnswer[] = [];
  for (const row of jsonlRows(raw)) {
    if (!isRecord(row) || !nonempty(row['id']) || typeof row['answer'] !== 'string') {
      throw new Error('Invalid drill answer row');
    }
    answers.push({ id: row['id'], answer: row['answer'] });
  }
  return answers;
}

/**
 * Grade recorded answers against a drill set under the same exact-match
 * rule gradeToolDrill applies. Answers pair to drills by id; the first row
 * for an id wins and later duplicates are counted, never silently merged,
 * and answer rows naming no drill are counted unmatched. The report
 * carries per-drill verdicts in drill order — a measurement, not a
 * verdict on the command: whatever the scores say, grading succeeded.
 */
export function gradeDrillAnswers(
  drills: readonly ToolDrill[],
  answers: readonly DrillAnswer[],
): DrillGradeReport {
  const drillIds = new Set<string>();
  for (const drill of drills) {
    if (drillIds.has(drill.id)) throw new Error('Duplicate drill id');
    drillIds.add(drill.id);
  }
  const byId = new Map<string, string>();
  let unmatchedAnswers = 0;
  let duplicateAnswers = 0;
  for (const answer of answers) {
    if (!drillIds.has(answer.id)) { unmatchedAnswers++; continue; }
    if (byId.has(answer.id)) { duplicateAnswers++; continue; }
    byId.set(answer.id, answer.answer);
  }
  const verdicts: DrillGradeRow[] = drills.map(drill => {
    const answer = byId.get(drill.id);
    const result: DrillGradeRow['result'] = answer === undefined
      ? 'missing'
      : gradeToolDrill(drill, answer) ? 'pass' : 'fail';
    return { id: drill.id, result };
  });
  const passed = verdicts.filter(row => row.result === 'pass').length;
  const failed = verdicts.filter(row => row.result === 'fail').length;
  return {
    schema: 'tune.drill-grade.v1',
    drills: drills.length,
    answered: passed + failed,
    passed,
    failed,
    missing: drills.length - passed - failed,
    unmatchedAnswers,
    duplicateAnswers,
    verdicts,
  };
}
