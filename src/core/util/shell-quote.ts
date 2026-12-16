/**
 * src/core/util/shell-quote.ts — POSIX shell quoting for command lines Phantom
 * writes into scripts or shows to an operator.
 *
 * `shellQuote` always single-quotes (safe for any value, including paths fed
 * to `cd`/`exec`). `shellWord` leaves an argument bare when it is made only of
 * characters no POSIX shell treats specially, so displayed commands read the
 * way an operator would type them. `shellJoin` renders a whole argv that way.
 */

/** Characters that never need quoting in a POSIX shell word. */
const BARE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** `value` wrapped in single quotes, with embedded quotes escaped. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `value` bare when it is a plain word, otherwise single-quoted. */
export function shellWord(value: string): string {
  return BARE_WORD.test(value) ? value : shellQuote(value);
}

/** An argv as one command line, plain words left bare. */
export function shellJoin(argv: readonly string[]): string {
  return argv.map(shellWord).join(' ');
}
