/**
 * Claim-execution evidence for the isolated read-only fleet MCP server.
 * The shared adapter lives in `src/core/fleet/claim-execution-mcp.ts` so the
 * native `phm mcp` gateway's `ashlr_fleet_claim_execution` serves the exact
 * same bounded read; this module stays as the fleet-server import seam.
 */
export {
  CLAIM_EXECUTION_READ_DEADLINE_MS,
  handleFleetClaimExecutionTool,
  parseFleetClaimExecutionArgs,
  readFleetClaimExecution,
} from '../core/fleet/claim-execution-mcp.js';
export type { ClaimExecutionDeps } from '../core/fleet/claim-execution-evidence.js';
