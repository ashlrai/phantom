type IncidentTellInput =
  | { kind: 'stuck'; job: string | null; lane: string; text: string }
  | { kind: 'held'; text: string }
  | { kind: 'ci'; text: string; url: string | null };

const MAX_TEXT_LENGTH = 200;

function singleLine(text: string): string {
  return text.replaceAll('—', '-').replace(/\s+/g, ' ').trim();
}

export function incidentTellPrefill(input: IncidentTellInput): string {
  const normalized = singleLine(input.text) || 'Details unavailable';
  const characters = [...normalized];
  const text = characters.length > MAX_TEXT_LENGTH
    ? `${characters.slice(0, MAX_TEXT_LENGTH - 1).join('').trimEnd()}…`
    : normalized;

  let prefix: string;
  let url = '';
  switch (input.kind) {
    case 'stuck': {
      const job = singleLine(input.job ?? '');
      const lane = singleLine(input.lane);
      prefix = job ? `Re ${job} (${lane}) looks stuck` : lane ? `Lane ${lane}` : 'Stuck sessions';
      break;
    }
    case 'held':
      prefix = 'Held lane';
      break;
    case 'ci':
      prefix = 'CI incident';
      url = singleLine(input.url?.replaceAll('—', '%E2%80%94') ?? '');
      break;
  }

  if (url) return `${prefix}: ${text} ${url}. `;
  const punctuation = /[.!?…]$/.test(text) ? '' : '.';
  return `${prefix}: ${text}${punctuation} `;
}
