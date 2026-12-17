const MAX_LABEL_LENGTH = 160;

function singleLine(text: string): string {
  return text.replaceAll('—', '-').replace(/\s+/g, ' ').trim();
}

function formatStepLabel(label: string): string {
  const normalized = singleLine(label) || 'untitled';
  const characters = [...normalized];
  return characters.length > MAX_LABEL_LENGTH
    ? `${characters.slice(0, MAX_LABEL_LENGTH - 1).join('').trimEnd()}…`
    : normalized;
}

export function humanStepAnswerPrefill(row: { id: string; label: string }): string {
  const id = singleLine(row.id);
  return `Re human step${id ? ` ${id}` : ''} (${formatStepLabel(row.label)}): `;
}

export function humanStepAnswerLabel(row: { id: string; label: string }): string {
  return `Answer human step ${formatStepLabel(row.label)}`;
}
