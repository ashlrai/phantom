/** Thin `phm comms diagnose` shell: the projection lives in
 * src/core/comms/diagnose.ts so `fleet_comms_diagnose` serves the identical
 * read; this file only prints it and maps blocked/unavailable checks to
 * exit 1. Explicit projections prevent identities/config/errors escaping. */
import { diagnoseComms, type CommsDiagnoseDeps, type CommsDiagnoseResult } from '../core/comms/diagnose.js';

export type { CommsDiagnoseDeps };

export async function cmdCommsDiagnose(json: boolean, deps: CommsDiagnoseDeps = {}): Promise<number> {
  const result = await diagnoseComms(deps);
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    printCommsDiagnose(result);
  }
  return result.checks.some(check => check.state === 'blocked' || check.state === 'unavailable') ? 1 : 0;
}

function printCommsDiagnose(result: CommsDiagnoseResult): void {
  console.log('Channel diagnostics (local evidence only; delivery unverified)');
  for (const check of result.checks) console.log(`${check.id}: ${check.state} (${check.reason}); next: ${check.nextStep}`);
  if (result.requests.windowed === true) console.log('requests-store: read covered the newest tail only — older records unobserved');
  if (result.requests.skipped !== undefined && result.requests.skipped > 0) console.log(`requests-store: ${result.requests.skipped} damaged request record${result.requests.skipped === 1 ? '' : 's'} skipped — counts are a floor`);
  if (result.requests.sendFailing !== null && result.requests.sendFailing > 0) console.log(`requests-store: ${result.requests.sendFailing} pending request${result.requests.sendFailing === 1 ? '' : 's'} recording failed sends — each rejection counts toward the undelivered-expiry budget`);
  if (result.email.counts) console.log(`email-outbox-counts: queued=${result.email.counts.queued} drafted=${result.email.counts.drafted} sent=${result.email.counts.sent} stuck=${result.email.counts.stuck} (local evidence only)`);
  console.log('email: config and counts are local evidence only; not Gmail triage coverage or proof of delivery');
}
