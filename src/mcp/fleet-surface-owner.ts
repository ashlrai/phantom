/**
 * `fleet_surface_owner` MCP adapter — a re-export shim. The surface
 * catalog check, the bounded read, the unavailable-on-throw honesty and
 * the authority note live in `src/core/fleet/surface-owner-mcp.ts` so
 * the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_fleet_surface_owner`) validate identically and can never
 * disagree on the argument rule, the surface enum, the read deadline or
 * the honest UNKNOWN verdict. See that module's header for the full
 * contract — `surface` is required and must name one of the closed
 * SURFACES entries, every other key is refused before any store read,
 * and claims are advisory evidence, never ownership proof.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet surface-owner tests import.
 */
export {
  SURFACE_OWNER_READ_DEADLINE_MS, handleFleetSurfaceOwnerTool,
  parseFleetSurfaceOwnerArgs, readFleetSurfaceOwner,
} from '../core/fleet/surface-owner-mcp.js';
