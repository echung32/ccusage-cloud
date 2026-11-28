import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { installJwks, mintToken } from './auth-fixture';
import { seedDevice, seedSession } from './seed';
import { usageQuery } from '../src/usage_query';
import type { UsageQuery, UsageResponse } from '../src/usage_types';
import { parseRateTable, serializeRateTable } from '../src/pricing';
import { loadRateTable } from '../src/prices';
import { READ_RATE_LIMIT, READ_RATE_WINDOW } from '../src/viewer_ratelimit';
import sample from './fixtures/litellm-sample.json';

beforeAll(() => installJwks());

const M = 1_000_000;
const rates = parseRateTable(sample);

let counter = 0;
const next = () => (counter += 1);

/** A user with one device. */
async function owner(label = 'laptop') {
  const { userId, deviceId } = await seedDevice(env, `uq${next()}@example.com`, label);
  return { userId, deviceId };
}

async function addDevice(userId: string, label: string): Promise<string> {
  const deviceId = `dev_uq${next()}`;
  await env.DB.prepare('INSERT INTO devices (id, user_id, token_sha256, label, created_at) VALUES (?, ?, ?, ?, 0)')
    .bind(deviceId, userId, `hash_${deviceId}`, label)
    .run();
  return deviceId;
}

interface Bucket {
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
async function seedBucket(userId: string, deviceId: string, b: Bucket, fileRev?: number) {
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

async function seedDaily(userId: string, deviceId: string, day: string, tokens: number, cost: number, source = 'claude') {
  await env.DB.prepare(
    `INSERT INTO usage_daily (user_id, device_id, source, day, total_tokens, total_cost, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0)`,
  )
    .bind(userId, deviceId, source, day, tokens, cost)
    .run();
}

async function supersede(userId: string, sessionId: string) {
  await env.DB.prepare('UPDATE sessions SET superseded_at = 1 WHERE user_id = ? AND session_id = ?').bind(userId, sessionId).run();
}

function q(over: Partial<UsageQuery> = {}): UsageQuery {
  return { resolution: 'day', tzOffset: 0, devices: [], sources: [], ...over };
}

/** Stores the price-table row; give each test its own `fetchedAt`, the loader's cache key. */
async function storeTable(json: string, fetchedAt: number) {
  await env.DB.prepare(
    `INSERT INTO price_table (id, json, fetched_at, attempted_at) VALUES (1, ?1, ?2, ?2)
     ON CONFLICT (id) DO UPDATE SET json = ?1, fetched_at = ?2`,
  )
    .bind(json, fetchedAt)
    .run();
}

function seriesCost(r: UsageResponse, period: string): number {
  return r.series.filter((s) => s.period === period).reduce((a, s) => a + s.costUsd, 0);
}

describe('usageQuery: new data', () => {
  it('prices new data', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { output: M });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.resolution).toBe('day');
    expect(r.totals.costUsd).toBeCloseTo(25, 9);
    expect(r.totals.costByType.output).toBeCloseTo(25, 9);
    expect(r.totals.costBySpeed.standard).toBeCloseTo(25, 9);
    expect(r.totals.premiumUsd).toBe(0);
    expect(r.totals.output).toBe(M);
    expect(r.totals.processed).toBe(M);
    expect(r.totals.sessions).toBe(1);
    expect(r.totals.unpricedTokenShare).toBe(0);
    expect(r.providers).toEqual([{ source: 'claude', sessions: 1, tokens: M, costUsd: 25 }]);
    expect(r.models).toEqual([{ model: 'claude-opus-4-8', source: 'claude', tokens: M, costUsd: 25 }]);
    expect(r.projects).toEqual([{ projectPath: '/w/app', sessions: 1, tokens: M, costUsd: 25 }]);
    expect(r.devices).toEqual([{ deviceId, label: 'laptop', sessions: 1, tokens: M, costUsd: 25 }]);
    expect(r.series).toEqual([{ period: '2026-09-10', source: 'claude', tokens: M, costUsd: 25 }]);
  });

