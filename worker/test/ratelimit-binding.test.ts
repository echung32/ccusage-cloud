import { SELF, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { installJwks, mintToken } from './auth-fixture';
import { seedDevice } from './seed';
import { callWorker as call } from './worker-env';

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

/** KV as production enforces it: about one write per second per key, a faster one throws. */
function strictKv(): KVNamespace {
  const data = new Map<string, string>();
  const written = new Map<string, number>();
  return {
    get: async (key: string) => data.get(key) ?? null,
    put: async (key: string, value: string) => {
      const last = written.get(key);
      if (last !== undefined && Date.now() - last < 1000) throw new Error('KV PUT failed: 429 Too Many Requests');
      written.set(key, Date.now());
      data.set(key, value);
    },
  } as unknown as KVNamespace;
}

const failing = { limit: async () => Promise.reject(new Error('rate limit binding unavailable')) };

/** A limiter store that fails as production can: KV past its write rate, a binding that throws. */
const broken = { RATE_LIMITS: strictKv(), VIEWER_RATE_LIMIT: failing, DEVICE_RATE_LIMIT: failing };

function usageBody(i: number) {
  return JSON.stringify({
    files: [
      {
        fileKey: `${i}`.padStart(16, 'c'),
        source: 'claude',
        rev: 100,
        hash: 'aaaaaaaaaaaaaaaa',
        seg: 0,
        segs: 1,
        buckets: [
          {
            hour: '2026-07-01T00',
            sessionId: `S${i}`,
            model: 'claude-x',
            speed: 'standard',
            projectPath: '/w',
            input: 1,
            cacheRead: 0,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            output: 1,
            reasoning: 0,
            requests: 1,
            legacyIds: [],
          },
        ],
      },
    ],
  });
}

const upload = (token: string, i: number) =>
  new Request('https://example.com/ingest/usage', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: usageBody(i),
  });

describe('I6 (R50): rate limiting never fails ordinary traffic', () => {
  it('the dashboard’s concurrent /api/me and /api/usage both succeed, even when the limiter fails', async () => {
    const { userId } = await seedDevice(env);
    const token = await mintToken({ sub: userId });
    const page = (path: string) => new Request(`https://example.com${path}`, { headers: { authorization: `Bearer ${token}` } });
    const failed = await Promise.all([call(page('/api/me'), broken), call(page('/api/usage'), broken)]);
    expect(failed.map((r) => r.status)).toEqual([200, 200]);
    const emulated = await Promise.all([
      SELF.fetch(page('/api/me')),
      SELF.fetch(page('/api/usage')),
      SELF.fetch(page('/api/sessions')),
    ]);
    expect(emulated.map((r) => r.status)).toEqual([200, 200, 200]);
  });

  it('back-to-back upload chunks from one device all succeed, even when the limiter fails', async () => {
    const { token } = await seedDevice(env);
    const state = () => new Request('https://example.com/ingest/state', { headers: { authorization: `Bearer ${token}` } });
    const statuses: number[] = [(await call(state(), broken)).status];
    for (let i = 0; i < 4; i++) statuses.push((await call(upload(token, i), broken)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    const emulated: number[] = [(await SELF.fetch(state())).status];
    for (let i = 4; i < 8; i++) emulated.push((await SELF.fetch(upload(token, i))).status);
    expect(emulated).toEqual([200, 200, 200, 200, 200]);
  });

  it('a missing binding fails open too', async () => {
    const { token } = await seedDevice(env);
    const res = await call(upload(token, 9), { DEVICE_RATE_LIMIT: undefined });
    expect(res.status).toBe(200);
  });
});
