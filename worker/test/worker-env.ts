import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';
import type { Env } from '../src/env';
import type { Limiter } from '../src/ratelimit';

/** Runs the Worker on one request with some bindings replaced (e.g. a rate limiter double). */
export async function callWorker(request: Request, bindings: Record<string, unknown>): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, { ...env, ...bindings } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** A rate limiter double that answers `success` and records the keys it was asked about. */
export function recordingLimiter(success: boolean): Limiter & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    limit: async ({ key }) => {
      keys.push(key);
      return { success };
    },
  };
}
