import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ashlrHome } from '../../cloud/store.js';
import { readStableRegularFile } from '../../util/stable-file-read.js';
import { validSshHost } from './ssh.js';
import { validId } from './state.js';

export interface PoolConfig {
  role: 'primary' | 'backup' | 'worker';
  primary: string;
  backup: string;
  owner: string;
  node: string;
}
export function readPoolConfig(): PoolConfig | null {
  // A missing config is not a write. poolDirectory() creates the directory,
  // so a read must not call it until the file is known to exist.
  const root = join(ashlrHome(), 'node-pool'), path = join(root, 'config.json');
  if (!existsSync(path)) return null;
  const read = readStableRegularFile(path, { anchorPath: root, maxFileBytes: 4096, remainingBytes: 4096 });
  if (!read.ok) throw new Error('Invalid node pool config');
  const config: PoolConfig = JSON.parse(read.text);
  if (!config || !['primary', 'backup', 'worker'].includes(config.role) || !validSshHost(config.primary) ||
      !validSshHost(config.backup) || config.primary === config.backup || !validId(config.owner) || !validId(config.node) ||
      Object.keys(config).sort().join() !== 'backup,node,owner,primary,role') throw new Error('Invalid node pool config');
  return config;
}

/** The operator's three Mac profiles. Other node names use the normal OSS defaults. */
export function pooledModelMac(): 'main' | 'air' | 'muse' | 'unverified' | null {
  if (process.platform !== 'darwin') return null;
  let node: string | undefined;
  try { node = readPoolConfig()?.node.toLowerCase(); }
  catch { return 'unverified'; }
  if (node === 'main' || node === 'macbook-pro') return 'main';
  if (node === 'air' || node === 'georgebryantcronk') return 'air';
  return node === 'muse' ? 'muse' : null;
}

export function restrictedModelMac(): boolean {
  const node = pooledModelMac();
  return node === 'air' || node === 'muse' || node === 'unverified';
}
