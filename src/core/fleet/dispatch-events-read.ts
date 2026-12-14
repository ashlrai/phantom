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

/** A bounded tail read plus whether older bytes were cut at the cap — the
 * same {text, truncated} shape readJobsTail and the idle-slots log read
 * return, so a caller folding launch→finish joins can disclose a severed
 * join instead of passing partial counts off as whole history. */
export interface DispatchEventsWindow {
  /** Retained tail text; null when the journal is absent or unreadable. */
  text: string | null;
  /** True when dispatch-events.log exceeded the tail bound; older lines were not read. */
  truncated: boolean;
}

/** Tail of the runs-root dispatch journal; null when it is not a readable regular file. */
export async function readDispatchEventsLog(runsDir?: string): Promise<string | null> {
  return (await readDispatchEventsLogWindow(runsDir)).text;
}

/** The same bounded tail read, keeping the cut flag: `truncated` marks a
 * retained tail so event-folding readers (lanes held, lane streaks) can say
 * when launches older than the tail — and the deferred/finish events that
 * join back to them — were not seen. `tailBytes` is injectable so tests can
 * exercise the cut without an 8 MiB fixture. */
export async function readDispatchEventsLogWindow(runsDir?: string, tailBytes = DISPATCH_EVENTS_TAIL): Promise<DispatchEventsWindow> {
  return readEventsTail(join(runsDir ?? runsRoot(), 'dispatch-events.log'), tailBytes);
}

async function readEventsTail(path: string, maxBytes: number): Promise<DispatchEventsWindow> {
  const absent: DispatchEventsWindow = { text: null, truncated: false };
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size <= 0) return absent;
      // Read one byte before the window: a '\n' proof byte means the window
      // opens on a line boundary and the first retained line is complete.
      const start = Math.max(0, info.size - maxBytes - 1);
      const bytes = Buffer.alloc(info.size - start);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, start + offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const text = bytes.subarray(0, offset).toString('utf8');
      const truncated = start > 0;
      return { text: start ? text.slice(text.indexOf('\n') < 0 ? text.length : text.indexOf('\n') + 1) : text, truncated };
    } finally { await file.close(); }
  } catch { return absent; }
}
