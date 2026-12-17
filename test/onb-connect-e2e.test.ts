import { readFile } from 'node:fs/promises';
import { Agent, createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig, saveConfig } from '../src/core/config.js';
import { createAutomation } from '../src/core/automations/index.js';
import type { OnboardStatusReport } from '../src/core/onboard.js';
import { RESOURCE_CATALOG } from '../src/core/onboard/catalog.js';
import { NAV_GROUPS } from '../src/web-ui/app/nav-config.js';
import { readAuthHeaders, startServer } from './helpers/authenticated-web-server.js';
import { makeFixture } from './helpers/h1-fixture.js';

const transport = vi.hoisted(() => ({ server: undefined as Server | undefined }));
vi.mock('node:http', async (importOriginal) => {
  const http = await importOriginal<typeof import('node:http')>();
  return { ...http, createServer: (...args: Parameters<typeof http.createServer>) =>
    (transport.server = http.createServer(...args)) };
});

vi.mock('../src/core/readiness.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/readiness.js')>(),
  resolveCliOnPath: (binary: string) => binary === 'codex' ? 'fixture-bin/codex' : null,
  probeCliLogin: async (command: string) => command === 'codex login status' ? 'logged-in' : 'unknown',
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Paired streams preserve Node's HTTP parsing on hosts with TCP disabled.
function connect(server: Server): Duplex {
  const peer = (other: () => Duplex) => new Duplex({
    read() {},
    write(chunk, _encoding, done) { other().push(chunk); done(); },
    final(done) { other().push(null); done(); },
  });
  const client: Duplex = peer(() => receiver);
  const receiver = peer(() => client);
  server.emit('connection', receiver);
  return client;
}

