import type { SessionDetail } from '../../../../core/observe/types.js';

const MAX_BODY_LENGTH = 200;
const NO_REASON = 'No reason given.';

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function rosterDetailText(detail: SessionDetail): string {
  const transcript = singleLine(detail.transcript ?? 'unknown');
  return singleLine(`${detail.sessionId}: ${detail.state}. ${detail.reason ?? NO_REASON} Transcript: ${transcript}.`);
}

export function rosterTellPrefill(detail: SessionDetail): string {
  const transcript = singleLine(detail.transcript ?? '').replaceAll('—', '-');
  const inboxText = (value: string) => {
    const text = singleLine(value).replaceAll('—', '-');
    return transcript ? text.replaceAll(transcript, '[transcript]') : text;
  };
  const prefix = `Re session ${inboxText(detail.sessionId)} (${inboxText(detail.provider ?? 'unknown')}, task ${inboxText(detail.task ?? 'unknown')})`;
  const body = `${detail.state}. ${inboxText(detail.reason ?? NO_REASON)}`.trimEnd();
  const characters = [...body];
  const text = characters.length > MAX_BODY_LENGTH
    ? `${characters.slice(0, MAX_BODY_LENGTH - 1).join('').trimEnd()}…`
    : body;
  return `${prefix}: ${text} `;
}
