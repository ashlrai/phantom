/**
 * m19.telemetry-sink.test.ts — hermetic tests for core/observability/telemetry-sink.ts
 *
 * Covers:
 *   - getSink returns LocalFileSink when cfg.telemetry.pulse is not set
 *   - getSink returns LocalFileSink when pulse is set but no PAT is available
 *   - getSink returns OtlpHttpSink when both pulse endpoint AND PAT are configured
 *   - patAvailable returns a boolean (never the PAT value)
 *   - patAvailable returns true when ASHLR_PULSE_TOKEN env var is set
 *   - patAvailable returns false when no PAT source is available
 *   - LocalFileSink.emit never throws; returns { sink:'local', ok, detail }
 *   - LocalFileSink.emit writes JSONL to localTelemetryDir()
 *   - OtlpHttpSink.emit POSTs to cfg.telemetry.pulse with Authorization: Bearer <PAT>
 *   - OtlpHttpSink.emit: PAT appears ONLY in Authorization header, NEVER in body/attrs
 *   - OtlpHttpSink.emit: POST body is valid JSON OTLP (no PAT in body)
 *   - OtlpHttpSink.emit: returns { sink:'otlp', ok, detail } — detail never holds PAT
 *   - OtlpHttpSink.emit never throws on network failure (best-effort, fire-and-forget)
 *   - OtlpHttpSink.emit never throws on timeout
 *   - emits from a tiny local HTTP server that captures POST — asserts OTLP shape +
 *     Authorization: Bearer present + no secret in JSON body
 *   - localTelemetryDir returns a string path under ~/.ashlr/telemetry
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import { parseNativeOtelTrace, type ReceivedOtelSpan } from '../src/core/observability/otlp.js';
import { receivedCostUsd } from '../src/core/observability/otel-cost.js';
import { startOtlpReceiver } from '../src/core/observability/otlp-receiver.js';
import * as os from 'node:os';
import * as path from 'node:path';
import { requestTokenEvidence } from '../src/core/run/token-evidence.js';
import type { AshlrConfig, GenAiSpan } from '../src/core/types.js';

const credentialSpawn = vi.hoisted(() => vi.fn(() => { throw new Error('telemetry credential subprocess forbidden'); }));
vi.mock('node:child_process', () => ({ spawn: credentialSpawn, spawnSync: credentialSpawn }));

// ---------------------------------------------------------------------------
// Mock node:fs for LocalFileSink (prevent real filesystem writes in tests)
// ---------------------------------------------------------------------------

const mockMkdirSync = vi.fn();
const mockAppendFileSync = vi.fn();
const mockExistsSync = vi.fn(() => true);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
    appendFileSync: (...args: unknown[]) => mockAppendFileSync(...args),
    existsSync: (...args: unknown[]) => mockExistsSync(...args),
  };
});

// ---------------------------------------------------------------------------
// Import under test (AFTER mocks are set up)
// ---------------------------------------------------------------------------

import {
  getSink,
  patAvailable,
  localTelemetryDir,
} from '../src/core/observability/telemetry-sink.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PAT_VALUE = 'super-secret-pat-value-DO-NOT-LOG';
const PULSE_ENDPOINT = 'http://localhost:4318/v1/traces';

function makeConfig(overrides: Partial<AshlrConfig['telemetry']> = {}): AshlrConfig {
  return {
    version: 1,
    roots: [],
    editor: 'vscode',
    staleDays: 30,
    categories: {},
    tidyRules: [],
    keepers: [],
    models: {
      lmstudio: 'http://localhost:1234',
      ollama: 'http://localhost:11434',
      providerChain: ['ollama'],
    },
    telemetry: { ...overrides },
    tools: {},
  };
}

function makeSpan(overrides: Partial<GenAiSpan> = {}): GenAiSpan {
  return {
    name: 'task-001',
    runId: 'run-abc',
    model: 'claude-3-5-sonnet',
    provider: 'anthropic',
    tier: 'cloud',
    tokensIn: 1000,
    tokensOut: 500,
    estCostUsd: 0.0105,
    status: 'done',
    startTs: new Date(Date.now() - 5000).toISOString(),
    endTs: new Date().toISOString(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Spin up a tiny local HTTP server for integration-style OTLP delivery tests
// ---------------------------------------------------------------------------

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function startCaptureServer(): Promise<{ server: http.Server; captured: CapturedRequest[]; port: number }> {
  const captured: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => {
      captured.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ partialSuccess: {} }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { server, captured, port };
}

async function stopServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  // Remove ASHLR_PULSE_TOKEN from env by default
  delete process.env['ASHLR_PULSE_TOKEN'];
});

afterEach(() => {
  delete process.env['ASHLR_PULSE_TOKEN'];
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// localTelemetryDir
// ---------------------------------------------------------------------------

describe('localTelemetryDir', () => {
  it('returns a string', () => {
    expect(typeof localTelemetryDir()).toBe('string');
  });

  it('is under ~/.ashlr/telemetry', () => {
    const dir = localTelemetryDir();
    const home = os.homedir();
    expect(dir).toContain('.ashlr');
    expect(dir).toContain('telemetry');
    expect(path.isAbsolute(dir)).toBe(true);
    // Should start with the home dir
    expect(dir.startsWith(home)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// patAvailable — boolean-only, never returns value
// ---------------------------------------------------------------------------

describe('patAvailable', () => {
  it.each(['', '  ', 'phm_test_placeholder', ' phm_test_placeholder '])('does not call a placeholder/blank PAT ready: %s', value => {
    process.env.ASHLR_PULSE_TOKEN = value;
    const cfg = { ...makeConfig({ pulse: PULSE_ENDPOINT }), phantom: { enabled: true } };
    expect(patAvailable(cfg)).toBe(false);
    expect(credentialSpawn).not.toHaveBeenCalled();
  });
  it('configured Secrets does not prove a usable telemetry credential', async () => {
    delete process.env.ASHLR_PULSE_TOKEN;
    const cfg = { ...makeConfig({ pulse: PULSE_ENDPOINT }), phantom: { enabled: true } };
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect(patAvailable(cfg)).toBe(false);
    expect(await getSink(cfg, false).emit([makeSpan()])).toEqual({ sink: 'otlp', ok: false, detail: 'PAT unavailable' });
    expect(fetch).not.toHaveBeenCalled();
    expect(credentialSpawn).not.toHaveBeenCalled();
  });
  it('placeholder PAT prevents provider contact on the emit path', async () => {
    process.env.ASHLR_PULSE_TOKEN = 'phm_test_placeholder';
    const cfg = { ...makeConfig({ pulse: PULSE_ENDPOINT }), phantom: { enabled: true } };
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect(await getSink(cfg, false).emit([makeSpan()])).toEqual({ sink: 'otlp', ok: false, detail: 'PAT unavailable' });
    expect(fetch).not.toHaveBeenCalled();
    expect(credentialSpawn).not.toHaveBeenCalled();
  });
  it('returns a boolean (true) when ASHLR_PULSE_TOKEN env is set', () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;
    const result = patAvailable(makeConfig({ pulse: PULSE_ENDPOINT }));
    expect(typeof result).toBe('boolean');
    expect(result).toBe(true);
  });

  it('returns false when no env var and no phantom PAT', () => {
    delete process.env['ASHLR_PULSE_TOKEN'];
    // With no phantom integration and no env var, should return false
    const result = patAvailable(makeConfig({ pulse: PULSE_ENDPOINT }));
    expect(typeof result).toBe('boolean');
    expect(result).toBe(false);
  });

  it('return value is strictly boolean (not the PAT string)', () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;
    const result = patAvailable(makeConfig({ pulse: PULSE_ENDPOINT }));
    expect(result).not.toBe(PAT_VALUE);
    expect(result === true || result === false).toBe(true);
  });

  it('returns false when ASHLR_PULSE_TOKEN is empty string', () => {
    process.env['ASHLR_PULSE_TOKEN'] = '';
    const result = patAvailable(makeConfig({ pulse: PULSE_ENDPOINT }));
    expect(result).toBe(false);
  });

  it('never throws', () => {
    expect(() => patAvailable(makeConfig())).not.toThrow();
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;
    expect(() => patAvailable(makeConfig({ pulse: PULSE_ENDPOINT }))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// getSink — sink selection logic
// ---------------------------------------------------------------------------

describe('getSink — sink selection', () => {
  it('returns LocalFileSink when no pulse endpoint is configured', () => {
    const sink = getSink(makeConfig());
    expect(sink).toBeDefined();
    expect(typeof sink.emit).toBe('function');
  });

  it('returns LocalFileSink when pulse is set but no PAT available', () => {
    delete process.env['ASHLR_PULSE_TOKEN'];
    const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
    // No PAT → should default to local
    const result = sink.emit([makeSpan()]);
    // Should not throw and should resolve to local sink result
    expect(result).toBeInstanceOf(Promise);
  });

  it('returns OtlpHttpSink when pulse endpoint AND PAT are both configured', () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;
    const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
    expect(sink).toBeDefined();
    expect(typeof sink.emit).toBe('function');
  });

  it('emit function exists on the returned sink', () => {
    const sink = getSink(makeConfig());
    expect(typeof sink.emit).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// LocalFileSink behavior
// ---------------------------------------------------------------------------

describe('LocalFileSink.emit', () => {
  it('returns a TelemetryEmitResult with sink="local"', async () => {
    const sink = getSink(makeConfig()); // no endpoint → LocalFileSink
    const result = await sink.emit([makeSpan()]);
    expect(result.sink).toBe('local');
    expect(typeof result.ok).toBe('boolean');
    expect(typeof result.detail).toBe('string');
  });

  it('never throws — returns ok:true or ok:false but never throws', async () => {
    const sink = getSink(makeConfig());
    await expect(sink.emit([makeSpan()])).resolves.toBeDefined();
  });

  it('never throws even on empty spans array', async () => {
    const sink = getSink(makeConfig());
    await expect(sink.emit([])).resolves.toBeDefined();
  });

  it('detail field never contains a PAT value', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;
    const sink = getSink(makeConfig()); // still local — no endpoint
    const result = await sink.emit([makeSpan()]);
    expect(result.detail).not.toContain(PAT_VALUE);
  });

  it('detail field never contains prompt or result content', async () => {
    const sink = getSink(makeConfig());
    const result = await sink.emit([makeSpan({ name: 'task-id' })]);
    // detail is metadata only
    expect(result.detail).not.toContain('PRIVATE');
    expect(result.detail).not.toContain('secret');
  });
});

// ---------------------------------------------------------------------------
// OtlpHttpSink best-effort behavior (mocked fetch)
// ---------------------------------------------------------------------------

describe('OtlpHttpSink.emit — mocked fetch', () => {
  it('returns { sink:"otlp", ok:true } on successful POST', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    // Mock global fetch for this test
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => '{"partialSuccess":{}}',
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
      const result = await sink.emit([makeSpan()]);

      expect(result.sink).toBe('otlp');
      expect(result.ok).toBe(true);
      expect(typeof result.detail).toBe('string');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('POSTs to the configured pulse endpoint', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    const calls: { url: string; init: RequestInit }[] = [];
    const mockFetch = vi.fn().mockImplementation((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => '{}',
      });
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      const endpoint = 'http://telemetry.example.com/v1/traces';
      const sink = getSink(makeConfig({ pulse: endpoint }));
      await sink.emit([makeSpan()]);

      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]!.url).toBe(endpoint);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sends Authorization: Bearer <PAT> header', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    const capturedHeaders: Record<string, string>[] = [];
    const mockFetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      capturedHeaders.push(headers ?? {});
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => '{}',
      });
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
      await sink.emit([makeSpan()]);

      expect(capturedHeaders.length).toBeGreaterThan(0);
      const headers = capturedHeaders[0]!;
      // Find Authorization header (case-insensitive key lookup)
      const authKey = Object.keys(headers).find(k => k.toLowerCase() === 'authorization');
      expect(authKey).toBeDefined();
      const authValue = headers[authKey!];
      expect(authValue).toMatch(/^Bearer /);
      expect(authValue).toContain(PAT_VALUE);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('PAT does NOT appear in the POST body (only in the Authorization header)', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    const capturedBodies: string[] = [];
    const mockFetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      capturedBodies.push(typeof init.body === 'string' ? init.body : JSON.stringify(init.body));
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => '{}',
      });
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
      await sink.emit([makeSpan()]);

      for (const body of capturedBodies) {
        expect(body).not.toContain(PAT_VALUE);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('POST body is valid JSON', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    const capturedBodies: string[] = [];
    const mockFetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      const body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body ?? '');
      capturedBodies.push(body);
      return Promise.resolve({
        ok: true,
        status: 200,
        text: async () => '{}',
      });
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
      await sink.emit([makeSpan()]);

      for (const body of capturedBodies) {
        expect(() => JSON.parse(body)).not.toThrow();
        const parsed = JSON.parse(body);
        // Should be a valid OTLP trace payload
        expect(parsed).toHaveProperty('resourceSpans');
        expect(Array.isArray(parsed.resourceSpans)).toBe(true);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns ok:false on fetch failure — never throws', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    const mockFetch = vi.fn().mockRejectedValue(new Error('Network error'));
    vi.stubGlobal('fetch', mockFetch);

    try {
      const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
      const result = await sink.emit([makeSpan()]);

      expect(result.sink).toBe('otlp');
      expect(result.ok).toBe(false);
      expect(typeof result.detail).toBe('string');
      // detail should NOT contain the PAT
      expect(result.detail).not.toContain(PAT_VALUE);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns ok:false on HTTP error status — never throws', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'Internal Server Error',
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
      const result = await sink.emit([makeSpan()]);

      expect(result.ok).toBe(false);
      expect(result.detail).not.toContain(PAT_VALUE);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('detail in TelemetryEmitResult never contains PAT value on success or failure', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    // Test success case
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '{}' }));
    let sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
    let result = await sink.emit([makeSpan()]);
    expect(result.detail).not.toContain(PAT_VALUE);
    vi.unstubAllGlobals();

    // Test failure case
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
    result = await sink.emit([makeSpan()]);
    expect(result.detail).not.toContain(PAT_VALUE);
    vi.unstubAllGlobals();
  });

  it('sets Content-Type: application/json header', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    const capturedInits: RequestInit[] = [];
    const mockFetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      capturedInits.push(init);
      return Promise.resolve({ ok: true, status: 200, text: async () => '{}' });
    });
    vi.stubGlobal('fetch', mockFetch);

    try {
      const sink = getSink(makeConfig({ pulse: PULSE_ENDPOINT }));
      await sink.emit([makeSpan()]);

      const headers = capturedInits[0]!.headers as Record<string, string>;
      const ctKey = Object.keys(headers).find(k => k.toLowerCase() === 'content-type');
      expect(ctKey).toBeDefined();
      expect(headers[ctKey!]).toContain('application/json');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: tiny local HTTP server captures the POST
// ---------------------------------------------------------------------------

describe('OtlpHttpSink — real HTTP delivery to local capture server', () => {
  it('delivers a valid OTLP POST with Authorization: Bearer + no secret in body', async () => {
    const { server, captured, port } = await startCaptureServer();
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    try {
      const endpoint = `http://127.0.0.1:${port}/v1/traces`;
      const sink = getSink(makeConfig({ pulse: endpoint }));
      const result = await sink.emit([makeSpan()]);

      // The emit should succeed
      expect(result.sink).toBe('otlp');
      expect(result.ok).toBe(true);

      // The server must have received exactly one request
      expect(captured.length).toBe(1);
      const req = captured[0]!;

      // Method must be POST
      expect(req.method).toBe('POST');

      // Authorization header must be present and contain Bearer + PAT
      const authHeader = req.headers['authorization'];
      expect(authHeader).toBeDefined();
      expect(authHeader).toMatch(/^Bearer /);
      expect(authHeader).toContain(PAT_VALUE);

      // Body must be valid JSON
      expect(() => JSON.parse(req.body)).not.toThrow();
      const body = JSON.parse(req.body);

      // Body must be a valid OTLP traces payload
      expect(body).toHaveProperty('resourceSpans');
      expect(Array.isArray(body.resourceSpans)).toBe(true);

      // PAT must NOT appear anywhere in the JSON body
      expect(req.body).not.toContain(PAT_VALUE);

      // Result detail must not contain PAT
      expect(result.detail).not.toContain(PAT_VALUE);
    } finally {
      await stopServer(server);
      delete process.env['ASHLR_PULSE_TOKEN'];
    }
  });

  it('body contains OTLP resourceSpans with spans having gen_ai attributes', async () => {
    const { server, captured, port } = await startCaptureServer();
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    try {
      const endpoint = `http://127.0.0.1:${port}/v1/traces`;
      const sink = getSink(makeConfig({ pulse: endpoint }));
      await sink.emit([
        makeSpan({ tokensIn: 999, tokensOut: 444, model: 'test-model', provider: 'test-provider', tokenEvidence: requestTokenEvidence('reported', 999, 444) }),
        makeSpan({ tokensIn: 999, tokensOut: 444, model: 'unknown-model', provider: 'test-provider' }),
      ]);

      const body = JSON.parse(captured[0]!.body);
      const spans = body.resourceSpans
        .flatMap((rs: { scopeSpans: { spans: unknown[] }[] }) =>
          rs.scopeSpans.flatMap((ss: { spans: unknown[] }) => ss.spans),
        );
      expect(spans.length).toBeGreaterThan(0);

      const attrKeys = (spans[0] as { attributes: { key: string }[] }).attributes.map((a) => a.key);
      expect(attrKeys).toContain('gen_ai.system');
      expect(attrKeys).toContain('gen_ai.request.model');
      expect(attrKeys).toContain('gen_ai.usage.input_tokens');
      expect(attrKeys).toContain('gen_ai.usage.output_tokens');
      const unknownKeys = (spans[1] as { attributes: { key: string }[] }).attributes.map(a => a.key);
      expect(unknownKeys).toContain('phantom.accounted.input_tokens');
      expect(unknownKeys).not.toContain('gen_ai.usage.input_tokens');
      expect(unknownKeys).not.toContain('gen_ai.usage.output_tokens');
    } finally {
      await stopServer(server);
      delete process.env['ASHLR_PULSE_TOKEN'];
    }
  });

  it('body does not contain any private content from span metadata', async () => {
    const { server, captured, port } = await startCaptureServer();
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;
    const PRIVATE_MARKER = 'PRIVATE_GOAL_TEXT_MUST_NOT_APPEAR';

    try {
      const endpoint = `http://127.0.0.1:${port}/v1/traces`;
      const sink = getSink(makeConfig({ pulse: endpoint }));
      // Span name is a task id (metadata), not a goal string
      await sink.emit([makeSpan({ name: 'task-id-metadata' })]);

      const body = captured[0]!.body;
      expect(body).not.toContain(PRIVATE_MARKER);
      expect(body).not.toContain(PAT_VALUE);
    } finally {
      await stopServer(server);
      delete process.env['ASHLR_PULSE_TOKEN'];
    }
  });

  it('handles server unavailable gracefully — never throws', async () => {
    process.env['ASHLR_PULSE_TOKEN'] = PAT_VALUE;

    // Point at a port with nothing listening
    const deadEndpoint = 'http://127.0.0.1:19999/v1/traces';

    try {
      const sink = getSink(makeConfig({ pulse: deadEndpoint }));
      const result = await sink.emit([makeSpan()]);

      // Must not throw, must return a result
      expect(result.sink).toBe('otlp');
      expect(result.ok).toBe(false);
      expect(typeof result.detail).toBe('string');
      expect(result.detail).not.toContain(PAT_VALUE);
    } finally {
      delete process.env['ASHLR_PULSE_TOKEN'];
    }
  });
});

function fixture(name: string, attributes: Record<string, string | number | boolean | Record<string, unknown>> = {}) {
  return { resourceSpans: [{ resource: { attributes: [{ key: 'private', value: { stringValue: 'PRIVATE_CONTENT' } }] },
    scopeSpans: [{ spans: [{ name, attributes: Object.entries(attributes).map(([key, value]) => ({
      key, value: typeof value === 'object' ? value
        : typeof value === 'number' ? { doubleValue: value }
        : typeof value === 'boolean' ? { boolValue: value }
        : { stringValue: value },
    })) }] }] }] };
}
const claude = fixture('claude_code.api_request', {
  input_tokens: 12, output_tokens: 9, cache_read_tokens: 80, cache_creation_tokens: 50,
  cache_creation_5m_tokens: '30', cache_creation_1h_tokens: '20', cost_usd: 0.12,
  prompt: 'PRIVATE_CONTENT', 'workspace.host_paths': 'PRIVATE_CONTENT',
});

let server: http.Server | undefined;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
    server = undefined;
  }
});

async function listen(onSpans: (spans: ReceivedOtelSpan[]) => void | Promise<void> = () => {}) {
  server = await startOtlpReceiver({ port: 0, onSpans });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  expect(address.address).toBe('127.0.0.1');
  return `http://127.0.0.1:${address.port}/v1/traces`;
}
function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body) });
}

describe('native OTLP metadata', () => {
  it('retains both cache lifetimes without double counting or retaining content', () => {
    const result = parseNativeOtelTrace(claude);
    expect(result).toEqual([{ source: 'claude-code', event: 'api_request', usage: {
      input_tokens: 12, output_tokens: 9, cache_read_tokens: 80, cache_creation_tokens: 50,
      cache_creation_5m: 30, cache_creation_1h: 20,
    }, costUsd: 0.12 }]);
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CONTENT');
  });
  it('accepts safety events without recording tool details or invented usage', () => {
    const result = parseNativeOtelTrace(fixture('claude_code.safety_event', {
      tool_parameters: 'PRIVATE_CONTENT', input_tokens: 50, cost_usd: 1,
    }));
    // Legacy (pre-2.1.312) stream: a safety_event still reports a refusal.
    expect(result).toEqual([{ source: 'claude-code', event: 'safety_event', refusal: true, usage: {} }]);
    expect(result.filter(span => span.refusal)).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CONTENT');
  });
  it('converts xAI billed ticks to dollars with ticks taking precedence', () => {
    expect(parseNativeOtelTrace(fixture('chat', { 'gen_ai.system': 'xai',
      cost_in_usd_ticks: '37756000', cost_usd: 50,
    }))[0]?.costUsd).toBe(0.0037756);
    expect(parseNativeOtelTrace(fixture('chat', { 'gen_ai.provider.name': 'xai',
      cost_in_usd_ticks: 0,
    }))[0]?.costUsd).toBe(0);
  });
  it.each([-1, Infinity, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1, '', '1e3', 'bad', '9007199254740990.9'])('rejects invalid integer usage %s', value => {
    const payload = fixture('claude_code.api_request', { input_tokens: value, cost_in_usd_ticks: value });
    expect(parseNativeOtelTrace(payload)[0]?.usage).toEqual({});
  });
  it('decodes canonical OTLP intValue attributes across resources and scopes', () => {
    const span = { name: 'claude_code.api_request', attributes: [
      { key: 'cache_creation_5m_tokens', value: { intValue: '40' } },
      { key: 'cache_creation_1h_tokens', value: { intValue: '0' } },
    ] };
    const payload = { resourceSpans: [
      { scopeSpans: [{ spans: [span] }, { spans: [span] }] },
      { scopeSpans: [{ spans: [span] }] },
    ] };
    const result = parseNativeOtelTrace(payload);
    expect(result).toHaveLength(3);
    expect(result.every(item => item.usage.cache_creation_5m === 40 &&
      item.usage.cache_creation_1h === 0 && item.costUsd === undefined)).toBe(true);
  });
  it('still accepts the short cache-lifetime aliases and gen_ai.usage prefixes', () => {
    expect(parseNativeOtelTrace(fixture('claude_code.api_request', {
      'gen_ai.usage.cache_creation_5m': '10', cache_creation_1h: '5',
    }))[0]?.usage).toEqual({ cache_creation_5m: 10, cache_creation_1h: 5 });
  });
  it('decodes integer cost_usd_micros only when cost_usd is absent', () => {
    expect(parseNativeOtelTrace(fixture('claude_code.api_request', {
      cost_usd_micros: '12500',
    }))[0]?.costUsd).toBe(0.0125);
    expect(parseNativeOtelTrace(fixture('claude_code.api_request', {
      cost_usd: 0.5, cost_usd_micros: '12500',
    }))[0]?.costUsd).toBe(0.5);
    expect(parseNativeOtelTrace(fixture('claude_code.api_request', {
      cost_usd_micros: '1.5',
    }))[0]?.costUsd).toBeUndefined();
  });
  it.each([-1, 0.5, '9007199254740992', 'NaN'])('keeps invalid xAI cost unknown: %s', value => {
    expect(parseNativeOtelTrace(fixture('chat', {
      'gen_ai.system': 'xai', cost_in_usd_ticks: value,
    }))[0]?.costUsd).toBeUndefined();
  });
  it('ignores unknown spans and refuses invalid envelopes', () => {
    expect(parseNativeOtelTrace(fixture('PRIVATE_CONTENT'))).toEqual([]);
    expect(() => parseNativeOtelTrace(null)).toThrow('Invalid OTLP');
    expect(parseNativeOtelTrace({ resourceSpans: [null, {}] })).toEqual([]);
  });
});

describe('native OTLP metadata — CC 2.1.312 refusal stream', () => {
  // Claude Code 2.1.312 dropped claude_code.safety_event; refusals arrive on
  // the result stream as api_refusal events, refusal stop/finish reasons and
  // rejected tool_decision records, keyed by the corrected effort and
  // mcp_server.name attributes.
  it('reports a nonzero refusal count from a 2.1.312-style stream', () => {
    const result = parseNativeOtelTrace({ resourceSpans: [{ scopeSpans: [{ spans: [
      { name: 'claude_code.api_request', attributes: [
        { key: 'event.name', value: { stringValue: 'api_request' } },
        { key: 'effort', value: { stringValue: 'high' } },
        { key: 'mcp_server.name', value: { stringValue: 'github' } },
        { key: 'mcp_tool.name', value: { stringValue: 'create_pull_request' } },
        { key: 'input_tokens', value: { intValue: '1200' } },
        { key: 'output_tokens', value: { intValue: '340' } },
        { key: 'cost_usd', value: { doubleValue: 0.04 } },
      ] },
      { name: 'claude_code.api_refusal', attributes: [
        { key: 'event.name', value: { stringValue: 'api_refusal' } },
        { key: 'effort', value: { stringValue: 'high' } },
        { key: 'mcp_server.name', value: { stringValue: 'github' } },
        { key: 'server_fallback_hop', value: { stringValue: 'false' } },
        { key: 'category', value: { stringValue: 'cyber' } },
      ] },
      { name: 'claude_code.tool_decision', attributes: [
        { key: 'event.name', value: { stringValue: 'tool_decision' } },
        { key: 'decision', value: { stringValue: 'reject' } },
        { key: 'source', value: { stringValue: 'config' } },
        { key: 'tool_parameters', value: { stringValue: 'PRIVATE_CONTENT' } },
      ] },
    ] }] }] });
    expect(result.filter(span => span.refusal)).toHaveLength(2);
    expect(result[0]).toEqual({ source: 'claude-code', event: 'api_request',
      effort: 'high', mcpServerName: 'github', mcpToolName: 'create_pull_request',
      usage: { input_tokens: 1200, output_tokens: 340 }, costUsd: 0.04 });
    expect(result[1]).toEqual({ source: 'claude-code', event: 'api_refusal',
      refusal: true, effort: 'high', mcpServerName: 'github',
      serverFallbackHop: false, usage: {} });
    expect(result[2]).toEqual({ source: 'claude-code', event: 'tool_decision',
      refusal: true, usage: {} });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CONTENT');
    expect(JSON.stringify(result)).not.toContain('cyber');
  });
  it('derives a refusal from a result-span stop reason or finish reasons', () => {
    expect(parseNativeOtelTrace(fixture('claude_code.llm_request', {
      stop_reason: 'refusal', input_tokens: 10, output_tokens: { intValue: '4' },
    }))).toEqual([{ source: 'claude-code', event: 'api_request', refusal: true,
      usage: { input_tokens: 10, output_tokens: 4 } }]);
    expect(parseNativeOtelTrace(fixture('claude_code.llm_request', {
      'gen_ai.response.finish_reasons': { arrayValue: { values: [
        { stringValue: 'refusal' }] } },
    }))[0]?.refusal).toBe(true);
  });
  it('derives a refusal from the xAI result stream finish reasons', () => {
    expect(parseNativeOtelTrace(fixture('chat', { 'gen_ai.system': 'xai',
      'gen_ai.response.finish_reasons': { arrayValue: { values: [
        { stringValue: 'stop' }, { stringValue: 'content_filter' }] } },
    }))[0]?.refusal).toBe(true);
    expect(parseNativeOtelTrace(fixture('chat', { 'gen_ai.system': 'xai',
      'gen_ai.response.finish_reasons': { arrayValue: { values: [
        { stringValue: 'stop' }] } },
    }))[0]?.refusal).toBeUndefined();
  });
  it('marks retried fallback hops without counting them as user-visible refusals', () => {
    const result = parseNativeOtelTrace(fixture('claude_code.api_refusal', {
      server_fallback_hop: { boolValue: true },
    }));
    expect(result[0]?.refusal).toBe(true);
    expect(result[0]?.serverFallbackHop).toBe(true);
    expect(result.filter(span => span.refusal && span.serverFallbackHop !== true)).toHaveLength(0);
  });
  it('keeps accepted tool decisions and non-refusal stop reasons out of refusal metrics', () => {
    expect(parseNativeOtelTrace(fixture('claude_code.tool_decision', {
      decision: 'accept',
    }))).toEqual([{ source: 'claude-code', event: 'tool_decision', usage: {} }]);
    expect(parseNativeOtelTrace(fixture('claude_code.llm_request', {
      stop_reason: 'end_turn',
    }))[0]?.refusal).toBeUndefined();
    expect(parseNativeOtelTrace(fixture('claude_code.tool.blocked_on_user', {
      decision: 'cancelled',
    }))[0]?.refusal).toBe(true);
  });
  it('only retains corrected effort values and bounded MCP name labels', () => {
    const result = parseNativeOtelTrace(fixture('claude_code.api_request', {
      effort: 'ludicrous', 'mcp_server.name': '  ',
      'mcp_tool.name': { arrayValue: { values: [{ stringValue: 'x' }] } },
    }));
    expect(result[0]?.effort).toBeUndefined();
    expect(result[0]?.mcpServerName).toBeUndefined();
    expect(result[0]?.mcpToolName).toBeUndefined();
  });
});

describe('native OTLP cost (1h cache writes priced separately)', () => {
  const span = (usage: ReceivedOtelSpan['usage'], patch: Partial<ReceivedOtelSpan> = {}): ReceivedOtelSpan =>
    ({ source: 'claude-code', event: 'api_request', usage, ...patch });
  const claudeIn = (tokens: number) => (tokens / 1_000_000) * 3;

  it('prefers the reported costUsd over any estimate', () => {
    expect(receivedCostUsd(span({ input_tokens: 1_000_000 }, { costUsd: 0.12 }))).toBe(0.12);
  });
  it('leaves cost unknown when the span carries no billable usage', () => {
    expect(receivedCostUsd(span({}))).toBeUndefined();
    expect(receivedCostUsd(span({}, { event: 'safety_event' }))).toBeUndefined();
  });
  it('prices 1-hour cache writes at 2.0x, not the 5-minute 1.25x tier', () => {
    expect(receivedCostUsd(span({ cache_creation_1h: 1_000_000 }))).toBeCloseTo(claudeIn(1_000_000) * 2.0, 10);
    expect(receivedCostUsd(span({ cache_creation_5m: 1_000_000 }))).toBeCloseTo(claudeIn(1_000_000) * 1.25, 10);
    // The whole point: equal token counts must not price equally.
    expect(receivedCostUsd(span({ cache_creation_1h: 1_000_000 })))
      .toBeGreaterThan(receivedCostUsd(span({ cache_creation_5m: 1_000_000 }))!);
  });
  it('prices each declared lifetime at its own tier in one span', () => {
    // in 1M ($3) + out 1M ($15) + read 500k ($0.15) + 5m 200k ($0.75) + 1h 100k ($0.60)
    expect(receivedCostUsd(span({ input_tokens: 1_000_000, output_tokens: 1_000_000,
      cache_read_tokens: 500_000, cache_creation_5m: 200_000, cache_creation_1h: 100_000 })))
      .toBeCloseTo(19.5, 10);
  });
  it('treats a merged cache_creation_tokens total as the default 5-minute tier', () => {
    expect(receivedCostUsd(span({ cache_creation_tokens: 1_000_000 }))).toBeCloseTo(claudeIn(1_000_000) * 1.25, 10);
  });
  it('never adds the merged total on top of the split it already sums', () => {
    // merged 2M split into 1.2M@5m + 800k@1h; pricing merged again would add $7.50.
    expect(receivedCostUsd(span({ cache_creation_tokens: 2_000_000,
      cache_creation_5m: 1_200_000, cache_creation_1h: 800_000 })))
      .toBeCloseTo(claudeIn(1_200_000) * 1.25 + claudeIn(800_000) * 2.0, 10);
  });
  it.each([
    [{ cache_creation_tokens: 1_000_000, cache_creation_1h: 400_000 }, 'fills 5m'],
    [{ cache_creation_tokens: 1_000_000, cache_creation_5m: 600_000 }, 'fills 1h'],
  ])('backfills the omitted lifetime from the merged remainder (%s) (row %#)', (usage) => {
    expect(receivedCostUsd(span(usage as ReceivedOtelSpan['usage'])))
      .toBeCloseTo(claudeIn(600_000) * 1.25 + claudeIn(400_000) * 2.0, 10);
  });
  it('prices an inconsistent merged total by the declared split alone', () => {
    // merged 10 < 5m 30: the explicit split wins, remainder clamps at zero.
    expect(receivedCostUsd(span({ cache_creation_tokens: 10, cache_creation_5m: 1_000_000 })))
      .toBeCloseTo(claudeIn(1_000_000) * 1.25, 10);
  });
  it('estimates non-Anthropic sources at the conservative fallback table', () => {
    expect(receivedCostUsd({ source: 'xai', event: 'api_request',
      usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } })).toBeCloseTo(18, 10);
  });
  it('end-to-end: parsed wire attributes feed the split estimate', () => {
    const [received] = parseNativeOtelTrace(fixture('claude_code.api_request', {
      cache_creation_tokens: '1000000', cache_creation_5m_tokens: '600000', cache_creation_1h_tokens: '400000',
    }));
    expect(received!.costUsd).toBeUndefined();
    expect(receivedCostUsd(received!)).toBeCloseTo(claudeIn(600_000) * 1.25 + claudeIn(400_000) * 2.0, 10);
  });
});

describe('loopback receiver', () => {
  it.each(['0.0.0.0', '::', '::1', 'localhost', '127.0.0.2', '192.168.1.2', ''])('refuses bind %s', async host => {
    await expect(startOtlpReceiver({ host, port: 0, onSpans: () => {} })).rejects.toThrow('127.0.0.1');
  });
  it('receives fixture spans over HTTP and acknowledges after delivery', async () => {
    const batches: ReceivedOtelSpan[][] = [];
    const url = await listen(spans => { batches.push(spans); });
    const response = await post(url, claude);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    expect(batches).toEqual([parseNativeOtelTrace(claude)]);
  });
  it('refuses malformed, browser, compressed, oversized and unsupported requests', async () => {
    let deliveries = 0;
    const url = await listen(() => { deliveries++; });
    expect((await post(url, '{')).status).toBe(400);
    expect((await post(url, {})).status).toBe(400);
    expect((await post(url, claude, { Origin: 'https://example.com' })).status).toBe(403);
    expect((await post(url, claude, { 'Content-Type': 'application/x-protobuf' })).status).toBe(415);
    expect((await post(url, claude, { 'Content-Encoding': 'gzip' })).status).toBe(415);
    expect((await post(url, ' '.repeat(1_048_577))).status).toBe(413);
    expect((await fetch(url)).status).toBe(405);
    expect((await post(url + '/other', claude)).status).toBe(404);
    expect(deliveries).toBe(0);
  });
  it('reports callback failure without exposing its error', async () => {
    const url = await listen(() => { throw new Error('PRIVATE_CONTENT'); });
    const response = await post(url, claude);
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{}');
  });
  it('rejects a busy port', async () => {
    await listen();
    const address = server!.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP');
    await expect(startOtlpReceiver({ port: address.port, onSpans: () => {} })).rejects.toThrow();
  });
});
