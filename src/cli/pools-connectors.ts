import { homedir } from 'node:os';
import { readPoolNodes, type PoolNodeInventory } from '../core/pools/nodes.js';
import { addPool, removePool } from '../core/pools/manifests.js';
import { discoverPools, syncPoolNode, testPool, type PoolServiceOptions } from '../core/pools/session-service.js';

function nodeLines(inventory: PoolNodeInventory): string {
  return inventory.nodes.map(node => {
    const load = node.load.load1 === null ? 'load unknown' : `load ${node.load.load1.toFixed(2)}/${node.load.loadMax}`;
    const logins = node.logins.map(login => `${login.site} (${login.verifiedAt})`).join(', ') || 'none verified';
    return `${node.node} (${node.reach})  ${load}  sessions ${logins}`;
  }).join('\n') || 'No pool inventory yet. Run phm pools discover.';
}

export async function cmdPoolConnectors(args: string[], options: PoolServiceOptions = { home: homedir() }): Promise<number> {
  const [verb, ...tail] = args;
  const json = tail.includes('--json');
  const words = tail.filter(word => word !== '--json');
  const emit = (value: unknown, text: string) => console.log(json ? JSON.stringify(value, null, 2) : text);
  const formatError = (reason: string, code: number) => {
    if (json) emit({ schema: 'pools.error.v1', reason }, reason);
    else console.error(reason);
    return code;
  };
  const usage = 'Invalid pool command arguments. Run phm pools --help.';
  try {
    if (verb === 'discover' && !words.length) {
      const result = await discoverPools(options);
      const proposals = result.proposals.map(item => `${item.id}${item.registered ? ' (registered)' : ''}  ${item.evidence.join(', ')}`);
      emit(result, [...proposals, nodeLines(result.inventory)].join('\n'));
      return 0;
    }
    if (verb === 'nodes' && (!words.length || (words.length === 2 && words[0] === '--sync'))) {
      const inventory = words.length ? await syncPoolNode(words[1]!, options) : readPoolNodes(options.home);
      emit(inventory, nodeLines(inventory));
      return 0;
    }
    if (words.length !== 1 || words[0]!.startsWith('--')) return formatError(usage, 2);
    const id = words[0]!;
    if (verb === 'add') {
      const manifest = addPool(options.home, id);
      emit({ schema: 'pools.add.v1', id: manifest.id }, `Registered ${manifest.id}.`);
      return 0;
    }
    if (verb === 'remove') {
      const removed = removePool(options.home, id);
      emit({ schema: 'pools.remove.v1', removed }, removed ? 'Pool registration removed.' : 'Pool has no local registration.');
      return 0;
    }
    if (verb === 'test') {
      const result = await testPool(id, options);
      if (!result) return formatError('Unknown pool. Run phm pools discover or add a manifest.', 1);
      const lines = result.readers.flatMap(reader => [
        `${reader.kind} #${reader.index + 1}  ${reader.reason}`,
        ...reader.attempts.map(attempt => `  ${attempt.node}  ${attempt.reason}`),
        ...reader.readings.map(row => `  ${row.windowId}  ${row.used ?? '?'} / ${row.limit ?? '?'} ${row.unit}`),
      ]);
      const winner = result.winner ? `Winner ${result.winner.kind} on ${result.winner.node}. ${result.winner.reason}` : result.reason!;
      emit(result, [...lines, winner].join('\n'));
      return result.winner ? 0 : 1;
    }
    return formatError(usage, 2);
  } catch {
    return formatError('Pool operation failed. Check the manifest, inventory, or trusted SSH alias.', 1);
  }
}
