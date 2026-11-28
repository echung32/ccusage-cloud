import type { RateTable } from "./pricing";
import {
  join,
  legacyRows,
  legacyWhere,
  NEW_SUMS,
  newRows,
  prepare,
  price,
  tierClass,
  tierThresholds,
  type Binds,
  type GroupRow,
} from "./usage_query";
import type { UsageFilter } from "./usage_types";

export interface SessionRow {
  source: string;
  sessionId: string;
  deviceId: string;
  /** A ccusage-era `sessions` row rather than one built from `usage_hourly`. */
  legacy: boolean;
  tokens: number;
  costUsd: number;
  firstActivity: string | null;
  lastActivity: string | null;
  modelsUsed: string[];
  projectPath: string;
}

export interface SessionsPage {
  sessions: SessionRow[];
  nextCursor: string | null;
}

/**
 * A page boundary: the last row's keys. `legacy` is the final tiebreaker between a new and a
 * legacy row with the same five keys; cursors issued before it existed have five elements and
 * decode with `legacy` undefined.
 */
export interface Cursor {
  lastActivity: string;
  source: string;
  sessionId: string;
  deviceId: string;
  projectPath: string;
  legacy?: boolean;
}

export function encodeCursor(row: {
  lastActivity: string | null;
  source: string;
  sessionId: string;
  deviceId: string;
  projectPath: string | null;
  legacy?: boolean;
}): string {
  const fields: unknown[] = [
    row.lastActivity ?? "",
    row.source,
    row.sessionId,
    row.deviceId,
    row.projectPath ?? "",
  ];
  if (row.legacy !== undefined) fields.push(row.legacy ? 1 : 0);
  // btoa takes Latin-1 only, so every non-ASCII character goes in as a JSON \uXXXX escape
  // (per UTF-16 unit, which JSON.parse rejoins); the decoder is unchanged.
  const payload = JSON.stringify(fields).replace(
    /[\u0080-￿]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return btoa(payload);
}

export function decodeCursor(cursor: string): Cursor | null {
  try {
    const arr = JSON.parse(atob(cursor)) as unknown;
    if (!Array.isArray(arr) || (arr.length !== 5 && arr.length !== 6)) return null;
    const [lastActivity, source, sessionId, deviceId, projectPath, legacy] = arr;
    if (
      typeof lastActivity !== "string" ||
      typeof source !== "string" ||
      typeof sessionId !== "string" ||
      typeof deviceId !== "string" ||
      typeof projectPath !== "string" ||
      (arr.length === 6 && legacy !== 0 && legacy !== 1)
    )
      return null;
    const c: Cursor = { lastActivity, source, sessionId, deviceId, projectPath };
    if (arr.length === 6) c.legacy = legacy === 1;
    return c;
  } catch {
    return null;
  }
}

export function clampLimit(raw: number | undefined): number {
  if (raw === undefined || Number.isNaN(raw)) return 50;
  return Math.max(1, Math.min(200, Math.trunc(raw)));
}

function parseModels(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * A timestamp as the sort key: UTC `YYYY-MM-DDTHH:MM:SS.sssZ`, or '' when absent or unparseable.
 * Applied to legacy `last_activity` and to a five-key cursor's timestamp alike, so a cursor issued
 * before the union (holding a raw `…Z` or `…+09:00` value) continues at the same instant.
 */
const sortKey = (expr: string) => `COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ${expr}), '')`;

/** The keyset condition: the row sorts strictly after the cursor (all keys descending). */
function afterCursor(b: Binds, cursor: string | null): string {
  const c = cursor === null ? null : decodeCursor(cursor);
  if (c === null) return "1";
  // A six-key cursor holds the exact sort key and compares verbatim; a five-key cursor predates
  // the union and may hold a raw stored timestamp, so it gets the sort-key normalization.
  const at = c.legacy === undefined ? sortKey(b.add(c.lastActivity)) : b.add(c.lastActivity);
  const src = b.add(c.source);
  const id = b.add(c.sessionId);
  const dev = b.add(c.deviceId);
  const proj = b.add(c.projectPath);
  // A five-key cursor predates the legacy tiebreaker and keeps its old meaning: past every row
  // with those five keys.
  const last =
    c.legacy === undefined
      ? `project_path < ${proj}`
      : `(project_path < ${proj} OR (project_path = ${proj} AND is_legacy < ${b.add(c.legacy ? 1 : 0)}))`;
  return `(sort_at < ${at} OR (sort_at = ${at} AND (source < ${src} OR (source = ${src} AND (session_id < ${id}
    OR (session_id = ${id} AND (device_id < ${dev} OR (device_id = ${dev} AND ${last}))))))))`;
}

interface PageRow extends GroupRow {
  kind: "page" | "group";
  deviceId: string;
  source: string;
  sessionId: string;
  projectPath: string;
  firstActivity: string | null;
  lastActivity: string | null;
  /** `lastActivity` as `YYYY-MM-DDTHH:MM:SS.sssZ` ('' when absent or unparseable), the cursor's key. */
  sortAt: string;
  models: string | null;
  legacy: number;
  tokens: number;
}

/**
 * `GET /api/sessions`: one page of sessions, newest first, from the same rows `GET /api/usage`
 * counts (spec §6). New sessions are the current-rev `usage_hourly` rows in range grouped by
 * (device, source, session id) across files and projects, priced per (model, speed, tier) group;
 * legacy sessions are the unsuperseded `sessions` rows, with tokens and cost from their usable
 * breakdowns. Both sort by `lastActivity` as an instant, so the keyset cursor spans the union; the
 * row kind breaks a tie between a new and a legacy row that share every other key.
 *
 * One statement: the page rows, then the priceable groups of the page's new sessions.
 */
export async function sessionsPage(
  db: D1Database,
  rates: RateTable,
  userId: string,
  filter: UsageFilter,
  cursor: string | null,
  limit: number,
): Promise<SessionsPage> {
  const thresholds = tierThresholds(rates);
  // The tokens of a usage_hourly row, as /api/usage counts them (reasoning is inside output).
  const newTokens = (p: string) =>
    `${p}input + ${p}cache_read + ${p}cache_write_5m + ${p}cache_write_1h + ${p}output`;
  const statement = prepare(db, (b) => {
    const where = legacyWhere(b, userId, filter);
    return `WITH ${legacyRows(where)},
      nr AS (
        SELECT h.device_id, h.source, h.session_id, h.hour, h.model, h.speed, h.project_path,
               h.input, h.cache_read, h.cache_write_5m, h.cache_write_1h, h.output, h.requests,
               ${tierClass(b, thresholds)} AS tier
        ${newRows(b, userId, filter, "hour")}
      ),
      -- Each new session's project with the most tokens.
      np AS (
        SELECT device_id, source, session_id, project_path,
               ROW_NUMBER() OVER (PARTITION BY device_id, source, session_id
                 ORDER BY SUM(${newTokens("")}) DESC, project_path) AS rn
        FROM nr GROUP BY device_id, source, session_id, project_path
      ),
      sess AS (
        SELECT r.device_id, r.source, r.session_id, np.project_path,
               MIN(r.hour) || ':00:00Z' AS first_activity, MAX(r.hour) || ':59:59Z' AS last_activity,
               MAX(r.hour) || ':59:59.000Z' AS sort_at, json_group_array(DISTINCT r.model) AS models,
               0 AS is_legacy, SUM(${newTokens("r.")}) AS tokens, NULL AS cost
        FROM nr r
        JOIN np ON np.rn = 1 AND np.device_id = r.device_id AND np.source = r.source AND np.session_id = r.session_id
        GROUP BY r.device_id, r.source, r.session_id, np.project_path
        UNION ALL
        SELECT s.device_id, s.source, s.session_id, s.project_path, s.first_activity, s.last_activity,
               ${sortKey('s.last_activity')}, s.models_used, 1, l.tokens, l.cost
        FROM (
          SELECT device_id, source, session_id, project_path,
                 SUM(input + cache_read + cache_write + output) AS tokens, SUM(cost) AS cost
          FROM legacy GROUP BY 1, 2, 3, 4
        ) l
        JOIN sessions s ON s.user_id = ${b.add(userId)} AND s.device_id = l.device_id AND s.source = l.source
          AND s.session_id = l.session_id AND s.project_path = l.project_path
      ),
      page AS (
        SELECT * FROM sess WHERE ${afterCursor(b, cursor)}
        ORDER BY sort_at DESC, source DESC, session_id DESC, device_id DESC, project_path DESC, is_legacy DESC
        LIMIT ${b.add(limit + 1)}
      )
      SELECT 'page' AS kind, device_id AS deviceId, source, session_id AS sessionId, project_path AS projectPath,
             first_activity AS firstActivity, last_activity AS lastActivity, sort_at AS sortAt, models,
             is_legacy AS legacy, tokens, NULL AS model, NULL AS speed, NULL AS tier, NULL AS input,
             NULL AS cacheRead, NULL AS cacheWrite5m, NULL AS cacheWrite1h, NULL AS output, NULL AS requests, cost
      FROM page
      UNION ALL
      SELECT 'group', h.device_id, h.source, h.session_id, NULL, NULL, NULL, NULL, NULL, 0, NULL,
             h.model, h.speed, h.tier, ${NEW_SUMS}
      FROM nr h
      JOIN page p ON p.is_legacy = 0 AND p.device_id = h.device_id AND p.source = h.source AND p.session_id = h.session_id
      GROUP BY h.device_id, h.source, h.session_id, h.model, h.speed, h.tier
      ORDER BY kind DESC, sortAt DESC, source DESC, sessionId DESC, deviceId DESC, projectPath DESC, legacy DESC`;
  });
  const rows = (await statement.all<PageRow>()).results;

  const costs = new Map<string, number>();
  const pageRows: PageRow[] = [];
  for (const row of rows) {
    if (row.kind === "page") {
      pageRows.push(row);
      continue;
    }
    const key = join(row.deviceId, row.source, row.sessionId);
    costs.set(key, (costs.get(key) ?? 0) + price(rates, row).costUsd);
  }

  const hasMore = pageRows.length > limit;
  const page = hasMore ? pageRows.slice(0, limit) : pageRows;
  const sessions: SessionRow[] = page.map((r) => {
    const legacy = r.legacy === 1;
    const models = parseModels(r.models);
    return {
      source: r.source,
      sessionId: r.sessionId,
      deviceId: r.deviceId,
      legacy,
      tokens: r.tokens,
      costUsd: legacy
        ? (r.cost ?? 0)
        : (costs.get(join(r.deviceId, r.source, r.sessionId)) ?? 0),
      firstActivity: r.firstActivity,
      lastActivity: r.lastActivity,
      modelsUsed: legacy ? models : models.sort(),
      projectPath: r.projectPath,
    };
  });
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          lastActivity: last.sortAt,
          source: last.source,
          sessionId: last.sessionId,
          deviceId: last.deviceId,
          projectPath: last.projectPath,
          legacy: last.legacy === 1,
        })
      : null;
  return { sessions, nextCursor };
}
