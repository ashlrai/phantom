/** `ashlr fleet lane-target` — agent-native lane worker targets. Reads and
 * writes <runsDir>/queue/slots.json through the same core the desktop Capacity
 * view and phone LaneTargetSheet use, so a Sol leader, planner pass or
 * reset-release operator can see and set per-lane targets without a UI.
 * Writes go through setLaneTarget: bounds enforced by the core, temp+rename
 * persistence and a lane-target-changes.log audit line per change. */
import { isAbsolute } from 'node:path';
import { rejectUnknownOptions } from './args.js';
import { makeColors, isTty, pad } from './ui.js';
import {
  LaneTargetError,
  readLaneTargets,
  setLaneTarget,
  type LaneTargetsV1,
} from '../core/fleet/runs-lane-targets.js';

const { red } = makeColors(isTty());
const USAGE = 'usage: ashlr fleet lane-target [<lane> [<target>]] [--reason <text>] [--json] [--runs-dir <abs>]';
const CHANGED_BY = 'ashlr fleet lane-target';

const ago = (iso: string | null, nowMs: number): string => {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  const m = Math.floor(Math.max(0, nowMs - Date.parse(iso)) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
};

/** Pure, no-color render — unit-testable without I/O. */
export function formatLaneTargets(snapshot: LaneTargetsV1, nowMs = Date.now()): string {
  const lines = [`Lane targets — slots.json ${snapshot.sourceState} · generated ${ago(snapshot.generatedAt, nowMs) || snapshot.generatedAt}`, ''];
  const heldCell = (row: LaneTargetsV1['lanes'][number]): string => !row.held
    ? (row.pausedFrom !== null ? `target was ${row.pausedFrom}` : '—')
    : `held${row.heldReason ? `: ${row.heldReason}` : ''}${row.heldUntil ? ` until ${row.heldUntil}` : ''}` +
      `${row.pausedFrom !== null ? ` · target was ${row.pausedFrom}` : ''}`;
  const L = Math.max(4, ...snapshot.lanes.map(l => l.lane.length));
  const B = Math.max(13, ...snapshot.lanes.map(l => `${l.floor}..${l.ceiling ?? 'none'}`.length));
  const H = Math.max(4, ...snapshot.lanes.map(l => heldCell(l).length));
  lines.push(`  ${pad('lane', L)} ${pad('target', 6)} ${pad('floor..ceiling', B)} ${pad('held', H)} last change`);
  lines.push(`  ${'─'.repeat(L + B + H + 24)}`);
  if (snapshot.lanes.length === 0) lines.push('  (no lanes — queue/slots.json is missing or empty)');
  for (const row of snapshot.lanes) {
    const change = [ago(row.lastChange, nowMs), row.changedBy].filter(v => v).join(' · ') || '—';
    lines.push(`  ${pad(row.lane, L)} ${pad(String(row.target), 6)} ${pad(`${row.floor}..${row.ceiling ?? 'none'}`, B)} ${pad(heldCell(row), H)} ${change}`);
  }
  for (const skip of snapshot.skipped ?? []) lines.push('', `  skipped lane ${skip.lane}: ${skip.reason}`);
  if (snapshot.sourceState !== 'healthy') lines.push('', `  source degraded: slots.json reads as "${snapshot.sourceState}" — targets shown may be incomplete.`);
  return lines.join('\n');
}

export async function cmdFleetLaneTarget(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(`${USAGE}\n  no args: table every lane's target, bounds, hold and last change (read-only).\n  <lane>: print that lane's row. <lane> <target>: set the target; bounds are\n  enforced by the core, a held lane keeps its hold and the target applies when it lifts.`);
    return 0;
  }
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--runs-dir', '--reason'] });
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the sibling fleet verbs follow. The verb
  // can write a target, so the envelope is not marked read-only.
  const refuse = (message: string): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'lane-target',
      error: { code: 'usage', message: `fleet lane-target: ${message}`, fix: 'Run: phm fleet lane-target --help' } }));
    process.stderr.write(red('error: ') + `fleet lane-target: ${message}\n${USAGE}\n`);
    return 2;
  };
  if (bad) return refuse(bad.message);
  let json = false;
  let runsDir: string | undefined;
  let reason: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') { positional.push(...args.slice(i + 1)); break; }
    if (arg === '--json') json = true;
    else if (arg === '--runs-dir') runsDir = args[++i];
    else if (arg === '--reason') reason = args[++i];
    else positional.push(arg);
  }
  if (runsDir !== undefined && !isAbsolute(runsDir)) {
    return refuse('--runs-dir requires an absolute path');
  }
  if (positional.length > 2) {
    return refuse(`expected at most <lane> <target>, got ${positional.length} arguments`);
  }
  if (reason !== undefined && positional.length < 2) {
    return refuse('--reason only applies when setting a target');
  }
  const [lane, targetArg] = positional;
  const snapshot = await readLaneTargets({ runsDir });
  if (lane === undefined) {
    console.log(json ? JSON.stringify(snapshot) : formatLaneTargets(snapshot));
    return 0;
  }
  const row = snapshot.lanes.find(l => l.lane === lane);
  if (targetArg === undefined) {
    if (!row) {
      // --json gets the same command envelope on stdout with the typed
      // 'lane-unknown' code so a consumer branches without parsing prose.
      if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'lane-target',
        error: { code: 'lane-unknown', message: `fleet lane-target: lane-unknown: ${lane}`,
          fix: `Run: phm fleet lane-target --help (or omit <lane> to list every lane)` } }));
      process.stderr.write(red('error: ') + `fleet lane-target: lane-unknown: ${lane}` +
        `${snapshot.sourceState === 'healthy' ? '' : ` (slots.json ${snapshot.sourceState})`}\n`);
      return 1;
    }
    console.log(json ? JSON.stringify(snapshot) : formatLaneTargets({ ...snapshot, lanes: [row] }));
    return 0;
  }
  if (!/^\d+$/.test(targetArg)) {
    return refuse(`invalid-target: expected a non-negative integer, got: ${targetArg}`);
  }
  try {
    const next = await setLaneTarget(lane, Number(targetArg), {
      runsDir,
      changedBy: reason ? `${CHANGED_BY}: ${reason}` : CHANGED_BY,
    });
    if (json) {
      console.log(JSON.stringify(next));
      return 0;
    }
    const updated = next.lanes.find(l => l.lane === lane);
    console.log(`${lane}: ${row?.target ?? '?'} -> ${updated?.target ?? targetArg} (ceiling ${updated ? updated.ceiling ?? 'none' : '?'})` +
      `${updated?.held ? `\nheld: ${updated.heldReason ?? 'no reason recorded'}${updated.heldUntil ? ` until ${updated.heldUntil}` : ''}; the target applies when the hold lifts` : ''}`);
    return 0;
  } catch (error) {
    // --json gets the same command envelope on stdout — the LaneTargetError
    // code ('out-of-range', 'unavailable', ...) rides as error.code so a
    // consumer branches without parsing prose.
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'lane-target',
      error: { code: error instanceof LaneTargetError ? error.code : 'unavailable',
        message: `fleet lane-target: ${error instanceof LaneTargetError ? error.code : 'unavailable'}: ${(error as Error).message}`,
        fix: 'Check the lane name and target bounds (see --help), then retry.' } }));
    if (error instanceof LaneTargetError) {
      process.stderr.write(red('error: ') + `fleet lane-target: ${error.code}: ${error.message}\n`);
    } else {
      process.stderr.write(red('error: ') + `fleet lane-target: unavailable: ${(error as Error).message}\n`);
    }
    return 1;
  }
}
