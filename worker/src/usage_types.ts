/** `GET /api/usage`: new hourly data merged with legacy ccusage rows (spec §4–§6). */

export type Resolution = 'hour' | 'day';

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
