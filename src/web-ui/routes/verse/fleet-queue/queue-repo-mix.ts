/** The fields needed to classify a queued job. */
export interface QueueItemShape {
  lane: string;
  id?: string | null;
  repo?: string | null;
}

export function isPhantomJob(item: QueueItemShape): boolean {
  return /^(?:[^/]+\/)?phantom$/i.test(item.repo?.trim() ?? '')
    || (item.id?.startsWith('RQ-PHX-') ?? false);
}

export const PERSONAL_PHANTOM_RESTOCK_MIN = 20;

export function restockNotice(byLane: ReadonlyArray<{ lane: string; phantom?: number }>): string | null {
  const personal = byLane.find((lane) => lane.lane === 'codex-personal');
  return personal?.phantom !== undefined && personal.phantom < PERSONAL_PHANTOM_RESTOCK_MIN
    ? `Only ${personal.phantom} Phantom lines are ready on codex-personal; under ${PERSONAL_PHANTOM_RESTOCK_MIN} the author adds filler on the next restock.`
    : null;
}
