/**
 * core/fleet/live-map-style.ts — drawing constants for the fleet maps that the
 * browser imports directly.
 *
 * BROWSER-SAFE: no imports. live-map.ts reaches the fleet's Node-only stores
 * (job detail, telemetry, file locks), so a UI module that took a value from
 * it pulled Node code into the web bundle and crashed the Fleet view with
 * "Buffer is not defined". Keep this file free of imports.
 */

/** Message line thickness by count, shared by the 2D and 3D maps: 1 message is thin, 10 or more is the cap. Unknown counts draw thin. */
export const messageLineWidth = (count: number | null | undefined): number => Math.min(6, 1.25 + 0.5 * Math.max(1, count ?? 1));
