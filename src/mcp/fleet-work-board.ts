/**
 * `fleet_work_board` MCP adapter — a re-export shim. The parser,
 * reader, envelope metadata and work-board projection live in
 * `src/core/comms/work-board-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_comms_work_board`) validate
 * identically and can never disagree on the argument rule, the filter
 * semantics or the honest per-store coverage. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`
 * imports.
 */
export {
  parseCommsWorkBoardArgs as parseFleetWorkBoardArgs,
  readCommsWorkBoard as readFleetWorkBoard,
} from '../core/comms/work-board-mcp.js';
export type {
  CommsWorkBoardArgs as FleetWorkBoardArgs,
  CommsWorkBoardDeps as FleetWorkBoardDeps,
  CommsWorkBoardResult as FleetWorkBoardResult,
} from '../core/comms/work-board-mcp.js';