  it('fast and premium', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { output: M, speed: 'fast' });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.costBySpeed.fast).toBeCloseTo(50, 9);
    expect(r.totals.costBySpeed.standard).toBe(0);
    expect(r.totals.premiumUsd).toBeCloseTo(25, 9);
    expect(r.totals.costUsd).toBeCloseTo(50, 9);
  });

  it('sums cache types and savings', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { input: M, cacheRead: M, cacheWrite5m: M, cacheWrite1h: M });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.input).toBe(M);
    expect(r.totals.cacheRead).toBe(M);
    expect(r.totals.cacheWrite).toBe(2 * M);
    expect(r.totals.processed).toBe(4 * M);
    expect(r.totals.costByType.cacheWrite).toBeCloseTo(16.25, 9);
    expect(r.totals.cacheSavingsUsd).toBeCloseTo(4.5, 9);
  });

  it('unpriced (Review Focus 4)', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { model: 'brand-new-model', output: M });
    await seedBucket(userId, deviceId, { fileKey: 'f000000000000002', output: M });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.models.find((m) => m.model === 'brand-new-model')).toEqual({
      model: 'brand-new-model',
      source: 'claude',
      tokens: M,
      costUsd: null,
    });
    expect(r.totals.unpricedTokenShare).toBeCloseTo(0.5, 9);
    expect(r.totals.costUsd).toBeCloseTo(25, 9);

    const withRate = parseRateTable({
      ...sample,
      'brand-new-model': { mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
    });
    const priced = await usageQuery(env.DB, withRate, userId, q());
    expect(priced.models.find((m) => m.model === 'brand-new-model')?.costUsd).toBeCloseTo(2, 9);
    expect(priced.totals.unpricedTokenShare).toBe(0);
  });

  it('prices each bucket at its own context tier', async () => {
    // One 300k-prompt request (above gpt-5.5's 272k tier: $3) and one 100k-prompt request (base:
    // $0.50). Pricing the pair as one group would average 200k per request and bill $2.
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { source: 'codex', model: 'gpt-5.5', hour: '2026-09-10T01', input: 300_000 });
    await seedBucket(userId, deviceId, { source: 'codex', model: 'gpt-5.5', hour: '2026-09-10T02', input: 100_000 });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.costUsd).toBeCloseTo(3.5, 9);
    expect(seriesCost(r, '2026-09-10')).toBeCloseTo(3.5, 9);
    expect(r.projects[0]!.costUsd).toBeCloseTo(3.5, 9);
  });

  it('prices zero-request buckets at the tier their own class gives', async () => {
    // Two 150k-prompt buckets recording 0 and 1 requests: each is below gpt-5.5's 272k tier
    // ($0.75 each). Summing raw requests would give the group 300k over one request: the tier.
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { source: 'codex', model: 'gpt-5.5', hour: '2026-09-10T01', input: 150_000, requests: 0 });
    await seedBucket(userId, deviceId, { source: 'codex', model: 'gpt-5.5', hour: '2026-09-10T02', input: 150_000, requests: 1 });
    const r = await usageQuery(env.DB, rates, userId, q({ resolution: 'hour' }));
    const series = r.series.reduce((a, s) => a + s.costUsd, 0);
    expect(r.series).toHaveLength(2);
    expect(series).toBeCloseTo(1.5, 9);
    expect(r.totals.costUsd).toBeCloseTo(series, 9);
  });

  it('excludes a stale older-rev row of a file', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { rev: 1, hour: '2026-09-10T01', output: 7 * M }, 2);
    await seedBucket(userId, deviceId, { rev: 2, hour: '2026-09-10T02', output: M }, 2);
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.output).toBe(M);
    expect(r.totals.costUsd).toBeCloseTo(25, 9);
    expect(r.series).toHaveLength(1);
  });

  it('two files sharing a bucket key both count', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { fileKey: 'f00000000000000a', output: M });
    await seedBucket(userId, deviceId, { fileKey: 'f00000000000000b', output: M });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.output).toBe(2 * M);
    expect(r.totals.costUsd).toBeCloseTo(50, 9);
    expect(r.totals.sessions).toBe(1);
  });

  it('counts sessions as distinct (device, source, session)', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { hour: '2026-09-10T01', output: 1, projectPath: '/a' });
    await seedBucket(userId, deviceId, { hour: '2026-09-10T02', output: 1, projectPath: '/b', model: 'claude-sonnet-4-6' });
    await seedBucket(userId, deviceId, { hour: '2026-09-10T02', output: 1, sessionId: 'S2', projectPath: '/a' });
    await seedBucket(userId, deviceId, { hour: '2026-09-10T02', output: 1, sessionId: 'S1', source: 'codex', fileKey: 'f0000000000000c0', projectPath: '/a' });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.sessions).toBe(3);
    expect(r.providers.find((p) => p.source === 'claude')!.sessions).toBe(2);
    expect(r.projects.find((p) => p.projectPath === '/a')!.sessions).toBe(3);
    expect(r.projects.find((p) => p.projectPath === '/b')!.sessions).toBe(1);
    expect(r.devices[0]!.sessions).toBe(3);
  });

  it('local days (Review Focus 5)', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { hour: '2026-11-28T05', output: M });
    const west = await usageQuery(env.DB, rates, userId, q({ tzOffset: -600 }));
    expect(west.series.map((s) => s.period)).toEqual(['2026-11-27']);
    const utc = await usageQuery(env.DB, rates, userId, q({ tzOffset: 0 }));
    expect(utc.series.map((s) => s.period)).toEqual(['2026-11-28']);
  });

  it('filters by hour range', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { hour: '2026-09-10T04', output: 1 });
    await seedBucket(userId, deviceId, { hour: '2026-09-10T05', output: 10 });
    await seedBucket(userId, deviceId, { hour: '2026-09-10T07', output: 100 });
    const r = await usageQuery(env.DB, rates, userId, q({ from: '2026-09-10T05:30:00.000Z', to: '2026-09-10T06:59:59.999Z' }));
    expect(r.totals.output).toBe(10);
  });
});

