/** Explicit local startup for the dormant phone gateway. No Tunnel/DNS work. */
import { loadConfigReadOnly } from '../config.js';
import { listNeedsMason } from '../fleet/needs-mason-resolve.js';
import { createTelegramFleetNotifier } from '../comms/telegram-fleet-notify.js';
import { readBoundedResponse, readRemoteGatewayConfig } from './remote-access.js';
import { createRemoteDeviceStore } from './remote-device-store.js';
import { startRemoteReadGateway } from './remote-gateway.js';
import { startRemoteAdminSocket } from './remote-admin.js';
import { createRemotePush } from './remote-push.js';
import { readLeaderRepliesForPush } from './remote-push-leader.js';
import { createRemotePushWatcher } from './remote-push-watcher.js';
import { loadOrCreateRemoteVapid } from './remote-push-vapid.js';
import { createPhoneSessionCustody } from './phone-session-custody.js';
import { killSwitchOn } from '../sandbox/policy.js';

/** KILL is on, so the phone gateway does not listen. The desktop server stays up. */
export class PhoneGatewayKilledError extends Error {
  constructor() {
    super('Phone gateway stays off while KILL is set');
    this.name = 'PhoneGatewayKilledError';
  }
}

/** Must be called only from an explicit Mac operator command. */
export async function startRemoteRuntime(configPath: string, hub: { port: number; readToken: string; token: string },
  options: { killed?: () => boolean; root?: string; gatewayPort?: number } = {}) {
  const killed = options.killed ?? (() => killSwitchOn());
  if (killed()) throw new PhoneGatewayKilledError();
  const { access, gatewayPort: configuredGatewayPort } = readRemoteGatewayConfig(configPath);
  const gatewayPort = options.gatewayPort ?? configuredGatewayPort;
  if (!Number.isInteger(gatewayPort) || gatewayPort < 0 || gatewayPort > 65535) {
    throw new Error('Remote gateway test override port is invalid');
  }
  if (gatewayPort === hub.port) throw new Error('Remote gateway must use a separate loopback port');
  const devices = createRemoteDeviceStore(options.root);
  // Bun's compiled sidecar can evaluate tsyringe before SimpleWebAuthn's
  // transitive polyfill import. Finish this import before loading pairing.
  await import('reflect-metadata');
  const { createRemotePairing } = await import('./remote-pairing.js');
  const pairing = createRemotePairing(access, devices);
  // Explicit remote startup creates a stable private VAPID identity once.
  // Only its public half is exposed by the authenticated gateway route.
  const push = createRemotePush(loadOrCreateRemoteVapid(access.publicOrigin), devices);
  const root = options.root;
  let gateway: Awaited<ReturnType<typeof startRemoteReadGateway>>;
  try {
    gateway = await startRemoteReadGateway({ access, hub: { port: hub.port, readToken: hub.readToken,
      mutationToken: hub.token }, devices, pairing, push, mobileAssetsEnabled: true, port: gatewayPort,
      killed, sessionCustody: createPhoneSessionCustody(root) });
  } catch (error) { push.close(); throw error; }
  let admin: Awaited<ReturnType<typeof startRemoteAdminSocket>> | null = null;
  try {
    admin = await startRemoteAdminSocket(pairing, devices, root, undefined, { publicOrigin: access.publicOrigin });
    const readLocal = async (target: string): Promise<unknown> => {
      const response = await fetch(`http://127.0.0.1:${hub.port}${target}`, {
        headers: { 'x-ashlr-token': hub.readToken }, redirect: 'manual', signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json') || !response.body) {
        throw new Error('Local activity unavailable');
      }
      const bytes = await readBoundedResponse(response, 1024 * 1024);
      if (!bytes) throw new Error('Local activity too large');
      return JSON.parse(bytes.toString('utf8')) as unknown;
    };
    // A config read failure must not disable the existing phone push path.
    let telegram: ReturnType<typeof createTelegramFleetNotifier> = async () => undefined;
    try { telegram = createTelegramFleetNotifier({ cfg: loadConfigReadOnly() }); } catch { /* Best effort. */ }
    const watcher = createRemotePushWatcher({
      read: (since) => readLocal(`/api/verse/activity${since ? `?since=${encodeURIComponent(since)}` : ''}`),
      readFleet: () => readLocal('/api/verse/fleet/runs'),
      readNeedsMason: async () => listNeedsMason(),
      readLeaderReplies: () => readLeaderRepliesForPush(readLocal),
      send: (kind, detail) => Promise.allSettled([
        Promise.resolve().then(() => push.send(kind, detail)),
        Promise.resolve().then(() => kind === 'leader-reply' ? undefined : telegram(kind, detail)),
      ]),
    });
    watcher.start();
    const activeAdmin = admin;
    return { gateway, admin: activeAdmin, publicOrigin: access.publicOrigin, async close() {
      watcher.stop();
      try { await activeAdmin.close(); }
      finally { await gateway.close(); push.close(); }
    } };
  } catch (error) {
    try { await admin?.close(); }
    finally { await gateway.close(); push.close(); }
    throw error;
  }
}
