/**
 * Escape every RegExp metacharacter so `text` matches literally inside a
 * `new RegExp(...)` source or a regex literal. `/` needs no escaping in a
 * RegExp source; callers that escaped it anyway compiled identical regexes.
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
