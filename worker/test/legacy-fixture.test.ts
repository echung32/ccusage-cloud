import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { installJwks, mintToken } from './auth-fixture';
import { seedDevice, seedSession } from './seed';
import { usageQuery } from '../src/usage_query';
import { parseRateTable } from '../src/pricing';
import type { UsageResponse } from '../src/usage_types';
import sample from './fixtures/litellm-sample.json';
// The base revision's (0855fe0) `ccusage claude session --json` fixture, unchanged.
import base from './fixtures/base-claude-session.json';

beforeAll(() => installJwks());

/** What the base revision's CLI posted to `/ingest` for a ccusage session row (cli/src/ccusage.ts). */
function legacyPayload(row: (typeof base.sessions)[number]) {
  const { sessionId, totalCost, ...rest } = row;
  return { ...rest, sessionId: sessionId!, source: 'claude', totalCost };
}

async function asViewer(userId: string, path: string) {
  const token = await mintToken({ sub: userId });
  return SELF.fetch(`https://example.com${path}`, { headers: { authorization: `Bearer ${token}` } });
}

describe('C1 (R43): legacy rows written by the base revision', () => {
  it('keeps the stored tokens of a model-only breakdown in /api/usage and /api/sessions', async () => {
    const { token, userId } = await seedDevice(env);
    const sessions = base.sessions.filter((s) => s.sessionId !== null).map(legacyPayload);
    const ingest = await SELF.fetch('https://example.com/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessions }),
    });
    expect(ingest.status).toBe(200);

    const usage = (await (await asViewer(userId, '/api/usage')).json()) as UsageResponse;
    expect(usage.totals.processed).toBe(3350);
    expect(usage.totals).toMatchObject({ input: 1000, cacheRead: 300, cacheWrite: 50, output: 2000 });
    expect(usage.totals.costUsd).toBeCloseTo(0.42, 9);
    expect(usage.models).toEqual([{ model: 'claude-opus-4-8', source: 'claude', tokens: 3350, costUsd: expect.closeTo(0.42, 9) }]);
    expect(usage.providers).toEqual([{ source: 'claude', sessions: 1, tokens: 3350, costUsd: expect.closeTo(0.42, 9) }]);

    const list = (await (await asViewer(userId, '/api/sessions')).json()) as {
      sessions: Array<{ sessionId: string; legacy: boolean; tokens: number; costUsd: number }>;
    };
    expect(list.sessions.map((s) => [s.sessionId, s.legacy, s.tokens])).toEqual([['sess-aaa', true, 3350]]);
    expect(list.sessions[0]!.costUsd).toBeCloseTo(0.42, 9);
  });

  it('gives an unallocated remainder of a multi-model breakdown to (unknown), keeping each stored cost', async () => {
    const { userId, deviceId } = await seedDevice(env);
    await seedSession(env, {
      userId,
      deviceId,
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 10,
      cacheCreationTokens: 0,
      totalCost: 3,
      modelsUsed: ['claude-opus-4-8', 'claude-sonnet-4-5'],
      modelBreakdowns: [
        { modelName: 'claude-opus-4-8', cost: 2 },
        { modelName: 'claude-sonnet-4-5', cost: 1 },
      ],
    });
    const r = await usageQuery(env.DB, parseRateTable(sample), userId, { resolution: 'day', tzOffset: 0, devices: [], sources: [] });
    expect(r.totals.processed).toBe(150);
    expect(r.totals.costUsd).toBeCloseTo(3, 9);
    expect(r.models).toEqual([
      { model: 'claude-opus-4-8', source: 'claude', tokens: 0, costUsd: 2 },
      { model: 'claude-sonnet-4-5', source: 'claude', tokens: 0, costUsd: 1 },
      { model: '(unknown)', source: 'claude', tokens: 150, costUsd: 0 },
    ]);
    const list = (await (await asViewer(userId, '/api/sessions')).json()) as { sessions: Array<{ tokens: number; costUsd: number }> };
    expect(list.sessions.map((s) => [s.tokens, s.costUsd])).toEqual([[150, 3]]);
  });

  it('gives the remainder to the single model when one entry of it lacks token counts', async () => {
    const { userId, deviceId } = await seedDevice(env);
    await seedSession(env, {
      userId,
      deviceId,
      inputTokens: 100,
      outputTokens: 40,
      totalCost: 3,
      modelsUsed: ['claude-opus-4-8'],
      modelBreakdowns: [
        { modelName: 'claude-opus-4-8', inputTokens: 30, outputTokens: 10, cost: 1 },
        { modelName: 'claude-opus-4-8', cost: 2 },
      ],
    });
    const r = await usageQuery(env.DB, parseRateTable(sample), userId, { resolution: 'day', tzOffset: 0, devices: [], sources: [] });
    expect(r.models).toEqual([{ model: 'claude-opus-4-8', source: 'claude', tokens: 140, costUsd: 3 }]);
  });
});
