/** Shared orchestration.json schema: the leader loop and the CoS peer-plan path write it, the fleet orchestration-read verb, the `fleet_orchestration_read` MCP tool and the improve lane's orchestration backlog all project the same document so the surfaces can never disagree. The read contract (statuses, limits, argument and result shapes) lives here beside the schema; the one IO projection is `readOrchestrationJournal` in `./orchestration-read.js`. */
import { join } from 'node:path';
import { z } from 'zod';

/** Lane and specialist labels that mark a receipt written by the chief-of-staff worker, not the leader loop. */
export const COS_PEER_PLAN_LANE = 'cos';
export const COS_PEER_PLAN_SPECIALIST = 'chief-of-staff';

export const receiptSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/), job: z.string().max(64), lane: z.string().max(64),
  specialist: z.string().max(64), assignedAt: z.string().datetime(),
  status: z.enum(['reserved', 'admitted', 'complete']),
  delivery: z.string().max(64).optional(), slack: z.string().max(64).optional(),
  /** CoS peer plans only: ids of the peer messages the plan produced (references, never bodies). Absent on older journals. */
  peerMessages: z.array(z.string().regex(/^peer-[a-f0-9-]{36}$/)).max(8).optional(),
}).strict();
export const journalSchema = z.object({ version: z.literal(1), receipts: z.array(receiptSchema).max(2000) }).strict();
export type OrchestrationJournal = z.infer<typeof journalSchema>;
export const orchestrationJournalPath = (directory: string): string => join(directory, 'orchestration.json');

// ─── The read contract ──────────────────────────────────────────────

export const ORCHESTRATION_READ_STATUSES = ['reserved', 'admitted', 'complete'] as const;
export type OrchestrationReadStatus = (typeof ORCHESTRATION_READ_STATUSES)[number];
export const DEFAULT_ORCHESTRATION_READ_LIMIT = 25;
export const MAX_ORCHESTRATION_READ_LIMIT = 100;

export interface OrchestrationJournalReadInput {
  status?: OrchestrationReadStatus;
  job?: string;
  limit: number;
}

export interface OrchestrationJournalRead {
  schemaVersion: 1;
  authority: 'none';
  source: 'missing' | 'ok';
  /** Matching receipts before the limit — the whole filtered set's size. */
  total: number;
  truncated: boolean;
  /** Global status counts over the entire journal, even when rows are
   * filtered or capped — a filtered page never passes as the whole journal. */
  counts: Record<OrchestrationReadStatus, number>;
  /** Every unresolved `reserved` receipt in the whole journal, uncapped. */
  unresolved: { job: string; specialist: string; assignedAt: string }[];
  receipts: OrchestrationJournal['receipts'];
}
