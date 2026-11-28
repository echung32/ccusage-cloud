export interface Me {
  id: string;
  email: string | null;
  devices: DeviceInfo[];
}
export interface DeviceInfo {
  id: string;
  label: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}
/** One `/api/sessions` row (worker `SessionRow`). */
export interface SessionItem {
  source: string;
  sessionId: string;
  deviceId: string;
  /** A ccusage-era session rather than one built from hourly usage. */
  legacy: boolean;
  tokens: number;
  costUsd: number;
  firstActivity: string | null;
  lastActivity: string | null;
  modelsUsed: string[];
  projectPath: string;
}
export interface SessionsPage {
  sessions: SessionItem[];
  nextCursor: string | null;
}
export interface Filters {
  from?: string;
  to?: string;
  source?: string;
  device?: string;
}
export interface EnrollCode {
  code: string;
  expiresAt: number;
}

// `GET /api/usage`, copied from worker/src/usage_types.ts.

export type Resolution = "hour" | "day";

/** The rows a read covers; shared by `GET /api/usage` and `GET /api/sessions`. */
export interface UsageFilter {
  /** UTC `YYYY-MM-DDTHH:MM:SS.sssZ` (the route normalizes it), inclusive; absent means unbounded. */
  from?: string;
  to?: string;
  /** Empty means every device, or every source. */
  devices: string[];
  sources: string[];
}

export interface UsageQuery extends UsageFilter {
  resolution: Resolution;
  /** Minutes east of UTC, −840…840; sets the local days of the day series. */
  tzOffset: number;
}

export interface UsageTotals {
  sessions: number;
  processed: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number;
  cacheSavingsUsd: number;
  premiumUsd: number;
  /** The share of processed tokens on models the price table doesn't list. */
  unpricedTokenShare: number;
  costByType: { input: number; cacheRead: number; cacheWrite: number; output: number; other: number };
  costBySpeed: { standard: number; fast: number; ultrafast: number };
}

export interface UsageResponse {
  resolution: Resolution;
  totals: UsageTotals;
  providers: { source: string; sessions: number; tokens: number; costUsd: number }[];
  /** day: 'YYYY-MM-DD' (local for new data, UTC for legacy excess); hour: 'YYYY-MM-DDTHH' UTC. */
  series: { period: string; source: string; tokens: number; costUsd: number }[];
  /** `costUsd` is null when every group of the model is unpriced. */
  models: { model: string; source: string; tokens: number; costUsd: number | null }[];
  projects: { projectPath: string; sessions: number; tokens: number; costUsd: number }[];
  devices: { deviceId: string; label: string; sessions: number; tokens: number; costUsd: number }[];
}
