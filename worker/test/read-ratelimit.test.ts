import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { installJwks, mintToken } from './auth-fixture';
import { seedUser } from './seed';
import { callWorker, recordingLimiter } from './worker-env';

beforeAll(() => installJwks());

async function viewerRequest(userId: string, path: string) {
  const token = await mintToken({ sub: userId });
  return new Request(`https://example.com${path}`, { headers: { authorization: `Bearer ${token}` } });
}

describe('read API rate limiting', () => {
  it('allows requests under the limit', async () => {
    const { userId } = await seedUser(env);
    expect((await SELF.fetch(await viewerRequest(userId, '/api/me'))).status).toBe(200);
    expect((await SELF.fetch(await viewerRequest(userId, '/api/me'))).status).toBe(200);
  });

  it('429s once the per-user budget is spent', async () => {
    const { userId } = await seedUser(env);
    const limiter = recordingLimiter(false);
    const res = await callWorker(await viewerRequest(userId, '/api/me'), { VIEWER_RATE_LIMIT: limiter });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'rate limited' });
    expect(limiter.keys).toEqual([`viewer:${userId}`]);
  });

  it('counts a read endpoint once even though two routers match /api/*', async () => {
    // /api/usage is served by readApiRoutes but apiRoutes also has /api/* middleware.
    const { userId } = await seedUser(env);
    const limiter = recordingLimiter(true);
    expect((await callWorker(await viewerRequest(userId, '/api/usage'), { VIEWER_RATE_LIMIT: limiter })).status).toBe(200);
    expect(limiter.keys).toEqual([`viewer:${userId}`]);
  });

  it('is configured as Rate Limiting bindings', async () => {
    expect(await env.VIEWER_RATE_LIMIT.limit({ key: `probe-${Math.random()}` })).toEqual({ success: true });
    expect(await env.DEVICE_RATE_LIMIT.limit({ key: `probe-${Math.random()}` })).toEqual({ success: true });
  });
});
