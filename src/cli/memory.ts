import { unknownChoiceMessage } from './errors.js';
import { MEMORY_KINDS, MemoryError, addMemory, forgetMemory, isMemoryKind, listMemory, searchMemory, type MemoryKind } from '../core/cos/memory.js';

const USAGE = `phm memory add "<text>" --kind preference|doctrine|fact [--source <label>] [--json]
phm memory list [--kind preference|doctrine|fact] [--json]
phm memory search <term...> [--json]
phm memory forget <id> [--json]
Entries live in ~/.phantom/memory/. Secret-shaped text is refused; use Phantom Secrets binding names. See docs/MEMORY.md.`;

export async function cmdMemory(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const emit = (v: unknown): void => { console.log(JSON.stringify(v, null, json ? 2 : undefined)); };
  const line = (e: { id: string; kind: string; text: string }): string => `${e.id}  [${e.kind}]  ${e.text.replace(/\s*\n\s*/g, ' ')}`;
  try {
    const a = args.filter(v => v !== '--json');
    const verb = a.shift();
    if (!verb || ['--help', '-h', 'help'].includes(verb) || a.includes('--help') || a.includes('-h')) { if (json) emit({ usage: USAGE }); else console.log(USAGE); return 0; }
    const flags: Record<string, string> = {};
    const rest: string[] = [];
    while (a.length) {
      const v = a.shift()!;
      if (v === '--kind' || v === '--source') {
        const value = a.shift();
        if (!value || value.startsWith('--') || flags[v] !== undefined) throw new MemoryError(`${v} needs a value, e.g. ${v === '--kind' ? '--kind fact' : '--source notes'}. Run phm memory --help.`);
        flags[v] = value;
      } else if (v.startsWith('--')) throw new MemoryError(unknownChoiceMessage('option', v, ['--kind', '--source', '--json'], 'phm memory --help'));
      else rest.push(v);
    }
    const kindFlag = flags['--kind'];
    let kind: MemoryKind | undefined;
    if (kindFlag !== undefined) {
      if (!isMemoryKind(kindFlag)) throw new MemoryError(`Unknown kind "${kindFlag}". Use one of ${MEMORY_KINDS.join(', ')}, e.g. --kind fact.`);
      kind = kindFlag;
    }
    if (verb === 'add') {
      if (rest.length !== 1) throw new MemoryError('`phm memory add` takes exactly one quoted text. Run phm memory add "<text>" --kind preference|doctrine|fact.');
      if (!kind) throw new MemoryError(`\`phm memory add\` needs --kind (${MEMORY_KINDS.join(', ')}). Run phm memory add "${rest[0]}" --kind fact.`);
      const entry = await addMemory({ kind, text: rest[0]!, source: flags['--source'] });
      if (json) emit({ ok: true, entry }); else console.log(`Remembered ${entry.id}`);
      return 0;
    }
    if (verb === 'list') {
      if (rest.length) throw new MemoryError('Unexpected arguments. Run phm memory --help.');
      const entries = await listMemory({ kind });
      if (json) emit({ ok: true, entries }); else for (const e of entries) console.log(line(e));
      return 0;
    }
    if (verb === 'search') {
      const entries = await searchMemory(rest.join(' '));
      if (json) emit({ ok: true, entries }); else for (const e of entries) console.log(line(e));
      return 0;
    }
    if (verb === 'forget') {
      if (rest.length !== 1) throw new MemoryError('`phm memory forget` needs one memory id. List ids with phm memory list, then run phm memory forget <id>.');
      const removed = await forgetMemory(rest[0]!);
      if (!removed) throw new MemoryError(`No memory with id ${rest[0]}. List ids with phm memory list.`);
      if (json) emit({ ok: true, removed: rest[0] }); else console.log(`Forgot ${rest[0]}`);
      return 0;
    }
    throw new MemoryError(unknownChoiceMessage('memory command', verb, ['add', 'list', 'search', 'forget'], 'phm memory --help'));
  } catch (e) {
    // Filesystem errors can carry paths or rejected data; relay only our own messages.
    const error = e instanceof MemoryError ? e.message : 'Memory operation failed. Check ~/.phantom/memory permissions and retry.';
    if (json) emit({ ok: false, error }); else console.error(error);
    return 2;
  }
}
