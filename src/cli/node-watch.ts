/**
 * Shared keep-alive machinery for `phm node <verb> --watch [--every <seconds>]`
 * (beat, renew): repeat the ordinary verb on an interval until a non-zero exit
 * or the stop signal. The watch flags are consumed here and never forwarded,
 * so the fleet flag table and the pool wire protocol are unchanged — an older
 * primary or store parser never sees them.
 */
import { setTimeout as delay } from 'node:timers/promises';

export const NODE_WATCH_DEFAULT_SECONDS = 10;
/** Sessions and claims expire 30 s after the last beat/renew; the interval stays well inside that. */
export const NODE_WATCH_MAX_SECONDS = 25;
/** Sub-second passes would spin the store's fsync'd transactions for no lease benefit. */
export const NODE_WATCH_MIN_SECONDS = 1;

export interface NodeWatchFlags {
  /** Verb arguments with --watch/--every removed; everything else passes through verbatim. */
  base: string[];
  everyMs: number;
  everySeconds: number;
}

/** The dispatcher-level watch switch, bare or with an inline `=value`: both
 * spellings route to the watch parser so `--watch=x` is refused there as a
 * valued switch instead of reaching the verb parser, which would report the
 * documented flag as unknown. `--every` routes too: it is a documented watch
 * flag, so a stray interval (no `--watch`) is refused there as missing its
 * switch rather than reported unknown by the verb parser. */
export function hasNodeWatchFlag(args: readonly string[]): boolean {
  return args.some(a => a === '--watch' || a.startsWith('--watch=') ||
    a === '--every' || a.startsWith('--every='));
}

function everySeconds(raw: string): number | null {
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;
  const seconds = Number(raw);
  return seconds >= NODE_WATCH_MIN_SECONDS && seconds <= NODE_WATCH_MAX_SECONDS ? seconds : null;
}

/** --watch and --every are dispatcher flags: they are stripped here and never reach the verb parser. */
export function parseNodeWatchFlags(args: string[]): NodeWatchFlags | { error: string } {
  const base: string[] = [];
  let every: number | undefined;
  let watch = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--watch') {
      // A repeated --watch is the same doubled-flag mistake every verb parser
      // refuses — here the flag is stripped before the verb ever sees it, so
      // the refusal has to live in this parser or the second spelling passes
      // silently. --every already answers the same way below.
      if (watch) return { error: '--watch was given more than once.' };
      watch = true;
      continue;
    }
    // A switch given '=value' is not an unknown flag — it exists and takes
    // nothing, the same refusal the fleet parser gives --json=x. Letting it
    // fall through used to deny a documented flag outright.
    if (arg.startsWith('--watch=')) return { error: '--watch takes no value; pass it on its own.' };
    if (arg === '--every' || arg.startsWith('--every=')) {
      const inline = arg === '--every' ? undefined : arg.slice('--every='.length);
      const raw = inline ?? args[++i];
      if (raw === undefined || raw.startsWith('--')) return { error: '--every needs a number of seconds.' };
      if (every !== undefined) return { error: '--every was given more than once.' };
      const seconds = everySeconds(raw);
      if (seconds === null) return { error: `--every must be a number of seconds at least ${NODE_WATCH_MIN_SECONDS} and at most ${NODE_WATCH_MAX_SECONDS}.` };
      every = seconds;
      continue;
    }
    base.push(arg);
  }
  // --every tunes the repeat interval, so it means nothing without --watch:
  // hasNodeWatchFlag routed a stray interval here on purpose, and the verb
  // parser would otherwise misreport the documented flag as unknown. Name
  // the missing switch instead — the same "name the real defect" rule the
  // fleet parser applies to a valued --json.
  if (!watch && every !== undefined) {
    return { error: '--every only applies together with --watch — add --watch to repeat on the interval, or drop --every for a single pass.' };
  }
  const seconds = every ?? NODE_WATCH_DEFAULT_SECONDS;
  return { base, everyMs: Math.round(seconds * 1000), everySeconds: seconds };
}

export interface NodeWatchLoopDeps {
  /** One verb pass; the caller supplies the dispatch (pool-aware where it matters). */
  run: (args: string[]) => Promise<number>;
  /** Per-pass arguments, called each pass; defaults to the caller's base flags verbatim. */
  argsFor?: (base: string[]) => string[];
  /** Last chance before a non-zero pass ends the watch: return true when the
   * failure was recovered (for example a session-expired beat that rejoined),
   * and the loop sleeps one interval and passes again; false or absent keeps
   * the verb's exit code. Only consulted on non-zero exits. */
  recover?: (code: number) => Promise<boolean>;
  /** Injectable for tests; production waits on a timer the stop signal can cut short. */
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** Test seam: an aborted signal stops the loop exactly like SIGINT/SIGTERM. */
  signal?: AbortSignal;
}

export interface NodeWatchLoopOptions extends NodeWatchLoopDeps {
  /** Envelope `command` field on the stop line ('beat', 'renew'). */
  command: string;
  flags: NodeWatchFlags;
  /** Plain-text line printed when the loop stops on a signal. */
  stoppedText: string;
}

/** Repeat the ordinary verb on the watch interval until a non-zero exit or the stop signal. */
export async function runNodeWatchLoop(opts: NodeWatchLoopOptions): Promise<number> {
  const json = opts.flags.base.includes('--json');
  const log = opts.log ?? ((line: string) => console.log(line));
  const ac = new AbortController();
  const stop = () => ac.abort();
  const signal = opts.signal ?? ac.signal;
  if (!opts.signal) {
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
  const pause = opts.sleep ?? ((ms: number) => delay(ms, undefined, { signal }).then(() => undefined, () => undefined));
  try {
    for (;;) {
      if (signal.aborted) break;
      const code = await opts.run(opts.argsFor ? opts.argsFor(opts.flags.base) : opts.flags.base);
      if (code !== 0 && !(opts.recover && await opts.recover(code))) return code;
      await pause(opts.flags.everyMs);
    }
  } finally {
    if (!opts.signal) {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }
  if (json) log(JSON.stringify({ schemaVersion: 1, command: opts.command, watch: { stopped: 'signal', everySeconds: opts.flags.everySeconds } }));
  else log(opts.stoppedText);
  return 0;
}
