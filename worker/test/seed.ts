import { sha256Hex } from '../src/crypto';
import type { Env } from '../src/env';

let counter = 0;

export async function seedDevice(
  env: Env,
  email = `user${counter}@example.com`,
  label = 'test-device',
): Promise<{ token: string; userId: string; deviceId: string }> {
  counter += 1;
  const token = `cccloud_test_${counter}`;
  const tokenHash = await sha256Hex(token);
  const userId = `usr_${counter}`;
  const deviceId = `dev_${counter}`;
  const now = Date.now();
  await env.DB.batch([
    env.DB
      .prepare('INSERT INTO users (id, email, public_to_group, created_at) VALUES (?, ?, 0, ?)')
      .bind(userId, email, now),
    env.DB
      .prepare(
        'INSERT INTO devices (id, user_id, token_sha256, label, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(deviceId, userId, tokenHash, label, now),
  ]);
  return { token, userId, deviceId };
}

export async function seedUser(
  env: Env,
  email = `viewer${counter}@example.com`,
): Promise<{ userId: string; email: string }> {
  counter += 1;
  const userId = `usr_v${counter}`;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, email, public_to_group, created_at) VALUES (?, ?, 0, ?)').bind(userId, email, now),
  ]);
  return { userId, email };
}

export interface SeedSessionOpts {
  userId: string;
  deviceId: string;
  source?: string;
  sessionId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
  totalCost?: number;
  firstActivity?: string;
  lastActivity?: string | null;
  modelsUsed?: string[];
  modelBreakdowns?: unknown;
  projectPath?: string | null;
}

export async function seedSession(
  env: Env,
  opts: SeedSessionOpts,
): Promise<{ userId: string; deviceId: string; source: string; sessionId: string }> {
  counter += 1;
  const source = opts.source ?? 'claude';
  const sessionId = opts.sessionId ?? `sess_${counter}`;
  const input = opts.inputTokens ?? 100;
  const output = opts.outputTokens ?? 50;
  const cacheCreation = opts.cacheCreationTokens ?? 0;
  const cacheRead = opts.cacheReadTokens ?? 0;
  const totalTokens = opts.totalTokens ?? input + output + cacheCreation + cacheRead;
  const totalCost = opts.totalCost ?? 0.01;
  const lastActivity = opts.lastActivity === undefined ? '2026-06-20T00:00:00.000Z' : opts.lastActivity;
  const firstActivity = opts.firstActivity ?? lastActivity;
  const modelsUsed = opts.modelsUsed ?? ['claude-opus-4'];
  const modelBreakdowns =
    opts.modelBreakdowns ??
    modelsUsed.map((m) => ({
      modelName: m,
      inputTokens: input,
      outputTokens: output,
      cacheCreationTokens: cacheCreation,
      cacheReadTokens: cacheRead,
      cost: totalCost,
    }));
  const projectPath = opts.projectPath === undefined ? '/work/app' : (opts.projectPath ?? '');
  await env.DB.prepare(
    `INSERT INTO sessions (
      user_id, device_id, source, session_id,
      input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
      total_tokens, total_cost, credits, first_activity, last_activity,
      models_used, model_breakdowns, project_path, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      opts.userId,
      opts.deviceId,
      source,
      sessionId,
      input,
      output,
      cacheCreation,
      cacheRead,
      totalTokens,
      totalCost,
      null,
      firstActivity,
      lastActivity,
      JSON.stringify(modelsUsed),
      JSON.stringify(modelBreakdowns),
      projectPath,
      Date.now(),
    )
    .run();
  return { userId: opts.userId, deviceId: opts.deviceId, source, sessionId };
}

export interface Bucket {
  fileKey?: string;
  rev?: number;
  source?: string;
  hour?: string;
  sessionId?: string;
  model?: string;
  speed?: string;
  projectPath?: string;
  input?: number;
  cacheRead?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  output?: number;
  requests?: number;
}

/** Inserts one `usage_hourly` row; `fileRev` (default: the row's rev) is the file's current rev. */
export async function seedBucket(env: Env, userId: string, deviceId: string, b: Bucket, fileRev?: number) {
  const fileKey = b.fileKey ?? 'f000000000000001';
  const rev = b.rev ?? 1;
  const source = b.source ?? 'claude';
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO usage_files (user_id, device_id, file_key, source, rev, hash, segs, updated_at)
       VALUES (?, ?, ?, ?, ?, 'h', 1, 0)
       ON CONFLICT (user_id, device_id, file_key) DO UPDATE SET rev = excluded.rev`,
    ).bind(userId, deviceId, fileKey, source, fileRev ?? rev),
    env.DB.prepare(
      `INSERT INTO usage_hourly (user_id, device_id, file_key, source, hour, session_id, model, speed, project_path,
         input, cache_read, cache_write_5m, cache_write_1h, output, reasoning, requests, rev, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0)`,
    ).bind(
      userId,
      deviceId,
      fileKey,
      source,
      b.hour ?? '2026-09-10T12',
      b.sessionId ?? 'S1',
      b.model ?? 'claude-opus-4-8',
      b.speed ?? 'standard',
      b.projectPath ?? '/w/app',
      b.input ?? 0,
      b.cacheRead ?? 0,
      b.cacheWrite5m ?? 0,
      b.cacheWrite1h ?? 0,
      b.output ?? 0,
      b.requests ?? 1,
      rev,
    ),
  ]);
}
