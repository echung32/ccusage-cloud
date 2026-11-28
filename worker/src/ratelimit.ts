import { safeLog } from './log';

/**
 * A Workers Rate Limiting binding (`ratelimits` in wrangler.jsonc), or a test double. Each binding
 * has its own limit per period; keys within it are counted separately.
 */
export interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * Whether a request counted under `key` may proceed (R50). It fails open: a missing binding or a
 * failing call lets the request through, so the limiter never fails ordinary traffic.
 */
export async function allow(limiter: Limiter | undefined, key: string): Promise<boolean> {
  try {
    if (!limiter) throw new Error('rate limit binding missing');
    return (await limiter.limit({ key })).success;
  } catch (err) {
    safeLog('ratelimit_error', { key: key.split(':')[0], message: err instanceof Error ? err.message : String(err) });
    return true;
  }
}

/**
 * A fixed-window counter in KV, for the rare enroll redemption only: KV takes about one write per
 * second per key, which ordinary dashboard and sync traffic would exceed (they use `allow`).
 */
export async function rateLimit(
  kv: KVNamespace,
  key: string,
  limit: number,
  windowSec: number,
): Promise<{ ok: boolean; remaining: number }> {
  const now = Math.floor(Date.now() / 1000);
  const bucket = Math.floor(now / windowSec);
  const k = `rl:${key}:${bucket}`;
  const current = Number((await kv.get(k)) ?? '0');
  if (current >= limit) return { ok: false, remaining: 0 };
  const next = current + 1;
  // expire a little after the window closes so stale buckets self-clean
  await kv.put(k, String(next), { expirationTtl: windowSec + 60 });
  return { ok: true, remaining: Math.max(0, limit - next) };
}
