/** The one IO projection of the leader orchestration journal: reads
 * `orchestration.json` through the specialist roster's verified-file read
 * and projects it with the shared schema into the
 * `OrchestrationJournalRead` document `ashlr fleet orchestration-read`,
 * `fleet_orchestration_read` and the improve lane's orchestration backlog
 * all serve, so the surfaces can never disagree. The schema, path and read
 * contract live in `./orchestration-journal.js`; this module owns only the
 * file read. A missing file is a verified-empty `source: 'missing'`
 * journal; a present but unreadable or schema-invalid file throws — the
 * caller reports unavailable, never an invented empty page. */
import { journalSchema, orchestrationJournalPath,
  type OrchestrationJournalRead, type OrchestrationJournalReadInput } from './orchestration-journal.js';
import { readSpecialistFile, specialistRosterDirectory } from './roster.js';

export interface OrchestrationJournalReadDeps {
  /** Specialist roster directory; defaults to the shared fleet roster home.
   * Internal/test injection only — no CLI flag or MCP argument retargets it. */
  directory?: string;
}

/** One bounded read of the leader orchestration journal: receipts newest
 * assignedAt first, optional exact status/job filters, `limit` rows. */
export async function readOrchestrationJournal(
  input: OrchestrationJournalReadInput,
  deps: OrchestrationJournalReadDeps = {},
): Promise<OrchestrationJournalRead> {
  const directory = deps.directory ?? specialistRosterDirectory();
  const raw = await readSpecialistFile(orchestrationJournalPath(directory));
  const journal = journalSchema.parse(raw === null ? { version: 1, receipts: [] } : JSON.parse(raw));
  const receipts = journal.receipts.sort((a, b) => Date.parse(b.assignedAt) - Date.parse(a.assignedAt));
  // Counts and unresolved reservations describe the entire journal, even when rows are filtered or capped.
  const counts: OrchestrationJournalRead['counts'] = { reserved: 0, admitted: 0, complete: 0 };
  for (const receipt of receipts) counts[receipt.status]++;
  const matching = receipts.filter(receipt => (input.status === undefined || receipt.status === input.status)
    && (input.job === undefined || receipt.job === input.job));
  return {
    schemaVersion: 1, authority: 'none', source: raw === null ? 'missing' : 'ok',
    total: matching.length, truncated: matching.length > input.limit, counts,
    unresolved: receipts.filter(receipt => receipt.status === 'reserved')
      .map(({ job, specialist, assignedAt }) => ({ job, specialist, assignedAt })),
    receipts: matching.slice(0, input.limit),
  };
}
