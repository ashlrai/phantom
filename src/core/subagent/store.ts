import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { routeIdSchema, routeTierSchema } from '../routing/decision-schema.js';

export const tools = ['read', 'search', 'edit', 'test', 'shell', 'web'] as const;
export const costSchema = z.enum(['local', 'included', 'metered']);
export const idSchema = z.string().regex(/^sa-[a-f0-9]{16}$/);
export const parentSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const subagentRecordSchema = z.object({
  schema: z.literal('subagent.v1'), id: idSchema, parent_id: parentSchema,
  depth: z.number().int().positive(), tier: routeTierSchema,
  lane: routeIdSchema.nullable(), model: z.string().nullable(),
  tools_allowed: z.array(z.enum(tools)), write_scope: z.array(z.string()),
  max_tokens: z.number().int().positive(), max_cost_class: costSchema,
  state: z.enum(['planned', 'held', 'refused', 'running', 'completed', 'failed']),
  result_ref: z.string().nullable(), created_at: z.string().datetime(),
  reason_codes: z.array(z.string()), task_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type SubagentRecord = z.infer<typeof subagentRecordSchema>;
export interface SubagentOptions {
  home?: string; runsRoot?: string; nowMs?: number;
  kill?: () => 'active' | 'inactive' | 'unknown'; paused?: () => boolean;
}
export const store = (options: SubagentOptions) => join(options.home ?? homedir(), '.ashlr/subagents');

export async function readBounded(path: string): Promise<unknown> {
  try {
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) return null;
      const buffer = Buffer.alloc(1024 * 1024 + 1);
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
      return bytesRead > 1024 * 1024 ? null : JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally { await fd.close(); }
  } catch { return null; }
}

export async function readSubagentRecord(id: string, options: SubagentOptions = {}): Promise<SubagentRecord | null> {
  if (!idSchema.safeParse(id).success) return null;
  const parsed = subagentRecordSchema.safeParse(await readBounded(join(store(options), `${id}.json`)));
  return parsed.success && parsed.data.id === id ? parsed.data : null;
}

export async function writeSubagentRecord(record: SubagentRecord, options: SubagentOptions = {}): Promise<void> {
  const valid = subagentRecordSchema.parse(record);
  const dir = store(options);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${valid.id}-${randomBytes(8).toString('hex')}.tmp`);
  try {
    const fd = await open(tmp, 'wx', 0o600);
    try { await fd.writeFile(JSON.stringify(valid) + '\n'); } finally { await fd.close(); }
    await rename(tmp, join(dir, `${valid.id}.json`));
  } finally { await unlink(tmp).catch(() => {}); }
}

/** Every valid subagent record, oldest first, at most `limit`. A missing store is an empty list. */
export async function readSubagentRecords(options: SubagentOptions = {}, limit = 500): Promise<SubagentRecord[]> {
  const names = await readdir(store(options)).catch(() => [] as string[]);
  const records = await Promise.all(names.filter(n => n.endsWith('.json')).slice(0, limit).map(n => readSubagentRecord(n.slice(0, -5), options)));
  return records.filter((r): r is SubagentRecord => r !== null).sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function listSubagents(parentId: string, options: SubagentOptions = {}) {
  const subagents = (await readSubagentRecords(options, Infinity)).filter(r => r.parent_id === parentId);
  return { schema: 'subagent.list.v1' as const, parent_id: parentId, count: subagents.length, subagents };
}
