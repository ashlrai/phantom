import { resolve } from 'node:path';
import { readReleaseBacklog } from '../core/release/backlog.js';
import { runsRoot } from '../core/fleet/ledger-lines.js';
import { compactBriefLines, readCompactBrief, writeCompactBrief } from '../core/fleet/leader-compact-brief.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';

const BRIEF_USAGE = 'Usage: phm leader brief [--json] [--write <path>] [--frame <cli>]';

export async function cmdLeaderBrief(args: string[]): Promise<number> {
  const rest = [...args], json = rest.includes('--json');
  if (json) rest.splice(rest.indexOf('--json'), 1);
  // The same --frame rule `phm leader show` applies: one of the session
  // CLIs; a missing or unknown value is a usage error. Family names, stop
  // reasons and pool verdicts are agent-authored text.
  const frameIndex = rest.indexOf('--frame');
  let frame: BusCli | undefined;
  if (frameIndex >= 0) {
    const value = rest[frameIndex + 1];
    if (value === undefined || value.startsWith('-') || !(BUS_CLIS as readonly string[]).includes(value)) {
      console.error(BRIEF_USAGE);
      return 2;
    }
    frame = value as BusCli;
    rest.splice(frameIndex, 2);
  }
  const index = rest.indexOf('--write'), file = index >= 0 ? rest[index + 1] : undefined;
  if (index >= 0 && file && !file.startsWith('-')) rest.splice(index, 2);
  if (rest.length) { console.error(BRIEF_USAGE); return 2; }
  try {
    await readReleaseBacklog();
    const root = runsRoot();
    const brief = file ? await writeCompactBrief(root, Date.now(), resolve(file)) : await readCompactBrief(root);
    const lines = compactBriefLines(brief);
    if (frame !== undefined) {
      const { frameLeaderBrief } = await import('../core/agents/bus-cli-adapters.js');
      const framed = frameLeaderBrief(frame, lines);
      console.log(json ? JSON.stringify({ ...brief, framed }) : framed);
    } else {
      console.log(json ? JSON.stringify(brief) : lines.join('\n'));
    }
    return 0;
  } catch { console.error('Leader brief could not be written: the runs folder or backlog is unreadable, or the --write path is not writable. Fix: run `phm leader --help`, and pass a `--write` path in a folder you own.'); return 1; }
}
