export interface Env {
  DB: D1Database;
  /** KV for the enroll limiter only; see ratelimit.ts. */
  RATE_LIMITS: KVNamespace;
  /** Rate Limiting bindings (wrangler.jsonc `ratelimits`): per viewer, and per device and endpoint. */
  VIEWER_RATE_LIMIT: RateLimit;
  DEVICE_RATE_LIMIT: RateLimit;
  ASSETS: Fetcher;
}

export interface DeviceContext {
  userId: string;
  deviceId: string;
}

export interface ViewerContext {
  userId: string;
}

export type AppBindings = {
  Bindings: Env;
  Variables: { device: DeviceContext; viewer: ViewerContext; rlChecked?: boolean };
};
