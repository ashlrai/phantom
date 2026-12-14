/** Thin `phm comms diagnose` shell: the projection and its human lines live
 * in src/core/comms/diagnose.ts so `fleet_comms_diagnose`,
 * `ashlr_comms_diagnose` and `ashlr fleet comms-diagnose` serve the
 * identical read and print the identical lines; this file only dispatches
 * and maps blocked/unavailable checks to exit 1. Explicit projections
 * prevent identities/config/errors escaping. */
import { commsDiagnoseLines, diagnoseComms, type CommsDiagnoseDeps } from '../core/comms/diagnose.js';

export type { CommsDiagnoseDeps };

export async function cmdCommsDiagnose(json: boolean, deps: CommsDiagnoseDeps = {}): Promise<number> {
  const result = await diagnoseComms(deps);
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    for (const line of commsDiagnoseLines(result)) console.log(line);
  }
  return result.checks.some(check => check.state === 'blocked' || check.state === 'unavailable') ? 1 : 0;
}
