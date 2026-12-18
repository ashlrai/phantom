/** UTF-16 code-unit ordering comparator for deterministic sorts. */
export function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
