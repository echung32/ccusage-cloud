import { createMiddleware } from 'hono/factory';
import type { AppBindings } from './env';
import { allow } from './ratelimit';

// Per-user rate limit for authenticated read APIs (VIEWER_RATE_LIMIT: 300 requests a minute, set
// in wrangler.jsonc). Runs after requireUser so the key is the verified user. Both /api/*
// sub-routers (apiRoutes + readApiRoutes) match read endpoints, so guard with a request-scoped
// flag to count each request exactly once.
export const viewerRateLimit = createMiddleware<AppBindings>(async (c, next) => {
  if (c.get('rlChecked')) return next();
  c.set('rlChecked', true);
  const { userId } = c.var.viewer;
  if (!(await allow(c.env.VIEWER_RATE_LIMIT, `viewer:${userId}`))) return c.json({ error: 'rate limited' }, 429);
  return next();
});
