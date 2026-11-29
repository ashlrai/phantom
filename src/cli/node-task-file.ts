/**
 * `--task-file <path>` for `phm node enqueue` and `phm node task-digest`:
 * read the embedded task text from a file instead of argv, then rewrite the
 * flag into the `--task-part` chunks the fleet parser already accepts. The
 * rewrite happens in the CLI layer, so commands.ts, the store and the pool
 * wire protocol never see the flag — a pool enqueue forwards ordinary
 * `--task-part` values exactly as if they had been typed. The required
 * `--task-sha256` digest contract is unchanged: the file content is the same
 * joined text `--task-part` would have carried.
 */
import { readFile, stat } from 'node:fs/promises';
import { NODE_TASK_LIMIT, NODE_TASK_PART_LIMIT } from '../core/drive/nodes/task.js';

export interface TaskFileResolution { args: string[] }
export interface TaskFileError { error: string }

/** Split text into `--task-part=<chunk>` args of at most NODE_TASK_PART_LIMIT
 * code points each, matching nodeTaskArgs' code-point-safe chunking so a
 * multi-byte character is never split across parts. */
function taskPartArgs(text: string): string[] {
  const args: string[] = [];
  let part = '';
  for (const point of text) {
    if (part.length + point.length > NODE_TASK_PART_LIMIT) {
      args.push(`--task-part=${part}`);
      part = '';
    }
    part += point;
  }
  if (part) args.push(`--task-part=${part}`);
  return args;
}

/**
 * Rewrite argv: a single `--task-file <path>` / `--task-file=<path>` becomes
 * the `--task-part` chunks for that file's UTF-8 text. Refuses a second
 * `--task-file`, a `--task-part` alongside it (two task sources is ambiguous),
 * a missing/empty/oversized path value, and an unreadable or over-limit file.
 * File content is never echoed into an error.
 */
export async function resolveNodeTaskFileArgs(args: string[]): Promise<TaskFileResolution | TaskFileError> {
  let path: string | undefined;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    let inline = false;
    if (arg === '--task-file') value = args[++i];
    else if (arg.startsWith('--task-file=')) { value = arg.slice('--task-file='.length); inline = true; }
    else { out.push(arg); continue; }
    if (path !== undefined) return { error: '--task-file was given more than once.' };
    if (value === undefined || value === '' || (!inline && value.startsWith('--'))) {
      return { error: '--task-file needs a path.' };
    }
    path = value;
  }
  if (path === undefined) return { args };
  if (out.some(arg => arg === '--task-part' || arg.startsWith('--task-part='))) {
    return { error: '--task-file and --task-part both carry task text; pass one or the other.' };
  }
  // A task is at most NODE_TASK_LIMIT bytes joined; a larger file can never be
  // valid, so refuse on the stat before reading it rather than pulling an
  // unbounded file into memory.
  let size: number;
  try { size = (await stat(path)).size; }
  catch { return { error: `Cannot read the task file ${path}.` }; }
  if (size > NODE_TASK_LIMIT) {
    return { error: `The task file ${path} is larger than the ${NODE_TASK_LIMIT}-byte embedded-task limit.` };
  }
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch { return { error: `Cannot read the task file ${path}.` }; }
  if (Buffer.byteLength(text, 'utf8') > NODE_TASK_LIMIT) {
    return { error: `The task file ${path} is larger than the ${NODE_TASK_LIMIT}-byte embedded-task limit.` };
  }
  // An empty file would rewrite to no --task-part at all and surface as a
  // misleading "--task-part is required"; name the real problem instead.
  // Whitespace-only text still becomes a --task-part the task validator
  // refuses, matching a typed `--task-part '   '`.
  if (text.length === 0) return { error: `The task file ${path} is empty.` };
  // Splice the chunks where --task-file sat is unnecessary — flag order carries
  // no meaning — so appending them keeps every other argument verbatim.
  return { args: [...out, ...taskPartArgs(text)] };
}
