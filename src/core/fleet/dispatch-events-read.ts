/** Descriptor-bound tail read of the runs-ROOT dispatch event journal — the
 * file contrib/mac/dispatchd.py's ev() and the pinned ops scripts append
 * LAUNCH, PUBLISHED, held and finish rows to. Read only.
 *
 * WHY the runs root only: `<runs>/queue/dispatch-events.log` is a DIFFERENT
 * stream — the planner journal (LEADER, PLANNER_TICK, AUTOFILL, SUPERSEDED and
 * `src=phm-queue` rows) — that carries none of the event kinds every caller
 * of this reader parses (lane held, lane streaks, lane autohold, empty
 * causes, supply doctor, router rank, the verse lane-streaks route). Reading
 * the planner journal first shadowed the real journal whenever the planner
 * had run, so those verdicts reported a false all-clear. Planner-journal
 * readers keep the two-candidate order in dispatch-events-path.ts; this
 * reader never serves that stream.
 *
 * The default root is the fleet runs-dir convention — `runsRoot()` honors an
 * absolute ASHLR_RUNS_DIR and falls back to ~/.ashlr-runs — so callers that
 * pass nothing (`phm lanes held`, `phm router rank`, `phm fleet
 * lane-streaks`) read the same journal every sibling fleet reader does. */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { runsRoot } from '../metrics/loop-collect.js';

const DISPATCH_EVENTS_TAIL = 8 * 1024 * 1024;

/** Tail of the runs-root dispatch journal; null when it is not a readable regular file. */
export async function readDispatchEventsLog(runsDir?: string): Promise<string | null> {
  return readEventsTail(join(runsDir ?? runsRoot(), 'dispatch-events.log'));
}

async function readEventsTail(path: string): Promise<string | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size <= 0) return null;
      const start = Math.max(0, info.size - DISPATCH_EVENTS_TAIL);
      const bytes = Buffer.alloc(Math.min(info.size, DISPATCH_EVENTS_TAIL));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, start + offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const text = bytes.subarray(0, offset).toString('utf8');
      return start ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text;
    } finally { await file.close(); }
  } catch { return null; }
}
