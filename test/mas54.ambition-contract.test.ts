/**
 * MAS-54 — native 10x–100x ambition contract (tame ceiling → lever → hard rule
 * → proof) and its wiring into the goal planner + milestone worker prompts.
 */
import { describe, expect, it } from 'vitest';

import {
  AMBITION_ENV,
  BASELINE_HARD_RULE,
  ambitionSectionFor,
  buildAmbitionContract,
  parseAmbitionLevel,
  parseAmbitionSection,
  renderAmbitionSection,
  resolveAmbitionLevel,
  validateAmbitionContract,
  type AmbitionContract,
} from '../src/core/ambition/contract.js';
import { buildMilestonePrompt } from '../src/core/goal-loop/runner.js';
import type { MilestoneDoc } from '../src/core/goal-loop/types.js';

const OBJECTIVE = 'Make the plugin install path faster';

function issuesOf(contract: AmbitionContract): string[] {
  const result = validateAmbitionContract(contract);
  return result.ok ? [] : result.issues.map((i) => `${i.field}: ${i.reason}`);
}

describe('MAS-54 ambition level resolution', () => {
  it('parses known aliases and rejects junk', () => {
    expect(parseAmbitionLevel('10x')).toBe('10x');
    expect(parseAmbitionLevel(' 100X ')).toBe('100x');
    expect(parseAmbitionLevel('delusional')).toBe('100x');
    expect(parseAmbitionLevel('off')).toBe('standard');
    expect(parseAmbitionLevel('1000x')).toBeNull();
    expect(parseAmbitionLevel(42)).toBeNull();
    expect(parseAmbitionLevel('')).toBeNull();
  });

  it('prefers the explicit value, then the env hook, then standard', () => {
    expect(resolveAmbitionLevel(undefined, {})).toBe('standard');
    expect(resolveAmbitionLevel(undefined, { [AMBITION_ENV]: '10x' })).toBe('10x');
    expect(resolveAmbitionLevel('100x', { [AMBITION_ENV]: '10x' })).toBe('100x');
    expect(resolveAmbitionLevel('bogus', { [AMBITION_ENV]: 'nope' })).toBe('standard');
  });
});

describe('MAS-54 ambition contract builder + validator', () => {
  it('builds a deterministic, valid contract at every escalated level', () => {
    for (const level of ['10x', '100x'] as const) {
      const a = buildAmbitionContract(OBJECTIVE, level);
      expect(buildAmbitionContract(OBJECTIVE, level)).toEqual(a);
      expect(issuesOf(a)).toEqual([]);
      expect(a.rewrittenObjective).toContain(OBJECTIVE);
      expect(a.rewrittenObjective).toContain(level);
      expect(a.hardRule).toContain(BASELINE_HARD_RULE);
    }
  });

  it('always preserves the baseline invariant on caller hard rules', () => {
    const a = buildAmbitionContract(OBJECTIVE, '10x', { hardRule: 'Never change the public plugin manifest schema' });
    expect(a.hardRule.startsWith('Never change the public plugin manifest schema.')).toBe(true);
    expect(a.hardRule).toContain(BASELINE_HARD_RULE);
  });

  it('rejects empty, placeholder, unsafe, and unverifiable fields', () => {
    const base = buildAmbitionContract(OBJECTIVE, '10x');
    expect(issuesOf({ ...base, lever: '  ' })).toContain('lever: must be non-empty');
    expect(issuesOf({ ...base, tameCeiling: 'TBD' })).toContain('tameCeiling: must be concrete, not a placeholder');
    expect(issuesOf({ ...base, lever: 'Go fast and bypass the CI checks entirely' }))
      .toContain('lever: must not ask the agent to bypass verification or safety');
    expect(issuesOf({ ...base, rewrittenObjective: 'Ship it with git push --no-verify to master' }))
      .toContain('rewrittenObjective: must not ask the agent to bypass verification or safety');
    expect(issuesOf({ ...base, hardRule: 'Never break the plugin manifest schema' }))
      .toContain('hardRule: must preserve the baseline safety invariant');
    expect(issuesOf({ ...base, proof: 'Everyone will be really impressed by it' }))
      .toContain('proof: must name a verifiable check, test, benchmark, or metric');
  });
});

describe('MAS-54 ambition prompt section', () => {
  it('renders nothing at standard so existing prompts stay byte-identical', () => {
    expect(renderAmbitionSection(buildAmbitionContract(OBJECTIVE, 'standard'))).toBe('');
    expect(ambitionSectionFor(OBJECTIVE, undefined, {})).toBe('');
    expect(ambitionSectionFor('   ', '100x', {})).toBe('');
  });

  it('renders all four parts and round-trips through the parser', () => {
    const contract = buildAmbitionContract(OBJECTIVE, '100x');
    const section = renderAmbitionSection(contract);
    expect(section).toMatch(/^AMBITION CONTRACT \(100x\)/);
    for (const label of ['TAME CEILING:', 'LEVER:', 'HARD RULE:', 'PROOF:', 'REWRITTEN OBJECTIVE:']) {
      expect(section).toContain(label);
    }
    expect(parseAmbitionSection(section, OBJECTIVE)).toEqual(contract);
    expect(ambitionSectionFor(OBJECTIVE, undefined, { [AMBITION_ENV]: '100x' })).toBe(section);
  });

  it('parser refuses incomplete blocks and re-anchors a stripped hard rule', () => {
    expect(parseAmbitionSection('no contract here', OBJECTIVE)).toBeNull();
    expect(parseAmbitionSection('AMBITION CONTRACT (10x)\nLEVER: something big', OBJECTIVE)).toBeNull();
    const tampered = renderAmbitionSection(buildAmbitionContract(OBJECTIVE, '10x'))
      .replace(/^HARD RULE: .*$/m, 'HARD RULE: Never rename the CLI binary');
    const parsed = parseAmbitionSection(tampered, OBJECTIVE);
    expect(parsed?.hardRule).toContain(BASELINE_HARD_RULE);
  });
});

describe('MAS-54 milestone worker prompt wiring', () => {
  const doc: MilestoneDoc = {
    id: 'M1',
    title: 'Plugin install',
    path: '/tmp/M1.md',
    steps: [{ id: 'M1.1', text: 'Speed up install', doneWhen: 'bench passes', checked: false }],
    gate: ['install under 2s'],
    lines: ['# M1 Plugin install', '- [ ] M1.1 Speed up install'],
  };

  it('is unchanged without an ambition section', () => {
    expect(buildMilestonePrompt(doc, false)).toBe(buildMilestonePrompt(doc, false, ''));
    expect(buildMilestonePrompt(doc, false)).not.toContain('AMBITION CONTRACT');
  });

  it('injects the contract before the milestone file on real runs only', () => {
    const section = ambitionSectionFor('M1 — Plugin install', '10x', {});
    const prompt = buildMilestonePrompt(doc, false, section);
    expect(prompt).toContain(section);
    expect(prompt.indexOf('AMBITION CONTRACT')).toBeLessThan(prompt.indexOf('--- MILESTONE FILE ---'));
    expect(buildMilestonePrompt(doc, true, section)).not.toContain('AMBITION CONTRACT');
  });
});
