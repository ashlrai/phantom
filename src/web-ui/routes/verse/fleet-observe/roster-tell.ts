import type { ObserveRosterRow } from './observe-model.js';

const MAX_BLOCKERS_LENGTH = 200;
const MAX_TITLE_LENGTH = 60;

function singleLine(text: string): string {
  return text.replaceAll('—', '-').replace(/\s+/g, ' ').trim();
}

/** Code-point safe truncation; a cut ends in an ellipsis. */
function clip(text: string, max: number): string {
  const characters = [...text];
  return characters.length > max ? `${characters.slice(0, max - 1).join('').trimEnd()}…` : text;
}

export function rosterBlockedTellPrefill(row: ObserveRosterRow): string {
  const title = clip(singleLine(row.title ?? ''), MAX_TITLE_LENGTH);
  const owner = singleLine(row.ownership ?? '') || 'unknown';
  const head = `Re session ${singleLine(row.sessionId)}${title ? ` "${title}"` : ''} (${singleLine(row.provider)}, owner ${owner}) is blocked`;
  const blockers = clip(singleLine(row.blockers), MAX_BLOCKERS_LENGTH);
  if (!blockers) return `${head}. `;
  return `${head}: ${blockers}${/[.!?…]$/.test(blockers) ? '' : '.'} `;
}

export function rosterBlockedTellLabel(row: ObserveRosterRow): string {
  return `Tell the leaders about blocked session ${row.sessionId}`;
}