describe('usageQuery: legacy', () => {
  it('legacy merge, no double count', async () => {
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, sessionId: 'S1', totalCost: 3, modelsUsed: ['claude-opus-4-8'] });
    await seedSession(env, { userId, deviceId, sessionId: 'S2', totalCost: 2, modelsUsed: ['claude-opus-4-8'] });
    await supersede(userId, 'S1');
    // 124k output on opus = $3.10.
    await seedBucket(userId, deviceId, { sessionId: 'S1', hour: '2026-06-20T00', output: 124_000 });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.costUsd).toBeCloseTo(5.1, 9);
    expect(r.totals.sessions).toBe(2);
    expect(r.providers).toEqual([{ source: 'claude', sessions: 2, tokens: 124_000 + 150, costUsd: expect.closeTo(5.1, 9) }]);
  });

  it('adds an unsuperseded legacy session to the new one, as its tokens and cost are', async () => {
    // Not superseded, so both inputs count in full: two sessions, beside both inputs' cost.
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, sessionId: 'S1', totalCost: 3, projectPath: '/w/app' });
    await seedBucket(userId, deviceId, { sessionId: 'S1', hour: '2026-06-20T00', output: 40_000, projectPath: '/w/app' });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.costUsd).toBeCloseTo(4, 9);
    expect(r.totals.sessions).toBe(2);
    expect(r.providers[0]!.sessions).toBe(2);
    expect(r.projects).toEqual([{ projectPath: '/w/app', sessions: 2, tokens: 40_150, costUsd: expect.closeTo(4, 9) }]);
    expect(r.devices[0]!.sessions).toBe(2);
  });

  it('counts a legacy session once across its project rows', async () => {
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, sessionId: 'W', projectPath: '/work/main' });
    await seedSession(env, { userId, deviceId, sessionId: 'W', projectPath: '/work/feat' });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.sessions).toBe(1);
    expect(r.providers[0]!.sessions).toBe(1);
    expect(r.projects.map((p) => p.sessions)).toEqual([1, 1]);
  });

  it('uses a breakdown only through its usable entries, else the session columns', async () => {
    const { userId, deviceId } = await owner();
    /** A legacy session of 1 token and $1 whose stored model_breakdowns is `raw`. */
    async function legacy(sessionId: string, raw: string, opts: { inputTokens?: number; totalCost?: number } = {}) {
      await seedSession(env, { userId, deviceId, sessionId, inputTokens: 1, outputTokens: 0, totalCost: 1, ...opts });
      await env.DB.prepare('UPDATE sessions SET model_breakdowns = ? WHERE user_id = ? AND session_id = ?')
        .bind(raw, userId, sessionId)
        .run();
    }
    // No usable entry: each falls back to its session columns as '(unknown)'.
    await legacy('string-entry', '["unknown"]');
    await legacy('numeric-name', '[{"modelName":7,"inputTokens":99,"cost":9}]');
    await legacy('empty-object', '[{}]');
    await legacy('empty-name', '[{"modelName":"","inputTokens":99,"cost":9}]');
    await legacy('invalid-json', '{not json');
    await legacy('not-an-array', '{"modelName":"claude-opus-4-8"}');
    // Mixed: only the usable entry counts, and the session columns are not used.
    await legacy(
      'mixed',
      '[7,{"modelName":7,"inputTokens":99,"cost":9},{},{"modelName":"claude-opus-4-8","inputTokens":100,"outputTokens":50,"cost":3}]',
      { inputTokens: 5000, totalCost: 50 },
    );
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.models).toEqual([
      { model: '(unknown)', source: 'claude', tokens: 6, costUsd: 6 },
      { model: 'claude-opus-4-8', source: 'claude', tokens: 150, costUsd: 3 },
    ]);
    expect(r.totals.costUsd).toBeCloseTo(9, 9);
    expect(r.totals.sessions).toBe(7);
  });

  it('keeps the stored cost, split by list-price type and all standard speed', async () => {
    const { userId, deviceId } = await owner();
    // List price: 1M input $5 + 1M output $25 = $30; ccusage stored $15, so every type halves.
    await seedSession(env, {
      userId,
      deviceId,
      inputTokens: M,
      outputTokens: M,
      totalCost: 15,
      modelsUsed: ['claude-opus-4-8'],
    });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.costUsd).toBeCloseTo(15, 9);
    expect(r.totals.costByType.input).toBeCloseTo(2.5, 9);
    expect(r.totals.costByType.output).toBeCloseTo(12.5, 9);
    expect(r.totals.costByType.other).toBe(0);
    expect(r.totals.costBySpeed.standard).toBeCloseTo(15, 9);
    expect(r.totals.input).toBe(M);
    expect(r.totals.output).toBe(M);
    expect(r.models).toEqual([{ model: 'claude-opus-4-8', source: 'claude', tokens: 2 * M, costUsd: 15 }]);
    // Legacy appears in the chart only through usage_daily.
    expect(r.series).toEqual([]);
  });

  it('puts an unpriced legacy model cost in other, and uses the session columns without breakdowns', async () => {
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, totalCost: 4, modelsUsed: ['mystery-model'] });
    await seedSession(env, { userId, deviceId, inputTokens: 10, outputTokens: 5, totalCost: 1, modelBreakdowns: [] });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.costUsd).toBeCloseTo(5, 9);
    expect(r.totals.costByType.other).toBeCloseTo(5, 9);
    expect(r.models).toEqual([
      { model: 'mystery-model', source: 'claude', tokens: 150, costUsd: 4 },
      { model: '(unknown)', source: 'claude', tokens: 15, costUsd: 1 },
    ]);
    expect(r.totals.sessions).toBe(2);
  });

  it('filters legacy sessions by last_activity', async () => {
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, totalCost: 1, lastActivity: '2026-06-19T23:00:00.000Z' });
    await seedSession(env, { userId, deviceId, totalCost: 2, lastActivity: '2026-06-20T01:00:00.000Z' });
    const r = await usageQuery(env.DB, rates, userId, q({ from: '2026-06-20T00:00:00.000Z' }));
    expect(r.totals.costUsd).toBeCloseTo(2, 9);
    expect(r.totals.sessions).toBe(1);
  });

  it('chart excess', async () => {
    const { userId, deviceId } = await owner();
    // usage_daily $10 vs new $1 (40k opus output) on the UTC day: the larger, $10.
    await seedDaily(userId, deviceId, '2026-09-10', 50_000, 10);
    await seedBucket(userId, deviceId, { hour: '2026-09-10T12', output: 40_000 });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(seriesCost(r, '2026-09-10')).toBeCloseTo(10, 9);
    expect(r.series.filter((s) => s.period === '2026-09-10').reduce((a, s) => a + s.tokens, 0)).toBe(50_000);
    // Headline totals come from sessions, not usage_daily.
    expect(r.totals.costUsd).toBeCloseTo(1, 9);

    // usage_daily $1 vs new $10 (400k): $10, with no addition.
    const other = await owner();
    await seedDaily(other.userId, other.deviceId, '2026-09-10', 1_000, 1);
    await seedBucket(other.userId, other.deviceId, { hour: '2026-09-10T12', output: 400_000 });
    const r2 = await usageQuery(env.DB, rates, other.userId, q());
    expect(seriesCost(r2, '2026-09-10')).toBeCloseTo(10, 9);
    expect(r2.series.filter((s) => s.period === '2026-09-10').reduce((a, s) => a + s.tokens, 0)).toBe(400_000);
  });

  it('compares the excess per device and source', async () => {
    const { userId, deviceId } = await owner();
    const desktop = await addDevice(userId, 'desktop');
    // The laptop's legacy $10 is not offset by the desktop's new $10.
    await seedDaily(userId, deviceId, '2026-09-10', 1_000, 10);
    await seedBucket(userId, desktop, { hour: '2026-09-10T12', output: 400_000 });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(seriesCost(r, '2026-09-10')).toBeCloseTo(20, 9);
  });

  it('compares whole UTC days even when the range starts mid-day', async () => {
    const { userId, deviceId } = await owner();
    await seedDaily(userId, deviceId, '2026-09-10', 1_000, 10);
    await seedBucket(userId, deviceId, { hour: '2026-09-10T02', output: 400_000 });
    await seedBucket(userId, deviceId, { hour: '2026-09-10T20', output: 40_000 });
    const r = await usageQuery(env.DB, rates, userId, q({ from: '2026-09-10T10:00:00.000Z' }));
    // New data in range is $1; the day's new total is $11 > legacy $10, so no excess.
    expect(seriesCost(r, '2026-09-10')).toBeCloseTo(1, 9);
  });
});

