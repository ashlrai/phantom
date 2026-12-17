const MAX_PREFILL_LENGTH = 400;

function singleLine(text: string | null | undefined): string {
  if (typeof text !== 'string') return '';
  return text.replaceAll('—', '-').replace(/\s+/g, ' ').trim();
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

export function stageNeedsTell(stage: { state: string }): boolean {
  return stage.state === 'blocked' || stage.state === 'failed';
}

export function releaseStageTellPrefill(
  stage: { id: string; label: string; state: string; detail?: string | null },
  bottleneck?: { reason: string } | null,
): string {
  const label = singleLine(stage.label) || singleLine(stage.id) || 'stage';
  const state = singleLine(stage.state) || 'unknown';
  const detail = singleLine(stage.detail);
  const reason = singleLine(bottleneck?.reason);

  const parts = [`Release pipeline: ${label} is ${state}.`];
  if (detail) parts.push(sentence(detail));
  if (reason) parts.push(`Bottleneck: ${sentence(reason)}`);

  const full = `${parts.join(' ')} `;
  if (full.length <= MAX_PREFILL_LENGTH) return full;
  return `${truncateToMax(parts.join(' '), MAX_PREFILL_LENGTH - 2)}… `;
}
