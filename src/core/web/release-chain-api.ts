import { readReleaseChainStatus } from '../fleet/release-chain-status.js';
import { envRunsDir } from '../fleet/dispatch-events-path.js';

/** Read the same local signing evidence as the fleet CLI. */
export function releaseChainResponse(runsDir = envRunsDir()) {
  return readReleaseChainStatus({ runsDir });
}
