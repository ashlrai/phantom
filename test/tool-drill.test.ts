import { describe, expect, it } from 'vitest';
import { generateToolDrills, gradeToolDrill, parseToolDrills, parseDrillAnswers, gradeDrillAnswers } from '../src/core/tune/tool-drill.js';

describe('fixture-only tool drills', () => {
  const fixture = { id: 'one', prompt: 'List fixture items', expected: 'tool list --json' };
  it('prefers CLI and falls back to MCP without executing either', () => {
    const drills = generateToolDrills([
      { id: 'a', cli: 'dangerous command', mcp: 'remote', fixtures: [fixture] },
      { id: 'b', mcp: 'remote', fixtures: [fixture] },
    ]);
    expect(drills.map(d => d.interface)).toEqual(['cli', 'mcp']);
    expect(gradeToolDrill(drills[0]!, ' tool list --json\n')).toBe(true);
    expect(gradeToolDrill(drills[0]!, 'tool delete')).toBe(false);
    expect(JSON.stringify(drills)).not.toContain('dangerous command');
  });
  it('rejects ambiguous and incomplete fixtures', () => {
    expect(() => generateToolDrills([{ id: 'a', cli: 'x', fixtures: [fixture, fixture] }])).toThrow();
    expect(() => generateToolDrills([{ id: 'a', fixtures: [fixture] }])).toThrow();
    expect(() => generateToolDrills([{ id: 'a', cli: 'x', fixtures: [{ ...fixture, expected: '' }] }])).toThrow();
  });
});

describe('drill file parsing and grading', () => {
  const fixture = { id: 'one', prompt: 'List fixture items', expected: 'tool list --json' };
  const drill = { id: 'd1', tool: 'a', interface: 'cli' as const, prompt: 'p', expected: 'yes' };
  it('round-trips generated drills through the JSONL parser', () => {
    const generated = generateToolDrills([{ id: 'a', cli: 'x', fixtures: [fixture] }]);
    const parsed = parseToolDrills(generated.map(d => JSON.stringify(d)).join('\n') + '\n');
    expect(parsed).toEqual(generated);
  });
  it('refuses malformed, duplicate or ambiguous drill rows', () => {
    expect(() => parseToolDrills('{"id":"d1"}\n')).toThrow();
    expect(() => parseToolDrills('not-json\n')).toThrow();
    expect(() => parseToolDrills(`${JSON.stringify(drill)}\n${JSON.stringify(drill)}\n`)).toThrow();
    expect(() => parseToolDrills(`${JSON.stringify({ ...drill, interface: 'http' })}\n`)).toThrow();
    expect(parseToolDrills('')).toEqual([]);
  });
  it('parses answer rows strictly', () => {
    expect(parseDrillAnswers('')).toEqual([]);
    expect(parseDrillAnswers('{"id":"d1","answer":""}\n{"id":"d2","answer":"x","extra":1}\n'))
      .toEqual([{ id: 'd1', answer: '' }, { id: 'd2', answer: 'x' }]);
    expect(() => parseDrillAnswers('{"id":"d1"}\n')).toThrow();
    expect(() => parseDrillAnswers('{"id":"d1","answer":42}\n')).toThrow();
    expect(() => parseDrillAnswers('[1,2]\n')).toThrow();
  });
  it('grades answers with honest unmatched, duplicate and missing counts', () => {
    const drills = [
      drill,
      { id: 'd2', tool: 'b', interface: 'mcp' as const, prompt: 'p2', expected: 'no' },
      { id: 'd3', tool: 'c', interface: 'cli' as const, prompt: 'p3', expected: 'maybe' },
    ];
    const report = gradeDrillAnswers(drills, [
      { id: 'd1', answer: ' yes ' },
      { id: 'd2', answer: 'yes' },
      { id: 'd1', answer: 'yes' },
      { id: 'zz', answer: 'x' },
    ]);
    expect(report).toMatchObject({
      schema: 'tune.drill-grade.v1', drills: 3, answered: 2, passed: 1, failed: 1,
      missing: 1, unmatchedAnswers: 1, duplicateAnswers: 1,
    });
    expect(report.verdicts).toEqual([
      { id: 'd1', result: 'pass' }, { id: 'd2', result: 'fail' }, { id: 'd3', result: 'missing' },
    ]);
  });
  it('refuses ambiguous drill identity inside the grader', () => {
    expect(() => gradeDrillAnswers([drill, drill], [])).toThrow();
  });
});
