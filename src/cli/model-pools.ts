/** phm models pools [--json]: the live model catalog per compute pool, routing, outcomes and pacing (read-only). */
import { readModelPools } from '../core/resources/model-pools.js';
import { pacingLine, type ModelPoolsView } from '../core/resources/model-pools-types.js';
import { defaultResourceLiveRunsDir } from '../core/usage/resource-live/feed.js';

export function formatModelPools(view: ModelPoolsView): string[] {
  const out: string[] = [];
  out.push('Model catalog ' + (view.catalogAt ?? 'missing (run ~/.ashlr-runs/bin/model_catalog.py)') + ' · routing ' + (view.routingAt ?? 'missing'));
  if (!view.pools.length) out.push('  No pools yet: the runtime has not written state/model-catalog.json.');
  for (const p of view.pools) {
    const t = p.tiers;
    out.push('');
    out.push(p.label + (p.kind === 'proactive_agent' ? '  (proactive agent: one opaque worker)' : '  ' + p.modelCount + ' models: ' + t.frontier + ' frontier, ' + t.work + ' work, ' + t.fast + ' fast' + (p.includedCount < p.modelCount ? ' (' + p.includedCount + ' included)' : '')));
    const pace = pacingLine(p.pacing);
    if (pace) out.push('  pacing   ' + pace);
    for (const r of p.routed) out.push('  route    ' + r.key.padEnd(24) + ' ' + r.model + (r.action !== 'keep' ? '   [' + r.action + ']' : ''));
    for (const m of p.topModels) out.push('  model    ' + m.id.padEnd(24) + ' ' + String(m.launches).padStart(5) + ' runs  ' + (m.mergeRate === null ? '  –' : String(Math.round(m.mergeRate * 100)).padStart(3) + '%') + ' merged' + (m.medianWallS ? '  ' + Math.round(m.medianWallS / 60) + ' min median' : ''));
    if (p.newModels.length) out.push('  new      ' + p.newModels.slice(0, 8).join(', '));
  }
  if (view.trials.length) {
    out.push('');
    out.push('Trials (new models get ' + 'a bounded run, then kept or reverted on merge outcomes):');
    for (const t of view.trials) out.push('  ' + t.key.padEnd(24) + ' ' + t.model + '  (was ' + t.incumbent + ')');
  }
  return out;
}

export async function cmdModelPools(json: boolean, runsDir = defaultResourceLiveRunsDir()): Promise<number> {
  const view = await readModelPools(runsDir);
  if (json) process.stdout.write(JSON.stringify(view, null, 2) + '\n');
  else process.stdout.write(formatModelPools(view).join('\n') + '\n');
  return 0;
}
