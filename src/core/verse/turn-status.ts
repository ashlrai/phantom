import { stripVTControlCharacters } from 'node:util';

/** Deterministic assistant copy; these lines never invoke a model or grant tools. */
export function statusLine(text: string, limit: number): string {
  // Node's stripVTControlCharacters leaves part of a BEL-terminated OSC such as a
  // terminal title, so whole OSC sequences go first (ESC ] or C1 OSC, ended by BEL or ST).
  // eslint-disable-next-line no-control-regex -- matches terminal OSC sequences so they never reach status copy.
  const withoutOsc = text.replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, '');
  const line = stripVTControlCharacters(withoutOsc).replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim();
  const cut = line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  return line.length > limit ? `${cut}…` : line;
}

export function turnAcknowledgement(task: string): string {
  return `I’m working on: ${statusLine(task, 100)}`;
}

export function turnResult(task: string, answer: string, outcome: 'ok' | 'failed' | 'cancelled'): string {
  const name = statusLine(task, 100);
  if (outcome === 'cancelled') return `Stopped: ${name}`;
  if (outcome === 'failed') return `Turn failed: ${name}`;
  const result = statusLine(answer, 160);
  return result ? `Result for ${name}: ${result}` : `Turn finished: ${name}. No response text was returned.`;
}
