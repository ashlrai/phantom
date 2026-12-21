import { describe, expect, it, vi } from 'vitest';
import { DEVIN_MESSAGE_MAX, sendDevinBridge, sendDevinRestMessage, type DevinMessageClient } from '../src/core/agents/bridges/devin.js';

const org = 'org-abc_123';
const session = 'devin-abc123';

function client(fail = false): DevinMessageClient & { sent: Array<[string, string, string]> } {
  const sent: Array<[string, string, string]> = [];
  return {
    sent,
    async sendMessage(o, s, m) {
      if (fail) throw new Error('boom');
      sent.push([o, s, m]);
    },
  };
}

describe('sendDevinBridge', () => {
  it.each(['', '   \n', 'a\0b', 'x'.repeat(DEVIN_MESSAGE_MAX + 1)])('refuses unusable text %#', async (text) => {
    const c = client();
    const r = await sendDevinBridge({ text, orgId: org, sessionId: session, client: c });
    expect(r.status).toBe('refused');
    expect(c.sent).toEqual([]);
  });

  it('accepts text exactly at the length cap', async () => {
    const c = client();
    const r = await sendDevinBridge({ text: 'x'.repeat(DEVIN_MESSAGE_MAX), orgId: org, sessionId: session, client: c });
    expect(r.status).toBe('sent');
  });

  it('sends through the REST client for a valid org and session', async () => {
    const c = client();
    const r = await sendDevinBridge({ text: 'hello', orgId: org, sessionId: session, client: c });
    expect(r.status).toBe('sent');
    expect(c.sent).toEqual([[org, session, 'hello']]);
  });

  it('refuses malformed session addresses without calling the client', async () => {
    const c = client();
    for (const bad of [{ orgId: 'acme', sessionId: session }, { orgId: org, sessionId: '../etc' }]) {
      const r = await sendDevinBridge({ text: 'hi', ...bad, client: c });
      expect(r.status).toBe('refused');
    }
    expect(c.sent).toEqual([]);
  });

  it('fails closed when the REST client throws', async () => {
    const r = await sendDevinBridge({ text: 'hi', orgId: org, sessionId: session, client: client(true) });
    expect(r.status).toBe('refused');
  });

  it('sends to a tracked task and reports acceptance or refusal', async () => {
    const ok = vi.fn(async () => ({ ok: true }));
    const no = vi.fn(async () => ({ ok: false }));
    expect((await sendDevinBridge({ text: 'hi', taskId: 'dv_20261221T1200_abc123', sendTracked: ok })).status).toBe('sent');
    expect(ok).toHaveBeenCalledWith('dv_20261221T1200_abc123', 'hi');
    expect((await sendDevinBridge({ text: 'hi', taskId: 'task-1', sendTracked: no })).status).toBe('refused');
  });

  it('refuses unsafe task ids and a throwing tracked sender', async () => {
    const send = vi.fn(async () => ({ ok: true }));
    expect((await sendDevinBridge({ text: 'hi', taskId: '../x', sendTracked: send })).status).toBe('refused');
    expect(send).not.toHaveBeenCalled();
    const boom = async () => { throw new Error('x'); };
    expect((await sendDevinBridge({ text: 'hi', taskId: 'task-1', sendTracked: boom })).status).toBe('refused');
  });

  it('prefers the REST address over a task id, and refuses when nothing is configured', async () => {
    const c = client();
    const send = vi.fn(async () => ({ ok: true }));
    await sendDevinBridge({ text: 'hi', orgId: org, sessionId: session, client: c, taskId: 'task-1', sendTracked: send });
    expect(c.sent).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect((await sendDevinBridge({ text: 'hi' })).status).toBe('refused');
  });

  it('sendDevinRestMessage forwards arguments unchanged', async () => {
    const c = client();
    await sendDevinRestMessage(c, org, session, 'm');
    expect(c.sent).toEqual([[org, session, 'm']]);
  });
});
