/** Behavior contract for the worker-handoff body and answered-check (core/fleet/handoff-body.ts). */
import { describe, expect, it } from 'vitest';
import type { AgentRegistry } from '../src/core/agents/bus-identity.js';
import {
  busReplyAnswersRequest, busReplyCitations, handoffAnswerScope, isWorkerHandoffBody, workerHandoffAnswered,
} from '../src/core/fleet/handoff-body.js';

const registry: AgentRegistry = {
  version: 1,
  identities: [
    { id: 'agt_' + 'a'.repeat(20), handle: 'ada', displayName: 'Ada', aliases: ['lane-claude'], runtimes: [], createdAt: 1 },
    { id: 'agt_' + 'b'.repeat(20), handle: 'bob', displayName: 'Bob', aliases: ['lane-codex'], runtimes: [], createdAt: 1 },
    { id: 'agt_' + 'c'.repeat(20), handle: 'cy', displayName: 'Cy', aliases: [], runtimes: [], createdAt: 1 },
  ],
  channels: [{ name: 'ops', members: ['bob', 'cy'], createdBy: 'ada', createdAt: 1 }],
} as AgentRegistry;

describe('isWorkerHandoffBody', () => {
  const ok = { kind: 'worker-handoff', taskId: 'RQ-JOB-123', prompt: 'do the thing' };

  it('accepts exactly the emitted shape', () => {
    expect(isWorkerHandoffBody(ok)).toBe(true);
  });

  it.each([
    ['extra key', { ...ok, extra: 1 }],
    ['wrong kind', { ...ok, kind: 'other' }],
    ['missing prompt', { kind: ok.kind, taskId: ok.taskId }],
    ['blank prompt', { ...ok, prompt: '  \n ' }],
    ['non-string prompt', { ...ok, prompt: 5 }],
    ['not a job id', { ...ok, taskId: 'x' }],
    ['job id with trailing newline', { ...ok, taskId: 'RQ-JOB-123\n' }],
    ['null', null],
    ['array', [ok]],
    ['string', 'worker-handoff'],
  ])('rejects %s', (_label, body) => {
    expect(isWorkerHandoffBody(body)).toBe(false);
  });
});

describe('busReplyCitations', () => {
  const env = (body: unknown) => ({ from: 'ada', to: 'bob', body });

  it('reports both citation fields with the citing envelope routing', () => {
    expect(busReplyCitations(env({ inReplyTo: 'm1', replyTo: 'm2' }))).toEqual([
      { citedId: 'm1', from: 'ada', to: 'bob' },
      { citedId: 'm2', from: 'ada', to: 'bob' },
    ]);
  });

  it('cites nothing for empty, non-string, or non-object bodies', () => {
    expect(busReplyCitations(env({ inReplyTo: '', replyTo: 7 }))).toEqual([]);
    expect(busReplyCitations(env('text'))).toEqual([]);
    expect(busReplyCitations(env(null))).toEqual([]);
    expect(busReplyCitations(env(['m1']))).toEqual([]);
  });
});

describe('answered check without a registry (literal labels only)', () => {
  const handoff = { id: 'h1', from: 'ada', to: 'bob' };
  const cite = (from: string, to: string, citedId = 'h1') => ({ citedId, from, to });

  it('counts a reply routed recipient -> sender that cites the handoff', () => {
    expect(workerHandoffAnswered(handoff, [cite('bob', 'ada')])).toBe(true);
  });

  it('does not count the wrong direction, a stranger, or another handoff', () => {
    expect(workerHandoffAnswered(handoff, [cite('ada', 'bob')])).toBe(false);
    expect(workerHandoffAnswered(handoff, [cite('cy', 'ada')])).toBe(false);
    expect(workerHandoffAnswered(handoff, [cite('bob', 'ada', 'h2')])).toBe(false);
    expect(workerHandoffAnswered(handoff, [])).toBe(false);
  });

  it('does not widen on alias labels when identity state is unknown', () => {
    expect(handoffAnswerScope(undefined)).toBeUndefined();
    expect(workerHandoffAnswered(handoff, [cite('lane-codex', 'ada')])).toBe(false);
  });
});

describe('answered check with a registry', () => {
  const scope = handoffAnswerScope(registry)!;

  it('treats handle, agent: address, id, alias and case variants as one identity', () => {
    expect(scope.sameAgent('ada', 'agent:ada')).toBe(true);
    expect(scope.sameAgent('lane-claude', 'ada')).toBe(true);
    expect(scope.sameAgent('ADA', 'ada')).toBe(true);
    expect(scope.sameAgent('agt_' + 'a'.repeat(20), 'lane-claude')).toBe(true);
    expect(scope.sameAgent('ada', 'bob')).toBe(false);
    expect(scope.sameAgent('ghost', 'ada')).toBe(false);
    expect(scope.sameAgent('ghost', 'ghost')).toBe(true);
  });

  it('accepts a reply under another label of either identity', () => {
    expect(busReplyAnswersRequest({ from: 'ada', to: 'bob' }, { from: 'lane-codex', to: 'lane-claude' }, scope)).toBe(true);
  });

  it('treats channel members as the assignee set of a group address', () => {
    const request = { from: 'ada', to: 'group:ops:triage' };
    expect(busReplyAnswersRequest(request, { from: 'cy', to: 'ada' }, scope)).toBe(true);
    expect(busReplyAnswersRequest(request, { from: 'ada', to: 'ada' }, scope)).toBe(false);
    expect(busReplyAnswersRequest({ from: 'ada', to: 'group:nochannel:t' }, { from: 'cy', to: 'ada' }, scope)).toBe(false);
  });

  it('does not treat malformed group addresses as channels', () => {
    for (const to of ['group:ops', 'group:ops:', 'group::topic']) {
      expect(busReplyAnswersRequest({ from: 'ada', to }, { from: 'cy', to: 'ada' }, scope)).toBe(false);
    }
  });

  it('end to end: workerHandoffAnswered honors scope', () => {
    const handoff = { id: 'h1', from: 'ada', to: 'bob' };
    const cites = [{ citedId: 'h1', from: 'lane-codex', to: 'agent:ada' }];
    expect(workerHandoffAnswered(handoff, cites)).toBe(false);
    expect(workerHandoffAnswered(handoff, cites, scope)).toBe(true);
  });
});
