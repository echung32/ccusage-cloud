import { SELF, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { installJwks, mintToken } from './auth-fixture';
import { seedDevice } from './seed';
import type { UsageResponse } from '../src/usage_types';

beforeAll(() => installJwks());
// The unlisted model below: a price refresh attempted just now keeps the background refresh off.
beforeEach(async () => {
  await env.DB.prepare(
    `INSERT INTO price_table (id, json, fetched_at, attempted_at) VALUES (1, '{"v":1,"m":{}}', 0, ?1)
     ON CONFLICT (id) DO UPDATE SET attempted_at = ?1`,
  )
    .bind(Date.now())
    .run();
});

let n = 0;

/** A 40-token session `S` from the new reader, naming `S` as the legacy id it replaces. */
async function uploadNew(token: string, source = 'claude', sessionId = 'S') {
  n += 1;
  const res = await SELF.fetch('https://example.com/ingest/usage', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      files: [
        {
          fileKey: n.toString(16).padStart(16, 'a'),
          source,
          rev: 100,
          hash: 'aaaaaaaaaaaaaaaa',
          seg: 0,
          segs: 1,
          buckets: [
            {
              hour: '2026-07-01T00',
              sessionId,
              model: 'claude-x',
              speed: 'standard',
              projectPath: '/w/main',
              input: 10,
              cacheRead: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              output: 30,
              reasoning: 0,
              requests: 1,
              legacyIds: [sessionId],
            },
          ],
        },
      ],
    }),
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { files: Array<{ accepted: boolean }> }).files[0]!.accepted).toBe(true);
}

/** The same 40-token session as an old (ccusage) client posts it to `/ingest`. */
async function uploadLegacy(token: string, projectPath = '/w/main', source = 'claude', sessionId = 'S') {
  const res = await SELF.fetch('https://example.com/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      sessions: [
        {
          source,
          sessionId,
          inputTokens: 10,
          outputTokens: 30,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 40,
          totalCost: 0.5,
          firstActivity: '2026-07-01T00:00:00Z',
          lastActivity: '2026-07-01T00:30:00Z',
          modelsUsed: ['claude-x'],
          modelBreakdowns: [{ modelName: 'claude-x', inputTokens: 10, outputTokens: 30, cost: 0.5 }],
          projectPath,
        },
      ],
    }),
  });
  expect(res.status).toBe(200);
}

async function headline(userId: string): Promise<number> {
  const token = await mintToken({ sub: userId });
  const res = await SELF.fetch('https://example.com/api/usage', { headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as UsageResponse).totals.processed;
}

async function sessionsList(userId: string) {
  const token = await mintToken({ sub: userId });
  const res = await SELF.fetch('https://example.com/api/sessions', { headers: { authorization: `Bearer ${token}` } });
  return ((await res.json()) as { sessions: Array<{ sessionId: string; legacy: boolean; projectPath: string }> }).sessions;
}

describe('I1 (R45): legacy supersession in either arrival order', () => {
  it('legacy first, then the new upload', async () => {
    const { token, userId } = await seedDevice(env);
    await uploadLegacy(token);
    await uploadNew(token);
    expect(await headline(userId)).toBe(40);
  });

  it('the new upload first, then a delayed legacy row', async () => {
    const { token, userId } = await seedDevice(env);
    await uploadNew(token);
    await uploadLegacy(token);
    expect(await headline(userId)).toBe(40);
    expect((await sessionsList(userId)).map((s) => [s.sessionId, s.legacy])).toEqual([['S', false]]);
    // The old client re-sending the row (an update) keeps it superseded.
    await uploadLegacy(token);
    expect(await headline(userId)).toBe(40);
  });

  it('a new legacy project row of an already superseded session', async () => {
    const { token, userId } = await seedDevice(env);
    await uploadLegacy(token, '/w/main');
    await uploadNew(token);
    await uploadLegacy(token, '/w/feat');
    expect(await headline(userId)).toBe(40);
    expect((await sessionsList(userId)).map((s) => [s.sessionId, s.legacy])).toEqual([['S', false]]);
  });

  it('only for the same device and source', async () => {
    const dev = await seedDevice(env);
    const other = await env.DB.prepare('INSERT INTO devices (id, user_id, token_sha256, label, created_at) VALUES (?, ?, ?, ?, 0)')
      .bind(`${dev.deviceId}-b`, dev.userId, `hash-${dev.deviceId}-b`, 'other')
      .run();
    expect(other.success).toBe(true);
    await uploadNew(dev.token);
    await uploadLegacy(dev.token, '/w/main', 'codex'); // another source: not the same session
    expect(await headline(dev.userId)).toBe(80);
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM legacy_superseded WHERE user_id = ? AND device_id = ?')
      .bind(dev.userId, `${dev.deviceId}-b`)
      .first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it('supersedes a legacy pi session named in legacyIds', async () => {
    const { token, userId } = await seedDevice(env);
    const id = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    await uploadLegacy(token, '/w/main', 'pi', id);
    expect(await headline(userId)).toBe(40);
    await uploadNew(token, 'pi', id);
    expect(await headline(userId)).toBe(40);
    expect((await sessionsList(userId)).map((s) => [s.sessionId, s.legacy])).toEqual([[id, false]]);
  });
});
