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

/** An empty map if no table has been fetched yet. */
export async function loadRateTable(db: D1Database): Promise<RateTable> {
  const row = await db.prepare('SELECT json FROM price_table WHERE id = 1').first<{ json: string }>();
  return row === null ? new Map() : deserializeRateTable(row.json);
}

/**
 * Fetches LiteLLM and stores the parsed table. Records the attempt first, so concurrent
 * ingest-triggered refreshes back off, and keeps the old table on any failure.
 */
export async function refreshPrices(db: D1Database, fetchFn: typeof fetch = (input, init) => fetch(input, init)): Promise<boolean> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO price_table (id, json, fetched_at, attempted_at) VALUES (1, ?1, 0, ?2)
       ON CONFLICT (id) DO UPDATE SET attempted_at = excluded.attempted_at`,
    )
    .bind(serializeRateTable(new Map()), now)
    .run();

  let json: string;
  try {
    const res = await fetchFn(LITELLM_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const table = parseRateTable(await res.json());
    if (table.size < MIN_PRICED_MODELS) throw new Error(`only ${table.size} priced models`);
    json = serializeRateTable(table);
    if (json.length > MAX_TABLE_BYTES) throw new Error(`table is ${json.length} bytes`);
  } catch (err) {
    safeLog('prices_refresh_failed', { error: err instanceof Error ? err.message : String(err) });
    return false;
  }

  await db.prepare('UPDATE price_table SET json = ?1, fetched_at = ?2 WHERE id = 1').bind(json, now).run();
  return true;
}

/**
 * Refreshes when some model is unlisted and the last attempt is over an hour old. Runs after the
 * ingest response, so it never throws.
 */
export async function maybeRefreshForModels(
  db: D1Database,
  models: string[],
  fetchFn?: typeof fetch,
): Promise<void> {
  try {
    if (models.length === 0) return;
    // The cheap check first: most ingests land within the hour after some attempt.
    const row = await db.prepare('SELECT attempted_at FROM price_table WHERE id = 1').first<{ attempted_at: number }>();
    if (row !== null && Date.now() - row.attempted_at < REFRESH_INTERVAL_MS) return;
    const table = await loadRateTable(db);
    const unlisted = models.filter((m) => isUnlistedModel(table, m));
    if (unlisted.length === 0) return;
    safeLog('prices_refresh_unlisted', { models: unlisted.slice(0, 10) });
    await refreshPrices(db, fetchFn);
  } catch (err) {
    safeLog('prices_refresh_error', { error: err instanceof Error ? err.message : String(err) });
  }
}
