import type { ComputerCard, ComputersView } from '../fleet-host/computers-model.js';

/** The slice of a query entry the Machines row reads. */
export interface MachinesRead {
  status: string;
  data?: ComputersView | null;
  updatedAt?: number | null;
}

function ageWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
}

/**
 * Rows and note for the Machines row. A failed refresh keeps the last good
 * rows with a note; a failed first read stays empty ("Computers unknown.").
 */
export function machinesReadState(read: MachinesRead, nowMs: number): { computers: ComputerCard[] | undefined; note: string | null } {
  if (read.status !== 'error') return { computers: read.data?.computers, note: null };
  const cached = read.data?.computers;
  if (!cached) return { computers: [], note: null };
  const note = typeof read.updatedAt === 'number'
    ? `Last refresh failed, showing data from ${ageWords(nowMs - read.updatedAt)} ago.`
    : 'Last refresh failed, showing the last reading.';
  return { computers: cached, note };
}