it('walks Connect Resources from the public page through the local dashboard', async ({ onTestFinished }) => {
  const fixture = makeFixture();
  onTestFinished(fixture.cleanup);
  for (const { keyEnvName } of RESOURCE_CATALOG) {
    if (keyEnvName) vi.stubEnv(keyEnvName, undefined);
  }
  const keyFixture = 'connect-presence-fixture';
  vi.stubEnv('OPENAI_API_KEY', keyFixture);

  const html = await readFile(new URL('../site/connect.html', import.meta.url), 'utf8');
  const unexpected: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if ((init?.method ?? 'GET') !== 'GET') throw new Error('Connect probes must be read-only');
    if (url.href === 'https://phm.dev/connect') return new Response(html, { headers: { 'Content-Type': 'text/html' } });
    if (url.hostname === '127.0.0.1') return new Response(null, { status: 404 });
    unexpected.push(url.origin);
    throw new Error('Unexpected outbound request in Connect fixture');
  });

  // ONB-4's probe uses node:http, so the model server is a real loopback listener.
  // Created before the console server so the transport capture keeps the console.
  const modelRequests: string[] = [];
  const modelServer = createServer((req, res) => {
    modelRequests.push(`${req.method} ${req.url}`);
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => modelServer.close(() => resolve())));
  const cfg = loadConfig();
  cfg.models = { ...cfg.models, omlx: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1` };
  saveConfig(cfg);

  const agent = await createAutomation({
    name: 'Connect fixture schedule', enabled: true,
    trigger: { kind: 'schedule', rrule: 'FREQ=DAILY;BYHOUR=2' },
    lane: 'fleet', repos: ['*'],
  });
  const consoleServer = await startServer(loadConfig(), { port: 0, open: false, allowDispatch: true });
  onTestFinished(() => consoleServer.close());
  const agentTransport = new Agent();
  agentTransport.createConnection = () => connect(transport.server!);
  onTestFinished(() => agentTransport.destroy());
  const call = (path: string, headers?: Record<string, string>, body?: string) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: consoleServer.port, agent: agentTransport, path,
        method: body === undefined ? 'GET' : 'POST', headers, signal: AbortSignal.timeout(5_000),
      }, async (res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        } catch (error) { reject(error); }
      });
      req.once('error', reject).end(body);
    });
  const statusPath = '/api/onboard/status';
  const status = async () => {
    const { status: code, body } = await call(statusPath, readAuthHeaders(consoleServer.port));
    expect(code).toBe(200);
    expect(body.includes(keyFixture), 'ONB-3 keeps input values out of status').toBe(false);
    return JSON.parse(body) as OnboardStatusReport;
  };
  const post = (path: string, body: unknown) =>
    call(path, { 'Content-Type': 'application/json', 'x-ashlr-token': consoleServer.token }, JSON.stringify(body));

  const landing = await fetch('https://phm.dev/connect');
  expect(landing.status, 'ONB-9 serves the public entry point').toBe(200);
  expect(landing.headers.get('content-type')).toContain('text/html');
  const page = await landing.text();
  expect(page).toContain('npm install -g @ashlr/phantom');
  expect(page).not.toMatch(/<(?:form|input|script)\b/i);
  const link = page.match(/href="([^"]+)">Open Connect Resources<\/a>/)?.[1];
  expect(link).toBe('http://127.0.0.1:7777/next/#/connect');
  expect(NAV_GROUPS.flatMap(({ leaves }) => leaves), 'ONB-1 registers the public page handoff')
    .toContainEqual(expect.objectContaining({ path: new URL(link!).hash.slice(1), implemented: true }));
  expect((await call(statusPath)).status).toBe(401);

  const optIn = await post('/api/onboard/local-models', { enabled: true });
  expect(optIn.status, 'ONB-4 opts in to local model probes').toBe(200);
  expect(loadConfig().onboard?.localModels?.enabled).toBe(true);

  const initial = await status();
  const resource = (id: string) => initial.resources.find((row) => row.id === id);
  const balance = (id: string) => initial.balance.resources.find((row) => row.id === id);
  expect(initial.resources.map(({ id }) => id)).toEqual(RESOURCE_CATALOG.map(({ id }) => id));
  expect(resource('codex'), 'ONB-2 detects the signed-in subscription')
    .toMatchObject({ installed: true, loginState: 'logged-in', selectedPlanTier: null });
  expect(resource('openai')?.keyPresent, 'ONB-3 reports API key presence locally').toBe(true);
  expect(resource('omlx')?.endpointUp, 'ONB-4 probes the local model server').toBe(true);
  expect(modelRequests, 'ONB-4 probes only the read-only models endpoint').toContain('GET /v1/models');
  expect(modelRequests.every((line) => line === 'GET /v1/models')).toBe(true);
  expect(balance('this-computer')?.evidence, 'ONB-5 identifies the current computer').toBe('self');
  expect(balance('cloud-computer')?.connected, 'ONB-6 reports an unconfigured cloud computer').toBe(false);
  expect(initial.agents.agents, 'ONB-7 surfaces the local schedule')
    .toEqual([expect.objectContaining({ id: agent.id, enabled: true })]);
  expect(initial.balance.connected, 'ONB-8 summarizes the detected evidence')
    .toEqual(['codex', 'openai', 'omlx', 'this-computer', 'proactive-agents']);

  expect((await post('/api/onboard/plan-tier', { resourceId: 'codex', planTier: 'Pro' })).status).toBe(200);
  expect((await post(`/api/verse/automations/${agent.id}/disable`, {})).status).toBe(200);
  const updated = await status();
  expect(loadConfig().onboard?.planTiers?.codex).toBe('Pro');
  expect(updated.balance).toMatchObject({
    connected: ['codex', 'openai', 'omlx', 'this-computer'],
    scheduledAgents: { total: 1, enabled: 0 },
    resources: expect.arrayContaining([expect.objectContaining({ id: 'codex', selectedPlanTier: 'Pro' })]),
  });

  expect((await post('/api/onboard/plan-tier', { resourceId: 'codex', planTier: null })).status).toBe(200);
  const cleared = await status();
  expect(cleared.resources.find(({ id }) => id === 'codex')?.selectedPlanTier).toBeNull();
  expect(loadConfig().onboard?.planTiers?.codex).toBeUndefined();
  expect(unexpected).toEqual([]);
});
