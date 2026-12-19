import { describe, expect, it } from 'vitest';
import type { NodeCapacity } from '../src/core/drive/nodes/capacity.js';
import { poolJoinCapsHint, poolJoinCapsNote, poolJoinReadinessNote } from '../src/core/drive/nodes/pool-readiness.js';

const ready: NodeCapacity = { slots: 2, ramBytes: 8e9, held: null };

describe('poolJoinReadinessNote', () => {
  it('stays quiet when the node has lanes and no hold', () => {
    expect(poolJoinReadinessNote(['codex'], ready)).toBeUndefined();
  });

  it('explains an empty join and offers the explicit join with the measured slots', () => {
    const note = poolJoinReadinessNote([], ready, { nodeId: 'mac-1' })!;
    expect(note).toContain('advertised no capabilities');
    expect(note).toContain('phm node join --node mac-1 --caps <cap[,cap]> --slots 2 --json');
  });

  it('keeps the <id> placeholder without a node id and lists installed CLIs as caps', () => {
    const note = poolJoinReadinessNote([], ready, { installedClis: ['aider', 'gemini'] })!;
    expect(note).toContain('--node <id> --caps aider,gemini');
    expect(note).toContain('installed is not signed in');
  });

  it('names a hold in plain words and falls back to the raw code for unknown holds', () => {
    expect(poolJoinReadinessNote(['codex'], { ...ready, held: 'disk-pressure' })).toContain('(disk pressure)');
    const newer = { ...ready, held: 'gpu-melted' } as unknown as NodeCapacity;
    expect(poolJoinReadinessNote(['codex'], newer)).toContain('(gpu-melted)');
  });

  it('joins the empty-lanes and held notes into one message', () => {
    const note = poolJoinReadinessNote([], { ...ready, held: 'memory-pressure' })!;
    expect(note).toContain('advertised no capabilities');
    expect(note).toContain('capacity is held (memory pressure)');
    expect(note).toContain('phm node measure');
  });
});

describe('poolJoinCapsHint', () => {
  it('is null when no community CLI was found', () => {
    expect(poolJoinCapsHint(['codex'], [])).toBeNull();
  });

  it('is the sorted, de-duplicated union so a re-join never narrows the advertisement', () => {
    expect(poolJoinCapsHint(['local-model', 'codex'], ['gemini', 'codex', 'aider'])).toBe('aider,codex,gemini,local-model');
  });
});

describe('poolJoinCapsNote', () => {
  it('is silent when there are no lanes (the readiness note already covers that) or no CLIs', () => {
    expect(poolJoinCapsNote([], ['aider'])).toBeUndefined();
    expect(poolJoinCapsNote(['codex'], [])).toBeUndefined();
  });

  it('prints a re-join command that keeps the probed lanes', () => {
    const note = poolJoinCapsNote(['codex'], ['aider'], { nodeId: 'n1', slots: 3 })!;
    expect(note).toContain('phm node join --node n1 --caps aider,codex --slots 3 --json');
  });

  it('omits --slots when unmeasured and uses the <id> placeholder', () => {
    const note = poolJoinCapsNote(['codex'], ['aider'])!;
    expect(note).toContain('--node <id> --caps aider,codex --json');
    expect(note).not.toContain('--slots');
  });
});
