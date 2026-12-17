import { describe, expect, it, vi } from 'vitest';
import { triageFiring, type AutomationDecider } from '../src/core/automations/triage.js';
import type { AutomationV1 } from '../src/core/automations/types.js';

const automation = (overrides: Partial<AutomationV1> = {}): AutomationV1 => ({
  v: 1, id: 'au_triage', name: 'Triage', enabled: true,
  trigger: { kind: 'webhook' },
  lane: 'fleet', playbookId: 'pb-default', repos: ['ashlrai/phantom'], instructions: 'do it',
  maxConcurrent: 1, maxPerDay: 1, queueDepth: 1, spendCapUsd: 0, dedupeKey: null,
  triage: { lanes: ['fleet', 'cloud', 'leader-review'], playbooks: ['pb-default', 'pb-fix'], minConfidence: 0.75 },
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...overrides,
});
const event = { title: 'Crash', text: 'stack trace' };
const decide = (answer: Awaited<ReturnType<AutomationDecider>>): AutomationDecider => async () => answer;

describe('triageFiring', () => {
  it('keeps the configured lane and playbook when triage is off, without asking the decider', async () => {
    const decider = vi.fn<AutomationDecider>();
    const out = await triageFiring(automation({ triage: null }), event, decider);
    expect(decider).not.toHaveBeenCalled();
    expect(out).toMatchObject({ lane: 'fleet', playbookId: 'pb-default', record: { source: 'rules', confidence: null, worth: null } });
  });

  it('falls back to the rules path with no decider, a null answer, an unavailable answer, or a throw', async () => {
    for (const decider of [null, decide(null), decide({ unavailable: 'budget' }), (async () => { throw new Error('boom'); }) as AutomationDecider]) {
      const out = await triageFiring(automation(), event, decider);
      expect(out.lane).toBe('fleet');
      expect(out.playbookId).toBe('pb-default');
      expect(out.record.source).toBe('rules');
    }
    expect((await triageFiring(automation(), event, decide({ unavailable: 'budget' }))).record.note).toContain('budget');
  });

  it('adopts a confident lane and playbook from the allow-list', async () => {
    const out = await triageFiring(automation(), event, decide({
      worth: 0.9, lane: { choice: 'cloud', confidence: 0.8 }, playbook: { choice: 'pb-fix', confidence: 0.9 },
    }));
    expect(out).toMatchObject({ lane: 'cloud', playbookId: 'pb-fix', record: { source: 'jev', confidence: 0.8, worth: 0.9 } });
  });

  it('accepts a decision exactly at the confidence threshold', async () => {
    const out = await triageFiring(automation(), event, decide({ worth: null, lane: { choice: 'cloud', confidence: 0.75 }, playbook: null }));
    expect(out.lane).toBe('cloud');
  });

  it('never picks a lane or playbook outside the operator allow-list', async () => {
    const out = await triageFiring(automation(), event, decide({
      worth: 0.9, lane: { choice: 'devin', confidence: 0.99 }, playbook: { choice: 'pb-rogue', confidence: 0.99 },
    }));
    expect(out).toMatchObject({ lane: 'fleet', playbookId: 'pb-default', record: { source: 'rules', confidence: null } });
  });

  it('keeps the configured lane when Jev is below the confidence gate', async () => {
    const out = await triageFiring(automation(), event, decide({ worth: 0.9, lane: { choice: 'cloud', confidence: 0.6 }, playbook: { choice: 'pb-fix', confidence: 0.6 } }));
    expect(out).toMatchObject({ lane: 'fleet', playbookId: 'pb-default', record: { source: 'rules' } });
    expect(out.record.note).toContain('kept fleet');
  });

  it('escalates a confidently doubtful item to leader-review instead of dropping it', async () => {
    const out = await triageFiring(automation(), event, decide({ worth: 0.05, lane: { choice: 'cloud', confidence: 0.99 }, playbook: null }));
    expect(out).toMatchObject({ lane: 'leader-review', playbookId: 'pb-default', record: { source: 'jev', worth: 0.05 } });
    expect(out.record.confidence).toBeCloseTo(0.95);
  });

  it('does not escalate when doubt is itself not confident enough', async () => {
    // worth 0.15 is under the doubt line but 1 - 0.15 = 0.85 misses a 0.9 gate; worth 0.3 is above the doubt line.
    const gated = automation({ triage: { lanes: ['fleet'], playbooks: [], minConfidence: 0.9 } });
    expect((await triageFiring(gated, event, decide({ worth: 0.15, lane: null, playbook: null }))).lane).toBe('fleet');
    expect((await triageFiring(automation(), event, decide({ worth: 0.3, lane: null, playbook: null }))).lane).toBe('fleet');
  });

  it('caps the text handed to the decider', async () => {
    const decider = vi.fn<AutomationDecider>(async () => null);
    await triageFiring(automation(), { title: 'T', text: 'x'.repeat(50_000) }, decider);
    const input = decider.mock.calls[0]![0];
    expect(input.state.length).toBeLessThanOrEqual(6_000);
    expect(input.state.startsWith('T\n\n')).toBe(true);
    expect(input.lanes).toEqual(['fleet', 'cloud', 'leader-review']);
    expect(input.minConfidence).toBe(0.75);
  });
});
