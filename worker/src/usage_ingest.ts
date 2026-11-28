import type { UsageFilePayload } from './schema';

/*
 * `POST /ingest/usage` storage (R31 + R32 + R33).
 *
 * Parameters: ?1 user id, ?2 device id, ?3 the request's entries as JSON, ?4 now (ms). D1 wants
 * exactly as many bindings as the highest ?N a statement uses, so each binds a prefix of these.
 * The whole request is one `db.batch`, which D1 runs as a single transaction, so concurrent
 * requests can't interleave between the accept decision and the writes it gates.
 *
 * The accept rule per entry, against the file's stored (rev, hash, segs):
 * - no stored row, or entry rev > stored rev → accept and replace the stored state;
 * - entry rev == stored rev with the same hash and segs → accept (a retry or another segment);
 * - otherwise (a lower rev, or an equal rev with another hash or segs) → reject, touch nothing.
 *
 * Statement 1 applies that rule to `usage_files`: it inserts, or updates only when the entry's rev
 * is higher. Afterwards an entry was accepted exactly when the stored (rev, hash, segs) equal its
 * own, so every later statement gates on that equality (the `accepted` CTE), and the final SELECT
 * reports it.
 */

const ENTRIES = `entry AS (
  SELECT e.key AS idx,
         json_extract(e.value, '$.fileKey') AS file_key,
         json_extract(e.value, '$.source')  AS source,
         json_extract(e.value, '$.rev')     AS rev,
         json_extract(e.value, '$.hash')    AS hash,
         json_extract(e.value, '$.seg')     AS seg,
         json_extract(e.value, '$.segs')    AS segs,
         json_extract(e.value, '$.buckets') AS buckets
  FROM json_each(?3) e
)`;

/** Whether the file's stored state is the entry's own, i.e. the entry was accepted. */
const MATCHES_STORED = `EXISTS (
  SELECT 1 FROM usage_files f
  WHERE f.user_id = ?1 AND f.device_id = ?2 AND f.file_key = entry.file_key
    AND f.rev = entry.rev AND f.hash = entry.hash AND f.segs = entry.segs
)`;

const WITH_ACCEPTED = `WITH ${ENTRIES},
accepted AS (SELECT * FROM entry WHERE ${MATCHES_STORED})`;

/** The file's stored rev, for a row of `table` (correlated). */
const storedRev = (table: string) =>
  `(SELECT f.rev FROM usage_files f WHERE f.user_id = ?1 AND f.device_id = ?2 AND f.file_key = ${table}.file_key)`;

