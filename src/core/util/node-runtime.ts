/**
 * The Node.js runtime floor package.json `engines.node` declares: stable
 * >= 22.15.0. `phm doctor`'s node check and the standalone `phm node join`
 * gate share this one rule — keep it in sync with engines.node.
 */
export const NODE_RUNTIME_MIN = '22.15.0';

const FLOOR = /^(\d+)\.(\d+)\.(\d+)$/.exec(NODE_RUNTIME_MIN)!;
const FLOOR_MAJOR = Number(FLOOR[1]);
const FLOOR_MINOR = Number(FLOOR[2]);

export const NODE_RUNTIME_INSTALL = `Run \`nvm install ${FLOOR_MAJOR}\` if you use nvm, or use the installer at https://nodejs.org. Verify with \`node --version\`.`;

/** True when a `process.version`-style 'vX.Y.Z' meets the engines floor.
 * Prerelease and unparseable spellings are unsupported — an unreadable
 * version is never assumed ready. Major-only checks miss early releases of
 * the floor minor, so the comparison stays major+minor. */
export function nodeRuntimeSupported(version: string): boolean {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > FLOOR_MAJOR || (major === FLOOR_MAJOR && minor >= FLOOR_MINOR);
}
