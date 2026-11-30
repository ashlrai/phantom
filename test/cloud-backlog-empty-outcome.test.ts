/**
 * An item whose session reported "no-change" (an empty outcome) is not
 * launched again until its inputs change. Covers deduplication (the same item,
 * re-asserted any number of times, stays held), input changes (a new prompt,
 * repo or acceptance condition releases it) and recovery after failure (a
 * later failed attempt retries on the normal clock). HOME-isolated.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { appendUserBacklogItems, CLOUD_BACKLOG_RETRY_MS, nextBacklogItem, readCloudBacklog, type BacklogClaimTask } from '../src/core/cloud/backlog.js';
import { backlogInputsKey, validBacklogInputs } from '../src/core/cloud/backlog-inputs.js';
import type { CloudBacklogItem } from '../src/core/cloud/types.js';

let home: string;
let savedHome: string | undefined;
let savedAshlrHome: string | undefined;

beforeEach(() => {
  savedHome = process.env['HOME'];
  savedAshlrHome = process.env['ASHLR_HOME'];
  delete process.env['ASHLR_HOME'];
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-backlog-empty-')));
  process.env['HOME'] = home;
});

afterEach(() => {
  process.env['HOME'] = savedHome;
  if (savedAshlrHome === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = savedAshlrHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const REPO = 'ashlrai/ashlr-hub';
const DAY = 86_400_000;
const T0 = new Date('2026-09-20T12:00:00.000Z');
const later = (days: number) => new Date(T0.getTime() + days * DAY);
const ITEM_ID = 'empty-loop-1';
const spec = (patch: Partial<CloudBacklogItem> = {}): CloudBacklogItem =>
  ({ id: ITEM_ID, title: 'Empty loop item', prompt: 'Fix the parser.', area: 'tests', priority: 1, repo: REPO, ...patch });

function noChange(inputs: CloudBacklogItem | undefined, state: BacklogClaimTask['state'] = 'closed', at = T0): BacklogClaimTask {
  return {
    id: `t-${state}-${at.getTime()}`, backlogItemId: ITEM_ID, state,
    createdAt: at.toISOString(), updatedAt: at.toISOString(),
    report: { status: 'no-change', summary: 'Already fixed.', testsRun: [], risks: [] },
    ...(inputs ? { backlogInputs: backlogInputsKey(inputs) } : {}),
  };
}
const failed = (at: Date): BacklogClaimTask => ({ id: `f-${at.getTime()}`, backlogItemId: ITEM_ID, state: 'failed', createdAt: at.toISOString(), updatedAt: at.toISOString() });
const view = (tasks: BacklogClaimTask[], now: Date) => readCloudBacklog(tasks, now).items.find((i) => i.id === ITEM_ID)!;

describe('backlogInputsKey', () => {
  it('is stable, ignores assertedAt, id, title and priority, and tracks prompt, repo and acceptance', () => {
    const base = backlogInputsKey(spec());
    expect(validBacklogInputs(base)).toBe(base);
    expect(backlogInputsKey(spec({ assertedAt: later(9).toISOString(), title: 'Renamed', priority: 3, id: 'other' }))).toBe(base);
    expect(backlogInputsKey(spec({ prompt: '  Fix the parser.  ', repo: REPO.toUpperCase() }))).toBe(base);
    for (const patch of [{ prompt: 'Fix the lexer.' }, { repo: 'ashlrai/other' }, { doneWhen: { issue: 7 } }, { doneWhen: { path: 'a.ts' } }] as const) {
      expect(backlogInputsKey(spec(patch))).not.toBe(base);
    }
    expect(backlogInputsKey(spec({ doneWhen: { path: 'a.ts' } }))).not.toBe(backlogInputsKey(spec({ doneWhen: { path: 'a.ts', contains: 'x' } })));
  });

  it('rejects values that are not a key', () => {
    for (const bad of [undefined, null, 5, '', 'ZZZZ', 'a'.repeat(17)]) expect(validBacklogInputs(bad)).toBeNull();
  });
});

describe('deduplication', () => {
  beforeEach(() => { appendUserBacklogItems([spec()], T0); });

  it.each(['closed', 'merged'] as const)('a %s no-change item stays held across repeated re-assertions of the same content', (state) => {
    const t = noChange(spec(), state);
    for (let day = 1; day <= 5; day += 1) {
      appendUserBacklogItems([spec()], later(day)); // a producer re-emitting the same evidence
      expect(view([t], later(day))).toMatchObject({ claimedBy: t.id, lastState: state });
      expect(nextBacklogItem([t], REPO, later(day))?.id).not.toBe(ITEM_ID);
    }
  });

  it('stays held past the 3-day retry window', () => {
    const t = noChange(spec());
    expect(view([t], later(30)).claimedBy).toBe(t.id);
  });

  it('a task stamped before inputs were recorded keeps its claim', () => {
    const t = noChange(undefined);
    appendUserBacklogItems([spec({ prompt: 'Brand new evidence.' })], later(2));
    expect(view([t], later(2)).claimedBy).toBe(t.id);
  });
});

describe('input changes', () => {
  it.each([
    ['prompt', { prompt: 'Fix the parser; the crash moved to line 40.' }],
    ['repo', { repo: 'ashlrai/other' }],
    ['acceptance condition', { doneWhen: { issue: 12 } }],
  ] as const)('a changed %s releases a no-change item', (_label, patch) => {
    const t = noChange(spec());
    appendUserBacklogItems([spec(patch)], later(1));
    expect(view([t], later(1))).toMatchObject({ claimedBy: null, lastState: 'closed' });
  });

  it('releases a merged no-change item too, and a relaunch with the new inputs holds again', () => {
    const changed = spec({ prompt: 'New evidence.' });
    const first = noChange(spec(), 'merged');
    appendUserBacklogItems([changed], later(1));
    expect(view([first], later(1)).claimedBy).toBeNull();
    const second = noChange(changed, 'closed', later(1));
    for (const day of [2, 10]) {
      appendUserBacklogItems([changed], later(day));
      expect(view([first, second], later(day)).claimedBy).toBe(second.id);
    }
  });

  it('a no-change report does not hold an item that was never changed back to the old inputs after release', () => {
    const t = noChange(spec());
    appendUserBacklogItems([spec({ prompt: 'Other.' })], later(1));
    expect(view([t], later(1)).claimedBy).toBeNull();
    appendUserBacklogItems([spec()], later(2)); // evidence reverts: the old empty outcome applies again
    expect(view([t], later(2)).claimedBy).toBe(t.id);
  });
});

describe('recovery after failure', () => {
  beforeEach(() => { appendUserBacklogItems([spec()], T0); });

  it('a failed attempt after a release retries after 3 days, not before', () => {
    const empty = noChange(spec());
    appendUserBacklogItems([spec({ prompt: 'New evidence.' })], later(1));
    const fail = failed(later(1));
    expect(view([empty, fail], later(1) )).toMatchObject({ claimedBy: fail.id, lastState: 'failed' });
    expect(view([empty, fail], new Date(later(1).getTime() + CLOUD_BACKLOG_RETRY_MS - 1000)).claimedBy).toBe(fail.id);
    expect(view([empty, fail], new Date(later(1).getTime() + CLOUD_BACKLOG_RETRY_MS)).claimedBy).toBeNull();
  });

  it('a failure with no report never counts as an empty outcome', () => {
    const fail = failed(T0);
    expect(view([fail], later(4))).toMatchObject({ claimedBy: null, lastState: 'failed' });
    expect(nextBacklogItem([fail], REPO, later(4))?.id).toBe(ITEM_ID);
  });

  it('a retry after failure that comes back no-change is held on the inputs it ran with', () => {
    const fail = failed(T0);
    const retry = noChange(spec(), 'closed', later(4));
    expect(view([fail, retry], later(20)).claimedBy).toBe(retry.id);
  });
});