const STATEMENTS = [
  // 1. The accept decision: insert, or move to a higher rev; an equal or lower rev leaves it as is.
  `INSERT INTO usage_files (user_id, device_id, file_key, source, rev, hash, segs, updated_at)
   SELECT ?1, ?2,
          json_extract(value, '$.fileKey'), json_extract(value, '$.source'), json_extract(value, '$.rev'),
          json_extract(value, '$.hash'), json_extract(value, '$.segs'), ?4
   FROM json_each(?3) WHERE true
   ON CONFLICT (user_id, device_id, file_key) DO UPDATE SET
     source = excluded.source, rev = excluded.rev, hash = excluded.hash, segs = excluded.segs,
     updated_at = excluded.updated_at
   WHERE excluded.rev > usage_files.rev`,

  // 2. Accepted files lose their rows of an older rev; rows of the same rev are never deleted.
  `${WITH_ACCEPTED}
   DELETE FROM usage_hourly
   WHERE user_id = ?1 AND device_id = ?2
     AND file_key IN (SELECT file_key FROM accepted)
     AND rev < ${storedRev('usage_hourly')}`,

  // 3. This segment's rows, tagged with the entry's rev; a re-sent segment overwrites in place.
  `${WITH_ACCEPTED}
   INSERT INTO usage_hourly (
     user_id, device_id, file_key, source, hour, session_id, model, speed, project_path,
     input, cache_read, cache_write_5m, cache_write_1h, output, reasoning, requests, rev, updated_at
   )
   SELECT ?1, ?2, a.file_key, a.source,
          json_extract(b.value, '$.hour'), json_extract(b.value, '$.sessionId'),
          json_extract(b.value, '$.model'), json_extract(b.value, '$.speed'),
          json_extract(b.value, '$.projectPath'),
          json_extract(b.value, '$.input'), json_extract(b.value, '$.cacheRead'),
          json_extract(b.value, '$.cacheWrite5m'), json_extract(b.value, '$.cacheWrite1h'),
          json_extract(b.value, '$.output'), json_extract(b.value, '$.reasoning'),
          json_extract(b.value, '$.requests'), a.rev, ?4
   FROM accepted a, json_each(a.buckets) b WHERE true
   ON CONFLICT (user_id, device_id, file_key, hour, session_id, model, speed, project_path) DO UPDATE SET
     source = excluded.source, input = excluded.input, cache_read = excluded.cache_read,
     cache_write_5m = excluded.cache_write_5m, cache_write_1h = excluded.cache_write_1h,
     output = excluded.output, reasoning = excluded.reasoning, requests = excluded.requests,
     rev = excluded.rev, updated_at = excluded.updated_at`,

  // 4. Accepted files lose their segment records of an older rev.
  `${WITH_ACCEPTED}
   DELETE FROM usage_file_segments
   WHERE user_id = ?1 AND device_id = ?2
     AND file_key IN (SELECT file_key FROM accepted)
     AND rev < ${storedRev('usage_file_segments')}`,

  // 5. The (rev, seg) record of each accepted segment.
  `${WITH_ACCEPTED}
   INSERT INTO usage_file_segments (user_id, device_id, file_key, rev, seg)
   SELECT ?1, ?2, file_key, rev, seg FROM accepted WHERE true
   ON CONFLICT DO NOTHING`,

  // 6. Legacy ccusage sessions this device uploaded again under the same source and id.
  `${WITH_ACCEPTED}
   UPDATE sessions SET superseded_at = ?4
   WHERE user_id = ?1 AND device_id = ?2 AND superseded_at IS NULL
     AND (source, session_id) IN (
       SELECT a.source, l.value
       FROM accepted a, json_each(a.buckets) b, json_each(b.value, '$.legacyIds') l
     )`,

  // 7. ...and recorded, so a legacy row written later (a delayed old client) is superseded as it
  //    is written (R45): the order the two arrive in doesn't matter.
  `${WITH_ACCEPTED}
   INSERT INTO legacy_superseded (user_id, device_id, source, session_id)
   SELECT DISTINCT ?1, ?2, a.source, l.value
   FROM accepted a, json_each(a.buckets) b, json_each(b.value, '$.legacyIds') l WHERE true
   ON CONFLICT DO NOTHING`,

  // 8. The device was seen.
  `UPDATE devices SET last_seen_at = ?4 WHERE id = ?2`,

  // 9. The per-entry answer, in request order. Last: the response is read from its result.
  `WITH ${ENTRIES}
   SELECT file_key AS fileKey, seg, ${MATCHES_STORED} AS accepted FROM entry ORDER BY idx`,
].map((sql) => ({ sql, params: Math.max(...[...sql.matchAll(/\?(\d)/g)].map((m) => Number(m[1]))) }));

/** Statements per `POST /ingest/usage`, independent of its size (D1 caps queries per request). */
export const INGEST_STATEMENTS = STATEMENTS.length;

export interface IngestResult {
  files: Array<{ fileKey: string; seg: number; accepted: boolean }>;
  /** The distinct models in the request, for the price refresh. */
  models: string[];
}

/** Applies a validated `POST /ingest/usage` body for one device in one batch. */
export async function ingestUsageFiles(
  db: D1Database,
  userId: string,
  deviceId: string,
  files: UsageFilePayload[],
): Promise<IngestResult> {
  const json = JSON.stringify(files);
  const now = Date.now();
  const params = [userId, deviceId, json, now];
  const results = await db.batch(STATEMENTS.map((s) => db.prepare(s.sql).bind(...params.slice(0, s.params))));
  const answer = results[results.length - 1]!.results as Array<{ fileKey: string; seg: number; accepted: number }>;
  return {
    files: answer.map((r) => ({ fileKey: r.fileKey, seg: r.seg, accepted: r.accepted === 1 })),
    models: [...new Set(files.flatMap((f) => f.buckets.map((b) => b.model)))],
  };
}

/** One of the device's files as `GET /ingest/state` reports it. */
export interface FileState {
  fileKey: string;
  rev: number;
  hash: string;
  /** Every segment of the current rev has arrived. */
  complete: boolean;
}

export async function usageState(db: D1Database, userId: string, deviceId: string): Promise<FileState[]> {
  const { results } = await db
    .prepare(
      `SELECT f.file_key AS fileKey, f.rev, f.hash,
              (SELECT COUNT(*) FROM usage_file_segments s
               WHERE s.user_id = f.user_id AND s.device_id = f.device_id
                 AND s.file_key = f.file_key AND s.rev = f.rev) = f.segs AS complete
       FROM usage_files f
       WHERE f.user_id = ?1 AND f.device_id = ?2
       ORDER BY f.file_key`,
    )
    .bind(userId, deviceId)
    .all<{ fileKey: string; rev: number; hash: string; complete: number }>();
  return results.map((r) => ({ fileKey: r.fileKey, rev: r.rev, hash: r.hash, complete: r.complete === 1 }));
}
