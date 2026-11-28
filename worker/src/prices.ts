import { safeLog } from './log';
import { deserializeRateTable, isUnlistedModel, parseRateTable, serializeRateTable, type RateTable } from './pricing';

/*
 * The LiteLLM price table, held in the single `price_table` row (migration 0004).
 *
 * `attempted_at` is the last refresh attempt, successful or not; `fetched_at` and `json` change
 * only when a fetch produced a plausible table. Before the first success the row holds an empty
 * table with `fetched_at = 0`. A daily cron refreshes it, and ingest triggers an early refresh, at
 * most hourly, when it sees a model the table doesn't list.
 */

export const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/** Ingest-triggered refreshes wait this long after the last attempt. */
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;

// LiteLLM lists thousands of chat models. A table this small means a truncated or changed
// document, and replacing the stored table with it would unprice everything.
const MIN_PRICED_MODELS = 200;

// D1 caps a row at 2 MB. The compact table is a few hundred KB; refuse anything near the cap.
const MAX_TABLE_BYTES = 1_500_000;

// The parsed table, kept for the isolate's lifetime. A stored table never changes under the same
// `fetched_at` (`publish` only moves it forward, and the placeholder row at 0 is always empty), so
// that value identifies it.
let cachedTable: { fetchedAt: number; table: RateTable } | null = null;

/**
 * The stored table; an empty map if no table has been fetched yet. Reads only `fetched_at` while
 * the cached parse is current, and the json (a few hundred KB) only when it changed.
 */
export async function loadRateTable(db: D1Database): Promise<RateTable> {
  const head = await db.prepare('SELECT fetched_at FROM price_table WHERE id = 1').first<{ fetched_at: number }>();
  if (head === null) return new Map();
  if (cachedTable?.fetchedAt === head.fetched_at) return cachedTable.table;
  const row = await db
    .prepare('SELECT json, fetched_at FROM price_table WHERE id = 1')
    .first<{ json: string; fetched_at: number }>();
  if (row === null) return new Map();
  // Keyed by the fetched_at read with the json, in case a refresh landed between the two reads.
  cachedTable = { fetchedAt: row.fetched_at, table: deserializeRateTable(row.json) };
  return cachedTable.table;
}

/**
 * Claims a refresh attempt by writing `attempted_at`. With `staleBefore`, the claim succeeds only
 * if no row exists or the stored attempt is older than that, so of several concurrent
 * ingest-triggered refreshes exactly one fetches. D1 runs each statement atomically.
 */
async function claimAttempt(db: D1Database, now: number, staleBefore?: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO price_table (id, json, fetched_at, attempted_at) VALUES (1, ?1, 0, ?2)
       ON CONFLICT (id) DO UPDATE SET attempted_at = excluded.attempted_at
       WHERE ?3 IS NULL OR price_table.attempted_at < ?3`,
    )
    .bind(serializeRateTable(new Map()), now, staleBefore ?? null)
    .run();
  return result.meta.changes > 0;
}

/** Fetches and validates the table; null (logged) on any failure. */
async function fetchTableJson(fetchFn: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchFn(LITELLM_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const table = parseRateTable(await res.json());
    if (table.size < MIN_PRICED_MODELS) throw new Error(`only ${table.size} priced models`);
    const json = serializeRateTable(table);
    // D1 measures the row in UTF-8 bytes, not UTF-16 code units.
    const bytes = new TextEncoder().encode(json).byteLength;
    if (bytes > MAX_TABLE_BYTES) throw new Error(`table is ${bytes} bytes`);
    return json;
  } catch (err) {
    safeLog('prices_refresh_failed', { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/**
 * Publishes a table fetched by the attempt that started at `startedAt`, unless a table from a
 * later attempt is already stored (so `fetched_at` never moves backwards).
 */
async function publish(db: D1Database, json: string, startedAt: number): Promise<boolean> {
  const result = await db
    .prepare('UPDATE price_table SET json = ?1, fetched_at = ?2 WHERE id = 1 AND fetched_at < ?2')
    .bind(json, startedAt)
    .run();
  return result.meta.changes > 0;
}

const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

/**
 * Fetches LiteLLM and stores the parsed table; true if it was stored. Always records the attempt
 * first, and keeps the old table on any failure.
 */
export async function refreshPrices(db: D1Database, fetchFn: typeof fetch = defaultFetch): Promise<boolean> {
  const startedAt = Date.now();
  await claimAttempt(db, startedAt);
  const json = await fetchTableJson(fetchFn);
  return json !== null && (await publish(db, json, startedAt));
}

/**
 * Refreshes when some model is unlisted and the last attempt is over an hour old; concurrent calls
 * claim the attempt atomically, so only one fetches. Runs after the ingest response, so it never
 * throws.
 */
export async function maybeRefreshForModels(
  db: D1Database,
  models: string[],
  fetchFn: typeof fetch = defaultFetch,
): Promise<void> {
  try {
    if (models.length === 0) return;
    const startedAt = Date.now();
    const staleBefore = startedAt - REFRESH_INTERVAL_MS;
    // The cheap check first: most ingests land within the hour after some attempt.
    const row = await db.prepare('SELECT attempted_at FROM price_table WHERE id = 1').first<{ attempted_at: number }>();
    if (row !== null && row.attempted_at >= staleBefore) return;
    const table = await loadRateTable(db);
    const unlisted = models.filter((m) => isUnlistedModel(table, m));
    if (unlisted.length === 0) return;
    if (!(await claimAttempt(db, startedAt, staleBefore))) return;
    safeLog('prices_refresh_unlisted', { models: unlisted.slice(0, 10) });
    const json = await fetchTableJson(fetchFn);
    if (json !== null) await publish(db, json, startedAt);
  } catch (err) {
    safeLog('prices_refresh_error', { error: err instanceof Error ? err.message : String(err) });
  }
}
