import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, it } from 'vitest';

import * as canaryStore from '../src/core/fleet/automerge-canary-store.js';
import * as busTransport from '../src/core/fleet/bus-transport.js';
import * as codexUsage from '../src/core/fleet/codex-session-usage.js';
import * as emptyFamilies from '../src/core/fleet/empty-families.js';
import * as emptyFamilyApply from '../src/core/fleet/empty-family-apply.js';
import * as emptyTags from '../src/core/fleet/empty-tags.js';
import { fleetBoardDigest, fleetBoardPath } from '../src/core/fleet/leader-journal.js';
import * as slotYield from '../src/core/fleet/slot-yield.js';

it.each([
  ['compareAndAppendRevision', canaryStore],
  ['TRANSPORT_DEFAULT_TTL_MS', busTransport],
  ['parseCodexSessionLines', codexUsage],
  ['emptyFamilyAction', emptyFamilies],
  ['EMPTY_STOP_TTL_MAX_HOURS', emptyFamilyApply],
  ['tagForReason', emptyTags],
  ['unknownYield', slotYield],
] as const)('removes the unused %s export', (name, exports) => {
  expect(exports).not.toHaveProperty(name);
});

it('keeps the fleet-board event digest for file creation, updates and removal', async () => {
  const runsDir = await mkdtemp(join(tmpdir(), 'fleet-board-digest-'));
  try {
    const boardPath = fleetBoardPath(runsDir);
    await mkdir(dirname(boardPath));
    expect(await fleetBoardDigest({ runsDir })).toBeNull();

    await writeFile(boardPath, '{}');
    const initialDigest = await fleetBoardDigest({ runsDir });
    expect(initialDigest).toMatch(/^2:/);
    expect(await fleetBoardDigest({ runsDir })).toBe(initialDigest);

    await writeFile(boardPath, '{"lanes":[]}');
    const updatedDigest = await fleetBoardDigest({ runsDir });
    expect(updatedDigest).not.toBeNull();
    expect(updatedDigest).not.toBe(initialDigest);

    await unlink(boardPath);
    expect(await fleetBoardDigest({ runsDir })).toBeNull();
  } finally {
    await rm(runsDir, { recursive: true, force: true });
  }
});
