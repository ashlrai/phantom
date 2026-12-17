import { ageText } from './comms-rows.js';

export interface IncidentWhen {
  when: string | null;
  dateTime: string | null;
  title: string | null;
}

/** Relative failure time for a CI incident row. All fields are null when the time is unknown, so nothing renders. */
export function incidentWhen(item: { at: string }, now: number): IncidentWhen {
  const when = ageText(item.at, now);
  if (when === null) return { when: null, dateTime: null, title: null };
  return { when, dateTime: item.at, title: `Failed ${new Date(item.at).toISOString()}` };
}
