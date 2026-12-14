/** `phm node task-digest`: print the `phm node enqueue --task-sha256` value for embedded task text. Thin: task.ts owns the task rules. */
import { readFile } from 'node:fs/promises';
import { NODE_TASK_LIMIT, NODE_TASK_PART_LIMIT, nodeTaskDigest } from '../core/drive/nodes/task.js';

export const NODE_TASK_DIGEST_USAGE = `Usage: phm node task-digest (--task-part <text> [--task-part <text>...] | --task-file <path>|-) [--json]

Prints the --task-sha256 value for embedded task text, so 'phm node enqueue
--pack codex-file' never needs a platform sha256 tool:
  phm node enqueue --job <id> --owner <scope> --pack codex-file \\
    --task-part "$TASK" --task-sha256 "$(phm node task-digest --task-part "$TASK")" --json

Repeat --task-part for long text — the parts join in order under the same
rules enqueue applies (each at most 4000 characters, 16 KiB joined), so the
printed digest is always one enqueue accepts. The digest covers the exact
joined text: pass the same parts to both commands. --task-file <path> (or -
to read stdin) digests a whole task file under the same rules, the same
source spelling 'phm node enqueue --task-file' accepts, and cannot be
combined with --task-part. Default output is the bare sha256:<hex> value, so
command substitution pastes it directly; --json wraps it in the standard
{schemaVersion,command} envelope. The text is hashed locally and never leaves
this machine.`;

/** `-` on --task-file reads the task text from stdin, the same spelling
 * 'phm node enqueue --task-file' accepts. The reader is a dep so tests never
 * touch the real stdin. */
async function readTaskFileStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('stdin is a terminal');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function cmdNodeTaskDigest(args: string[], deps: { readStdin?: () => Promise<string> } = {}): Promise<number> {
  const json = args.includes('--json');
  const fail = (message: string, fix: string, code: string): number => {
    // task-digest only hashes the text locally — it never writes, so every
    // envelope carries the read-only marker the node/fleet reads print.
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'task-digest', readOnly: true, error: { code, message, fix } }));
    else console.error(`${message} Fix: ${fix}`);
    return 2;
  };
  // The same --task-part contract parseNodeFleetFlags applies for enqueue:
  // repeatable, joined in order, each part at most 4000 characters and 16 KiB
  // joined. A separate-arg value starting with -- is refused as ambiguous;
  // the --task-part= form carries it literally. --task-file is the
  // whole-text spelling 'phm node enqueue --task-file' accepts — a path, or
  // - for stdin — and cannot combine with --task-part, which names the same
  // embedded task text.
  let text: string | undefined, taskFile: string | undefined, jsonSeen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      // --json is a once-only switch like every other phm node verb's: a
      // doubled spelling is a usage error, never a silently accepted repeat.
      if (jsonSeen) return fail('--json was given more than once.', 'Run: phm node task-digest --help', 'usage');
      jsonSeen = true; continue;
    }
    if (arg === '--task-file' || arg.startsWith('--task-file=')) {
      if (taskFile !== undefined) {
        return fail('--task-file was given more than once.', 'Pass it once, or use --task-part for parts you assembled yourself. Run: phm node task-digest --help', 'usage');
      }
      const inline = arg.startsWith('--task-file=') ? arg.slice('--task-file='.length) : undefined;
      const value = inline ?? args[++i];
      if (value === undefined || value === '' || (inline === undefined && value.startsWith('--'))) {
        return fail('--task-file needs a path, or - to read the task from stdin.\n' + NODE_TASK_DIGEST_USAGE,
          'Run: phm node task-digest --help', 'usage');
      }
      taskFile = value;
      continue;
    }
    let value: string | undefined;
    let inline = false;
    if (arg === '--task-part') value = args[++i];
    else if (arg.startsWith('--task-part=')) { value = arg.slice('--task-part='.length); inline = true; }
    else return fail(`Unknown argument ${arg}.\n${NODE_TASK_DIGEST_USAGE}`, 'Run: phm node task-digest --help', 'usage');
    if (value === undefined || (!inline && value.startsWith('--'))) {
      return fail('--task-part needs a value.\n' + NODE_TASK_DIGEST_USAGE, 'Run: phm node task-digest --help', 'usage');
    }
    const joined = (text ?? '') + value;
    if (value.length > NODE_TASK_PART_LIMIT || Buffer.byteLength(joined) > NODE_TASK_LIMIT) {
      return fail('Invalid embedded node task: --task-part is limited to 4000 characters per part and 16 KiB in total.',
        'Split the task into smaller --task-part values or shorten it. Run: phm node task-digest --help', 'bad-task');
    }
    text = joined;
  }
  if (taskFile !== undefined && text !== undefined) {
    return fail('--task-file cannot be combined with --task-part: both name the embedded task text.',
      'Use --task-file for the whole text, or --task-part for parts you assembled yourself. Run: phm node task-digest --help', 'usage');
  }
  if (taskFile !== undefined) {
    try {
      text = taskFile === '-' ? await (deps.readStdin ?? readTaskFileStdin)() : await readFile(taskFile, 'utf8');
    } catch {
      return fail(taskFile === '-'
          ? 'Could not read the task from stdin.'
          : `Cannot read the task file ${JSON.stringify(taskFile)}.`,
        'Pipe the task text on stdin, or pass a readable file path. Run: phm node task-digest --help', 'bad-task-file');
    }
  }
  if (text === undefined) {
    return fail(`--task-part or --task-file is required.\n${NODE_TASK_DIGEST_USAGE}`,
      'Add --task-part <text> or --task-file <path>. Run: phm node task-digest --help', 'missing-flag');
  }
  const digest = nodeTaskDigest(text);
  if (digest === null) {
    return fail('Invalid embedded node task: the text must be non-empty UTF-8 of at most 16 KiB and carry no secret-shaped strings.',
      'Pass plain task text within those limits. Run: phm node task-digest --help', 'bad-task');
  }
  console.log(json ? JSON.stringify({ schemaVersion: 1, command: 'task-digest', readOnly: true, taskSha256: digest }) : digest);
  return 0;
}
