export type Source = 'claude' | 'codex' | 'pi' | 'opencode';
export const ALL_SOURCES: readonly Source[] = ['claude', 'codex', 'pi', 'opencode'];
/** Sources whose reader dedupes records by `dedupeKey`. */
export const DEDUPED_SOURCES: ReadonlySet<Source> = new Set<Source>(['claude', 'pi']);
export type Speed = 'standard' | 'fast' | 'ultrafast';

export interface TokenTotals {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  /** Informational; already included in `output`. */
  reasoning: number;
}

export interface UsageRecord {
  source: Source;
  timestampMs: number;
  sessionId: string;
  model: string;
  speed: Speed;
  /** Raw working directory, '' if unknown. */
  cwd: string;
  tokens: TokenTotals;
  /** Model calls this record represents (usually 1). */
  requests: number;
  /** Claude: `${message.id}:${requestId}`; Codex: response id key or null. */
  dedupeKey: string | null;
}

export interface UsageBucket {
  source: Source;
  /** 'YYYY-MM-DDTHH' in UTC. */
  hour: string;
  sessionId: string;
  model: string;
  speed: Speed;
  projectPath: string;
  tokens: TokenTotals;
  requests: number;
  legacyIds: string[];
}

export const ZERO_TOTALS: Readonly<TokenTotals> = Object.freeze({
  input: 0,
  cacheRead: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  output: 0,
  reasoning: 0,
});