describe('usageQuery: resolution, filters, scoping', () => {
  it('hour resolution', async () => {
    const { userId, deviceId } = await owner();
    const now = Date.now();
    const hour = new Date(now - 60 * 60 * 1000).toISOString().slice(0, 13);
    const today = new Date(now).toISOString().slice(0, 10);
    await seedBucket(userId, deviceId, { hour, output: M });
    await seedBucket(userId, deviceId, { hour: '2026-01-01T00', output: M, fileKey: 'f0000000000000d0' });
    await seedDaily(userId, deviceId, today, 9 * M, 1_000);
    const r = await usageQuery(env.DB, rates, userId, q({ resolution: 'hour', from: new Date(now - 24 * 60 * 60 * 1000).toISOString() }));
    expect(r.resolution).toBe('hour');
    expect(r.series).toEqual([{ period: hour, source: 'claude', tokens: M, costUsd: 25 }]);
    expect(r.totals.costUsd).toBeCloseTo(25, 9);
  });

  it('filters', async () => {
    const { userId, deviceId } = await owner();
    const desktop = await addDevice(userId, 'desktop');
    await seedBucket(userId, deviceId, { source: 'claude', output: M, projectPath: '/laptop-claude' });
    await seedBucket(userId, deviceId, { source: 'codex', model: 'gpt-5.5', output: M, fileKey: 'f0000000000000e1', projectPath: '/laptop-codex' });
    await seedBucket(userId, desktop, { source: 'claude', output: 2 * M, projectPath: '/desktop-claude' });
    await seedSession(env, { userId, deviceId: desktop, source: 'claude', totalCost: 7, projectPath: '/desktop-legacy' });
    await seedSession(env, { userId, deviceId, source: 'opencode', totalCost: 9, modelsUsed: ['x'], projectPath: '/laptop-opencode' });
    await seedDaily(userId, desktop, '2026-09-10', 5 * M, 500);
    await seedDaily(userId, deviceId, '2026-09-10', 5 * M, 600, 'opencode');

    const byDevice = await usageQuery(env.DB, rates, userId, q({ devices: [deviceId] }));
    expect(byDevice.devices.map((d) => d.deviceId)).toEqual([deviceId]);
    expect(byDevice.providers.map((p) => p.source).sort()).toEqual(['claude', 'codex', 'opencode']);
    expect(byDevice.projects.map((p) => p.projectPath).sort()).toEqual(['/laptop-claude', '/laptop-codex', '/laptop-opencode']);
    expect(byDevice.totals.costUsd).toBeCloseTo(25 + 30 + 9, 9);
    expect(seriesCost(byDevice, '2026-09-10')).toBeCloseTo(25 + 30 + 600, 9);

    const bySource = await usageQuery(env.DB, rates, userId, q({ sources: ['claude'] }));
    expect(bySource.providers.map((p) => p.source)).toEqual(['claude']);
    expect(new Set(bySource.models.map((m) => m.source))).toEqual(new Set(['claude']));
    expect(bySource.series.map((s) => s.source)).toEqual(['claude']);
    expect(bySource.devices.map((d) => d.label).sort()).toEqual(['desktop', 'laptop']);
    expect(bySource.totals.costUsd).toBeCloseTo(25 + 50 + 7, 9);
    // Desktop: legacy daily $500 beats its new $50.
    expect(seriesCost(bySource, '2026-09-10')).toBeCloseTo(25 + 500, 9);

    const both = await usageQuery(env.DB, rates, userId, q({ devices: [deviceId, desktop], sources: ['codex', 'claude'] }));
    expect(both.totals.costUsd).toBeCloseTo(25 + 30 + 50 + 7, 9);
  });

  it('scoping', async () => {
    const { userId, deviceId } = await owner();
    const intruder = await owner('theirs');
    await seedBucket(userId, deviceId, { output: M });
    await seedBucket(intruder.userId, intruder.deviceId, { output: 9 * M, projectPath: '/theirs' });
    await seedSession(env, { userId: intruder.userId, deviceId: intruder.deviceId, totalCost: 99 });
    await seedDaily(intruder.userId, intruder.deviceId, '2026-09-10', 9 * M, 999);
    // Another user's file with the same device and file key does not make a row current.
    await env.DB.prepare(
      `INSERT INTO usage_files (user_id, device_id, file_key, source, rev, hash, segs, updated_at)
       VALUES (?, ?, 'f000000000000001', 'claude', 1, 'h', 1, 0)`,
    )
      .bind(intruder.userId, deviceId)
      .run();
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.totals.costUsd).toBeCloseTo(25, 9);
    expect(r.totals.sessions).toBe(1);
    expect(r.projects.map((p) => p.projectPath)).toEqual(['/w/app']);
    expect(r.devices.map((d) => d.deviceId)).toEqual([deviceId]);
    expect(seriesCost(r, '2026-09-10')).toBeCloseTo(25, 9);
  });

  it('orders breakdowns by cost and the series by period', async () => {
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { hour: '2026-09-11T00', model: 'claude-sonnet-4-6', output: M, projectPath: '/cheap' });
    await seedBucket(userId, deviceId, { hour: '2026-09-10T00', output: M, projectPath: '/dear' });
    const r = await usageQuery(env.DB, rates, userId, q());
    expect(r.models.map((m) => m.model)).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
    expect(r.projects.map((p) => p.projectPath)).toEqual(['/dear', '/cheap']);
    expect(r.series.map((s) => s.period)).toEqual(['2026-09-10', '2026-09-11']);
  });
});

