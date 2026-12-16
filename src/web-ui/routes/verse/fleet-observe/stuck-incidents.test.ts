import { expect, it } from 'vitest';
import type { ObserveSession } from './observe-model.js';
import { stuckIncidents } from './stuck-incidents.js';

function session(
  job: string, lane: string, minutes: number | null, status: ObserveSession['status'] = 'running',
): ObserveSession {
  return {
    job, lane, status, ageSeconds: minutes === null ? null : minutes * 60,
    repo: 'fake/repo', tier: 'work', ageState: 'normal', laneTokensLastHour: null, etaMinutes: null,
  };
}

const ageOf = (s: ObserveSession) => s.ageSeconds;

it('uses the Observe stuck threshold for each worker lane', () => {
  expect(stuckIncidents([
    session('RQ-PHX-FAKESTUCK1', 'devin', 181),
    session('RQ-PHX-FAKELONG1', 'devin', 179),
    session('RQ-PHX-FAKELONG2', 'devin', 180),
    session('RQ-PHX-FAKESTUCK2', 'codex-personal', 61),
  ], ageOf)).toEqual([
    { job: 'RQ-PHX-FAKESTUCK1', lane: 'devin', text: 'RQ-PHX-FAKESTUCK1 on devin may be stuck: running 3h 1m, over 180 min' },
    { job: 'RQ-PHX-FAKESTUCK2', lane: 'codex-personal', text: 'RQ-PHX-FAKESTUCK2 on codex-personal may be stuck: running 1h 1m, over 60 min' },
  ]);
});

it('ignores held, claimed, and invalid ages in Observe stuck incidents', () => {
  const rows = stuckIncidents([
    session('RQ-PHX-FAKEHELD1', 'devin', 500, 'held'),
    session('RQ-PHX-FAKECLAIM1', 'devin', 500, 'claimed'),
    session('RQ-PHX-FAKEUNKNOWN1', 'devin', null),
    session('RQ-PHX-FAKEUNKNOWN2', 'devin', NaN),
    session('RQ-PHX-FAKEUNKNOWN3', 'devin', Infinity),
    session('RQ-PHX-FAKEUNKNOWN4', 'devin', -200),
    session('RQ-PHX-FAKESTUCK1', 'devin', 190),
  ], ageOf);
  expect(rows.map((row) => row.text)).toEqual(['RQ-PHX-FAKESTUCK1 on devin may be stuck: running 3h 10m, over 180 min']);
});

it('keeps the eight oldest Observe stuck incidents and counts the rest', () => {
  const sessions = Array.from({ length: 10 }, (_, i) => session(`RQ-PHX-FAKESTUCK${i}`, 'devin', 181 + i));
  const rows = stuckIncidents(sessions, ageOf);
  expect(rows.slice(0, -1).map((row) => row.job)).toEqual(
    Array.from({ length: 8 }, (_, i) => `RQ-PHX-FAKESTUCK${9 - i}`),
  );
  expect(rows.at(-1)).toEqual({ job: '', lane: '', text: '+2 more stuck sessions' });
});
