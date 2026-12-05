/**
 * `fleet_coordination_claims` MCP adapter — a re-export shim. The parser
 * and claims read live in `src/core/fleet/coordination-mcp.ts` (the read
 * itself is the shared `readCoordinationClaims` projection) so the isolated
 * fleet server and the native `phm mcp` gateway
 * (`ashlr_fleet_coordination_claims`) validate identically and can never
 * disagree on an argument rule or a row's honest coverage. See that
 * module's header for the full contract.
 */
export {
  parseFleetCoordinationClaimsArgs,
  readFleetCoordinationClaims,
} from '../core/fleet/coordination-mcp.js';
