const MAX_PREFILL_LENGTH = 400;

export interface UpdateTellInput {
  phase: string | null;
  version: string | null;
  reason: string | null;
  appVersion: string;
  lastApply: { outcome: string; reason?: string | null; finishedAt?: string | null } | null;
}

function singleLine(text: string | null | undefined): string {
  if (typeof text !== 'string') return '';
  return text
    .replaceAll('—', '-')
    .replace(/(?:\/Users|\/home)\/[^/\s]+(?=\/|\s|$)/g, '~')
    .replace(/\s+/g, ' ')
    .trim();
}

function sentence(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function truncateToMax(body: string, maxLength: number): string {
  let out = '';
  for (const ch of body) {
    if (out.length + ch.length > maxLength) break;
    out += ch;
  }
  return out.trimEnd();
}

export function updateNeedsTell(input: Pick<UpdateTellInput, 'phase' | 'lastApply'>): boolean {
  if (input.phase === 'failed' || input.phase === 'adoption-held') return true;
  const outcome = input.lastApply?.outcome;
  return outcome === 'refused' || outcome === 'failed';
}

export function updateTellPrefill(input: UpdateTellInput): string {
  let verb: string;
  let reason = singleLine(input.reason);
  if (input.phase === 'failed') verb = 'failed';
  else if (input.phase === 'adoption-held') verb = 'held';
  else {
    verb = `${singleLine(input.lastApply?.outcome) || 'failed'} (last apply)`;
    reason = reason || singleLine(input.lastApply?.reason);
  }
  const head = `Phantom self-update ${verb}`;
  const parts = [reason ? `${head}: ${sentence(reason)}` : `${head}.`];
  const running = singleLine(input.appVersion);
  const target = singleLine(input.version);
  const versions = [running && `Running ${running}`, target && `target ${target}`].filter(Boolean).join(', ');
  if (versions) parts.push(`${versions}.`);
  const body = parts.join(' ');
  if (body.length + 1 <= MAX_PREFILL_LENGTH) return `${body} `;
  return `${truncateToMax(body, MAX_PREFILL_LENGTH - 2)}… `;
}
