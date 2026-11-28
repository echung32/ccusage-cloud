import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { allow, rateLimit } from '../src/ratelimit';

describe('rateLimit', () => {
  it('allows up to the limit then blocks', async () => {
    const key = `k-${Math.random()}`;
    const r1 = await rateLimit(env.RATE_LIMITS, key, 2, 60);
    const r2 = await rateLimit(env.RATE_LIMITS, key, 2, 60);
    const r3 = await rateLimit(env.RATE_LIMITS, key, 2, 60);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(false);
    expect(r3.remaining).toBe(0);
  });
  it('separate keys have separate budgets', async () => {
    const a = await rateLimit(env.RATE_LIMITS, `a-${Math.random()}`, 1, 60);
    const b = await rateLimit(env.RATE_LIMITS, `b-${Math.random()}`, 1, 60);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
  });
});

describe('allow (R50)', () => {
  it('follows the binding', async () => {
    expect(await allow({ limit: async () => ({ success: true }) }, 'k')).toBe(true);
    expect(await allow({ limit: async () => ({ success: false }) }, 'k')).toBe(false);
  });
  it('fails open when the binding throws or is missing', async () => {
    expect(await allow({ limit: async () => Promise.reject(new Error('down')) }, 'k')).toBe(true);
    expect(await allow(undefined, 'k')).toBe(true);
  });
});