describe('loadRateTable cache', () => {
  /** env.DB, recording each prepared statement's SQL. */
  function spyDb() {
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (query: string) => {
            sql.push(query);
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { db, sql };
  }

  it('re-reads the json only when fetched_at changes', async () => {
    const fetchedAt = 1_700_000_000_000 + next();
    await storeTable(serializeRateTable(rates), fetchedAt);
    const { db, sql } = spyDb();
    const first = await loadRateTable(db);
    const readsJson = () => sql.filter((s) => /SELECT\s+json/i.test(s)).length;
    expect(readsJson()).toBe(1);
    expect(await loadRateTable(db)).toBe(first);
    expect(readsJson()).toBe(1);
    await storeTable(serializeRateTable(new Map()), fetchedAt + 1);
    expect((await loadRateTable(db)).size).toBe(0);
    expect(readsJson()).toBe(2);
  });
});

describe('GET /api/usage', () => {
  async function asViewer(userId: string, path: string) {
    const token = await mintToken({ sub: userId });
    return SELF.fetch(`https://example.com${path}`, { headers: { authorization: `Bearer ${token}` } });
  }

  it('401s unauthenticated', async () => {
    expect((await SELF.fetch('https://example.com/api/usage')).status).toBe(401);
  });

  it('returns the usage shape, priced from the stored table', async () => {
    await storeTable(serializeRateTable(rates), 1_710_000_000_000 + next());
    const { userId, deviceId } = await owner();
    const other = await addDevice(userId, 'desktop');
    await seedBucket(userId, deviceId, { hour: '2026-11-28T05', output: M });
    await seedBucket(userId, other, { hour: '2026-11-28T05', source: 'codex', model: 'gpt-5.5', output: M });
    const res = await asViewer(userId, `/api/usage?tzOffset=-600&device=${deviceId}&device=${other}&source=claude`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageResponse;
    expect(Object.keys(body).sort()).toEqual(['devices', 'models', 'projects', 'providers', 'resolution', 'series', 'totals']);
    expect(Object.keys(body.totals).sort()).toEqual(
      [
        'sessions',
        'processed',
        'input',
        'cacheRead',
        'cacheWrite',
        'output',
        'costUsd',
        'cacheSavingsUsd',
        'premiumUsd',
        'unpricedTokenShare',
        'costByType',
        'costBySpeed',
      ].sort(),
    );
    expect(Object.keys(body.totals.costByType).sort()).toEqual(['cacheRead', 'cacheWrite', 'input', 'other', 'output']);
    expect(Object.keys(body.totals.costBySpeed).sort()).toEqual(['fast', 'standard', 'ultrafast']);
    expect(body.resolution).toBe('day');
    expect(body.totals.costUsd).toBeCloseTo(25, 9);
    expect(body.series).toEqual([{ period: '2026-11-27', source: 'claude', tokens: M, costUsd: 25 }]);
  });

  it('serves the cached table while fetched_at is unchanged', async () => {
    const fetchedAt = 1_720_000_000_000 + next();
    await storeTable(serializeRateTable(rates), fetchedAt);
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { output: M });
    const cost = async () => ((await (await asViewer(userId, '/api/usage')).json()) as UsageResponse).totals.costUsd;
    expect(await cost()).toBeCloseTo(25, 9);
    // The json changes under the same fetched_at: still the cached table, so the json was not re-read.
    await env.DB.prepare('UPDATE price_table SET json = ?').bind(serializeRateTable(new Map())).run();
    expect(await cost()).toBeCloseTo(25, 9);
    await env.DB.prepare('UPDATE price_table SET fetched_at = ?').bind(fetchedAt + 1).run();
    expect(await cost()).toBe(0);
  });

  it('accepts resolution=hour and from/to', async () => {
    const { userId } = await owner();
    const res = await asViewer(userId, '/api/usage?resolution=hour&from=2026-11-27T00:00:00.000Z&to=2026-11-28T00:00:00.000Z');
    expect(res.status).toBe(200);
    expect(((await res.json()) as UsageResponse).resolution).toBe('hour');
  });

  it('normalizes a datetime bound, so a later millisecond is outside it', async () => {
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, totalCost: 1, lastActivity: '2026-11-28T11:59:59.999Z' });
    await seedSession(env, { userId, deviceId, totalCost: 2, lastActivity: '2026-11-28T12:00:00.000Z' });
    await seedSession(env, { userId, deviceId, totalCost: 4, lastActivity: '2026-11-28T12:00:00.500Z' });
    // Stored without milliseconds, the same instant as the inclusive bound: inside it.
    await seedSession(env, { userId, deviceId, totalCost: 8, lastActivity: '2026-11-28T12:00:00Z' });
    const res = await asViewer(userId, '/api/usage?to=2026-11-28T12:00:00Z');
    expect(res.status).toBe(200);
    expect(((await res.json()) as UsageResponse).totals.costUsd).toBeCloseTo(1 + 2 + 8, 9);
  });

  it('filters a legacy activity with a UTC offset by its instant', async () => {
    const { userId, deviceId } = await owner();
    // 14:00 at +09:00 is 05:00Z.
    await seedSession(env, { userId, deviceId, totalCost: 1, lastActivity: '2026-11-28T14:00:00.000+09:00' });
    const cost = async (qs: string) =>
      ((await (await asViewer(userId, `/api/usage?${qs}`)).json()) as UsageResponse).totals.costUsd;
    expect(await cost('from=2026-11-28T04:00:00Z&to=2026-11-28T06:00:00Z')).toBeCloseTo(1, 9);
    expect(await cost('from=2026-11-28T05:00:00Z&to=2026-11-28T05:00:00Z')).toBeCloseTo(1, 9);
    expect(await cost('to=2026-11-28T04:59:59.999Z')).toBe(0);
    expect(await cost('from=2026-11-28T05:00:00.001Z')).toBe(0);
  });

  it('reads a date-only bound as that whole UTC day', async () => {
    await storeTable(serializeRateTable(rates), 1_730_000_000_000 + next());
    const { userId, deviceId } = await owner();
    await seedBucket(userId, deviceId, { hour: '2026-11-27T23', output: 1_000 });
    await seedBucket(userId, deviceId, { hour: '2026-11-28T00', output: 40_000 });
    await seedBucket(userId, deviceId, { hour: '2026-11-28T23', output: 40_000 });
    await seedBucket(userId, deviceId, { hour: '2026-11-29T00', output: 1_000 });
    await seedSession(env, { userId, deviceId, totalCost: 3, lastActivity: '2026-11-28T23:30:00.000Z' });
    await seedSession(env, { userId, deviceId, totalCost: 100, lastActivity: '2026-11-29T00:00:00.000Z' });
    await seedDaily(userId, deviceId, '2026-11-28', 1_000_000, 50);
    await seedDaily(userId, deviceId, '2026-11-27', 1_000_000, 70);
    const res = await asViewer(userId, '/api/usage?from=2026-11-28&to=2026-11-28');
    expect(res.status).toBe(200);
    const body = (await res.json()) as UsageResponse;
    // New: both 40k buckets ($1 each). Legacy: the 23:30 session (50 output, $3).
    expect(body.totals.output).toBe(80_000 + 50);
    expect(body.totals.costUsd).toBeCloseTo(2 + 3, 9);
    // The day's legacy $50 exceeds its new $2, so the chart shows $50 for it, and nothing else.
    expect(body.series.map((s) => s.period)).toEqual(['2026-11-28']);
    expect(seriesCost(body, '2026-11-28')).toBeCloseTo(50, 9);
  });

  it('400s on bad parameters', async () => {
    const { userId } = await owner();
    for (const qs of [
      'resolution=week',
      'tzOffset=841',
      'tzOffset=-841',
      'tzOffset=1.5',
      'tzOffset=abc',
      'from=yesterday',
      'to=2026-02-30',
      'from=2026-11-28T25:00:00Z',
      'to=2026-11-28T12:00:00%2B10:00',
    ]) {
      expect((await asViewer(userId, `/api/usage?${qs}`)).status, qs).toBe(400);
    }
  });

  it('uses viewerRateLimit', async () => {
    const { userId } = await owner();
    const bucket = Math.floor(Math.floor(Date.now() / 1000) / READ_RATE_WINDOW);
    const key = `rl:viewer:${userId}:${bucket}`;
    await env.RATE_LIMITS.put(key, String(READ_RATE_LIMIT - 1), { expirationTtl: READ_RATE_WINDOW + 60 });
    expect((await asViewer(userId, '/api/usage')).status).toBe(200);
    expect(Number(await env.RATE_LIMITS.get(key))).toBe(READ_RATE_LIMIT);
    expect((await asViewer(userId, '/api/usage')).status).toBe(429);
  });
});
