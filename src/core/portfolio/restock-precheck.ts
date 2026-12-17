import type { RestockCandidate } from './restock-lint.js';

export const RESTOCK_PRECHECK_CLASSIFICATIONS = [
  'duplicate-work',
  'invalid-target',
  'transient-failure',
  'unproven-completion',
  'unknown',
] as const;

export type RestockPrecheckClassification = (typeof RESTOCK_PRECHECK_CLASSIFICATIONS)[number];
export type RestockPrecheckAction = 'check-pr' | 'fix-candidate' | 'retry' | 'inspect-evidence' | 'inspect-precheck';
export type RestockPrecheckReceiptKind = 'skip' | 'reject' | 'retry' | 'error';
export type RestockPrecheckTargetKind = 'job-id' | 'target-pr' | 'candidate' | 'precheck';

export interface RestockPrecheckContext {
  receipt: RestockPrecheckReceiptKind;
  target: RestockPrecheckTargetKind;
  pr?: number;
  state?: 'OPEN' | 'GREEN' | 'MERGED' | 'CLOSED';
}

export interface RestockPrecheckResult {
  code: number | null;
  reason: string;
  classification: RestockPrecheckClassification;
  action: RestockPrecheckAction;
  detail: string;
  retryable: boolean;
  context: RestockPrecheckContext;
}

const SAFE_REASON = /^[A-Za-z0-9_.-]{1,80}$/;
const RECEIPT_REASON = '([A-Za-z0-9_.-]+)';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function receiptReason(output: string, pattern: RegExp): string | null {
  const match = pattern.exec(output);
  if (!match) return null;
  const reason = match[1];
  return reason && SAFE_REASON.test(reason) ? reason : null;
}

function decision(result: RestockPrecheckResult): RestockPrecheckResult {
  return result;
}

export function transientPrecheckFailure(reason: string, detail: string): RestockPrecheckResult {
  return decision({
    code: null,
    reason,
    classification: 'transient-failure',
    action: 'retry',
    detail,
    retryable: true,
    context: { receipt: 'error', target: 'precheck' },
  });
}

export function classifyRestockPrecheckReceipt(
  item: Pick<RestockCandidate, 'jobId'>,
  code: number | null,
  output: string,
): RestockPrecheckResult {
  const job = escapeRegex(item.jobId);
  if (code === 0 && new RegExp(`^GO ${job}\\n?$`).test(output)) {
    return decision({
      code: 0,
      reason: 'ready',
      classification: 'unknown',
      action: 'inspect-precheck',
      detail: 'Ready to launch.',
      retryable: false,
      context: { receipt: 'skip', target: 'candidate' },
    });
  }

  const skipReason = code === null ? null : receiptReason(output, new RegExp(`^SKIP ${job} code=${code} reason=${RECEIPT_REASON}\\n?$`));
  const retryReason = code === 75 ? receiptReason(output, new RegExp(`^RETRY code=75 reason=${RECEIPT_REASON}\\n?$`)) : null;
  const rejectReason = code === 64 ? receiptReason(output, new RegExp(`^REJECT code=64 reason=${RECEIPT_REASON}\\n?$`)) : null;
  const reason = skipReason ?? retryReason ?? rejectReason;

  if (code === 10 && reason) {
    const merged = /^id_merged_pr_([1-9][0-9]*)$/.exec(reason);
    if (merged) {
      return decision({
        code,
        reason,
        classification: 'duplicate-work',
        action: 'check-pr',
        detail: `Merged PR #${merged[1]} already covers this job id; do not queue duplicate work.`,
        retryable: false,
        context: { receipt: 'skip', target: 'job-id', pr: Number(merged[1]), state: 'MERGED' },
      });
    }
    const target = /^pr_([1-9][0-9]*)_(MERGED|CLOSED)$/.exec(reason);
    if (target) {
      return decision({
        code,
        reason,
        classification: 'invalid-target',
        action: 'fix-candidate',
        detail: `Target PR #${target[1]} is already ${target[2]}; retarget or drop this candidate instead of launching it.`,
        retryable: false,
        context: { receipt: 'skip', target: 'target-pr', pr: Number(target[1]), state: target[2] as 'MERGED' | 'CLOSED' },
      });
    }
  }

  if (code === 11 && reason) {
    const target = /^pr_([1-9][0-9]*)_green_clean$/.exec(reason);
    if (target) {
      return decision({
        code,
        reason,
        classification: 'invalid-target',
        action: 'check-pr',
        detail: `Target PR #${target[1]} is already open and green; inspect that PR before queuing more work against it.`,
        retryable: false,
        context: { receipt: 'skip', target: 'target-pr', pr: Number(target[1]), state: 'GREEN' },
      });
    }
  }

  if (code === 12 && reason) {
    const duplicate = /^id_open_pr_([1-9][0-9]*)$/.exec(reason);
    if (duplicate) {
      return decision({
        code,
        reason,
        classification: 'duplicate-work',
        action: 'check-pr',
        detail: `Open PR #${duplicate[1]} already claims this job id; check it before starting duplicate work.`,
        retryable: true,
        context: { receipt: 'skip', target: 'job-id', pr: Number(duplicate[1]), state: 'OPEN' },
      });
    }
  }

  if (code === 13 && reason && ['files_and_tests_exist', 'symbols_defined', 'invalid_or_unknown_receipt', 'unproven_completion'].includes(reason)) {
    return decision({
      code,
      reason,
      classification: 'unproven-completion',
      action: 'inspect-evidence',
      detail: 'The precheck saw incomplete completion evidence. Existing files or symbols are not enough to prove the work is already done.',
      retryable: true,
      context: { receipt: 'skip', target: 'candidate' },
    });
  }

  if (code === 64 && reason === 'invalid_job') {
    return decision({
      code,
      reason,
      classification: 'invalid-target',
      action: 'fix-candidate',
      detail: 'The candidate line is malformed or points at an invalid target. Fix the queue entry before planning it again.',
      retryable: false,
      context: { receipt: 'reject', target: 'candidate' },
    });
  }

  if (code === 75 && reason) {
    return decision({
      code,
      reason,
      classification: 'transient-failure',
      action: 'retry',
      detail: 'The precheck could not verify the target or duplicate state. Retry planning after the local checks recover.',
      retryable: true,
      context: { receipt: retryReason ? 'retry' : 'skip', target: 'precheck' },
    });
  }

  if (code === null) return transientPrecheckFailure('precheck_unavailable', 'The precheck did not run. Retry planning after restoring the local precheck tools.');
  return decision({
    code,
    reason: 'unexpected_receipt',
    classification: code === 64 ? 'invalid-target' : 'transient-failure',
    action: code === 64 ? 'fix-candidate' : 'retry',
    detail: code === 64
      ? 'The precheck rejected the candidate without a trusted receipt. Fix the queue entry before retrying it.'
      : `The precheck returned code ${code} without a trusted receipt. Retry planning after the precheck recovers.`,
    retryable: code !== 64,
    context: { receipt: 'error', target: code === 64 ? 'candidate' : 'precheck' },
  });
}
