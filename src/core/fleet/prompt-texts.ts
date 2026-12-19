/**
 * The shared prompt-body read behind dispatchd's `_size_hint` prompt-file
 * leg: every report that replays the work market's per-row gates
 * (`phm fleet unfed`, `lane-starve`, `launchable`, `fleet autopilot`)
 * resolves an envelope-less ready row's `size<=N` bound from the same
 * files the dispatcher reads, so their blocked/launchable verdicts can
 * never disagree about a size-gated rejection.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { parseReadyMarketRows } from './unfed-market.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;

async function readBounded(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) throw new Error('unreadable or over read bound');
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Optional file read: any failure degrades to null, never to a wrong answer. */
async function readOptional(path: string, maxBytes = MAX_FILE_BYTES): Promise<string | null> {
  try {
    return await readBounded(path, maxBytes);
  } catch {
    return null;
  }
}

/** The read seams a caller may substitute; both default to the bounded local reads. */
export interface PromptTextIo {
  /** File text, or null when the file is absent, unreadable or over the read bound. */
  read?: (path: string) => Promise<string | null>;
  /** Canonical path resolution for the queue/prompts realpath check. */
  realpath?: (path: string) => Promise<string>;
}

/**
 * os.path.realpath is non-strict: a missing tail resolves through its deepest
 * existing ancestor. Node's realpath rejects nonexistent paths outright, so
 * the dispatchd prompts-prefix check needs the walk for prompt cells naming
 * files not yet written — otherwise a missing custom prompt would compare
 * literal and wrongly keep the row's own path.
 */
export async function realpathNonStrict(
  path: string,
  resolveReal: (p: string) => Promise<string>,
): Promise<string> {
  try {
    return await resolveReal(path);
  } catch {
    let dir = dirname(path);
    let tail = basename(path);
    for (;;) {
      try {
        return join(await resolveReal(dir), tail);
      } catch {
        const parent = dirname(dir);
        if (parent === dir) return path;
        tail = join(basename(dir), tail);
        dir = parent;
      }
    }
  }
}

/**
 * dispatchd's `_size_hint` prompt-file leg needs each envelope-less row's
 * prompt body: the row's own path when it sits under queue/prompts (the same
 * realpath check dispatchd applies — `realpath(prompt)` must still carry the
 * LITERAL `Q + "/prompts/"` prefix, so a symlink anywhere between the runs
 * root and the prompt file makes the dispatcher ignore the cell and read
 * `queue/prompts/<job>.md`), else the canonical queue/prompts/<job>.md,
 * with the runs-root <job>.prompt serving when the first read comes back
 * empty — dispatchd's `rd(a) or rd(b)` treats a missing or empty file alike.
 * Returns job -> body text ('' when neither file served one, which the market
 * reads as no size declaration — an unbounded hint, exactly like dispatchd's
 * math.inf). Rows whose router-queue.md envelope already proves a size are
 * skipped: the envelope shadows the prompt file in _size_hint too.
 */
export async function readPromptTexts(
  root: string, ready: string | null, routerQueue: string | null, io: PromptTextIo = {},
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  if (ready === null) return texts;
  const read = io.read ?? readOptional;
  const resolveReal = io.realpath ?? realpath;
  const wanted: { job: string; prompt: string }[] = [];
  const seen = new Set<string>();
  for (const row of parseReadyMarketRows(ready, routerQueue).rows) {
    if (row.sizeHint !== null || seen.has(row.id)) continue;
    seen.add(row.id);
    wanted.push({ job: row.id, prompt: row.prompt });
  }
  if (wanted.length === 0) return texts;
  const promptsDir = join(root, 'queue', 'prompts');
  const promptsPrefix = promptsDir + sep;
  await Promise.all(wanted.map(async ({ job, prompt }) => {
    let primary = join(promptsDir, `${job}.md`);
    if (isAbsolute(prompt)) {
      const real = await realpathNonStrict(prompt, resolveReal);
      if (real.startsWith(promptsPrefix)) primary = prompt;
    }
    const text = (await read(primary)) || (await read(join(root, `${job}.prompt`)));
    texts.set(job, text ?? '');
  }));
  return texts;
}
