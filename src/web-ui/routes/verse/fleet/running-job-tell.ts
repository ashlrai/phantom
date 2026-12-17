/** Prefill for the Tell-the-fleet dialog from a stuck "Running now" row. Only these fields, never paths or tokens. */
export function runningJobTellPrefill(job: { id: string; lane: string; repo: string; elapsed: number | 'unknown'; lastLogWrite: string; lastLine: string }): string {
  const running = job.elapsed === 'unknown' ? 'running time unknown' : `running ${Math.floor(job.elapsed / 60)}m`;
  const line = job.lastLine.replace(/\s+/g, ' ').trim().slice(0, 120).trim();
  return `Re ${job.id} (${job.lane}, ${job.repo}): stuck, ${running}, last log write ${job.lastLogWrite}.${line ? ` Last line: "${line}".` : ''} `;
}
