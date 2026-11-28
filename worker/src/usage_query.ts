import { lookupRate, priceGroup, type GroupTokens, type RateTable, type Speed } from './pricing';
import type { UsageFilter, UsageQuery, UsageResponse, UsageTotals } from './usage_types';

/*
 * `GET /api/usage` (spec §4–§6). One `db.batch` with a fixed set of statements (seven at day
 * resolution, six at hour); everything else happens in TS.
 *
 * - New data is `usage_hourly`, counted only at its file's current rev (R31). It is aggregated in
 *   SQL and each group priced here with `priceGroup`. Groups also split by context-tier class (how
 *   many of the table's tier thresholds the bucket's average prompt exceeds), so each bucket bills
 *   at its own tier and every breakdown sums to the same total.
 * - Legacy data is unsuperseded `sessions` rows, one row per object entry of `model_breakdowns`
 *   (or, with none, the session columns as model '(unknown)'); session tokens a model-only
 *   breakdown leaves out are kept too (R43, `legacyRows`). It keeps ccusage's stored cost, split
 *   by type in the proportions of the list price, all at standard speed.
 * - The day series adds, per (device, source, UTC day), how far `usage_daily` exceeds the new
 *   data's whole-day total, separately for tokens and cost.
 *
 * The row selections and pricing below are exported for `GET /api/sessions` (queries.ts), so both
 * endpoints count the same rows the same way.
 */

/** Numbered bind parameters for one statement. */
export class Binds {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `?${this.values.length}`;
  }
}

export function prepare(db: D1Database, build: (b: Binds) => string): D1PreparedStatement {
  const b = new Binds();
  const sql = build(b);
  return db.prepare(sql).bind(...b.values);
}

function inList(b: Binds, column: string, values: string[]): string[] {
  return values.length === 0 ? [] : [`${column} IN (SELECT value FROM json_each(${b.add(JSON.stringify(values))}))`];
}

/** How the range applies to new data: by hour, or widened to whole UTC days (for the excess). */
type NewRange = 'hour' | 'utcDay';

/** The current-rev `usage_hourly` rows in range, as `FROM … WHERE …` over alias `h`. */
export function newRows(b: Binds, userId: string, q: UsageFilter, range: NewRange): string {
  const where = [`h.user_id = ${b.add(userId)}`];
  if (q.from !== undefined) {
    where.push(range === 'hour' ? `h.hour >= substr(${b.add(q.from)}, 1, 13)` : `h.hour >= substr(${b.add(q.from)}, 1, 10)`);
  }
  if (q.to !== undefined) {
    where.push(range === 'hour' ? `h.hour <= substr(${b.add(q.to)}, 1, 13)` : `h.hour <= substr(${b.add(q.to)}, 1, 10) || 'T23'`);
  }
  where.push(...inList(b, 'h.device_id', q.devices), ...inList(b, 'h.source', q.sources));
  return `FROM usage_hourly h
    JOIN usage_files f ON f.user_id = h.user_id AND f.device_id = h.device_id AND f.file_key = h.file_key AND f.rev = h.rev
    WHERE ${where.join(' AND ')}`;
}

/**
 * The unsuperseded legacy sessions in range, as a condition over alias `s`. `last_activity` is
 * compared by instant: ccusage stores timestamps as the tool wrote them (`…12:00:00Z`, or
 * `…14:00:00.000+09:00`), so text order is not time order. This forgoes the `last_activity`
 * index, which is acceptable for the small, only-shrinking legacy table.
 */
export function legacyWhere(b: Binds, userId: string, q: UsageFilter): string {
  const where = [`s.user_id = ${b.add(userId)}`, 's.superseded_at IS NULL'];
  if (q.from !== undefined) where.push(`julianday(s.last_activity) >= julianday(${b.add(q.from)})`);
  if (q.to !== undefined) where.push(`julianday(s.last_activity) <= julianday(${b.add(q.to)})`);
  where.push(...inList(b, 's.device_id', q.devices), ...inList(b, 's.source', q.sources));
  return where.join(' AND ');
}

// Nested CASE, which SQLite evaluates lazily, so json_type never sees invalid JSON.
const BREAKDOWNS = `CASE WHEN NOT json_valid(s.model_breakdowns) THEN '[]'
  WHEN json_type(s.model_breakdowns) = 'array' THEN s.model_breakdowns ELSE '[]' END`;

// A usable breakdown entry: an object whose `modelName` is a non-empty string. json_each yields a
// string element (`["unknown"]`) as bare text, which json_extract or json_type would parse as JSON
// and fail the whole request with "malformed JSON", so json_each's own `type` column is checked
// first, inside a CASE so the order is guaranteed.
const USABLE_ENTRY = `CASE WHEN je.type = 'object'
  THEN json_type(je.value, '$.modelName') = 'text' AND json_extract(je.value, '$.modelName') <> ''
  ELSE 0 END`;

/** Whether a usable entry (alias `je`) records any token count, rather than only a model and cost. */
const HAS_TOKENS = `(json_type(je.value, '$.inputTokens') IS NOT NULL OR json_type(je.value, '$.outputTokens') IS NOT NULL
  OR json_type(je.value, '$.cacheCreationTokens') IS NOT NULL OR json_type(je.value, '$.cacheReadTokens') IS NOT NULL)`;

/** Columns that match a legacy session row in two of the CTEs below. */
const sameSession = (a: string, b: string) =>
  ['device_id', 'source', 'session_id', 'project_path'].map((c) => `${a}.${c} = ${b}.${c}`).join(' AND ');

/**
 * The `legacy` CTE (plus helpers): one row per usable breakdown entry of each legacy session
 * (unusable ones are skipped), or one '(unknown)' row from the session columns when it has no
 * usable entry. Each row keeps its stored cost.
 *
 * ccusage's Claude breakdowns may carry only a model name and a cost, with the token counts on the
 * session (R43). When some usable entry has no token counts, the session's tokens beyond what its
 * entries record (per channel, never below zero) are added to its model if it has just one, else
 * to an '(unknown)' row with no cost. A breakdown whose entries all record tokens is used as is.
 */
export function legacyRows(where: string): string {
  const field = (name: string) => `COALESCE(json_extract(je.value, '$.${name}'), 0)`;
  return `legacy_s AS (
    SELECT s.device_id, s.source, s.session_id, s.project_path, s.input_tokens, s.cache_read_tokens,
           s.cache_creation_tokens, s.output_tokens, s.total_cost, ${BREAKDOWNS} AS breakdowns
    FROM sessions s WHERE ${where}
  ),
  legacy_e AS (
    SELECT ls.device_id, ls.source, ls.session_id, ls.project_path, je.key AS idx,
           json_extract(je.value, '$.modelName') AS model,
           ${field('inputTokens')} AS input, ${field('cacheReadTokens')} AS cache_read,
           ${field('cacheCreationTokens')} AS cache_write, ${field('outputTokens')} AS output,
           ${field('cost')} AS cost, ${HAS_TOKENS} AS has_tokens
    FROM legacy_s ls, json_each(ls.breakdowns) je
    WHERE ${USABLE_ENTRY}
  ),
  legacy_r AS (
    SELECT e.device_id, e.source, e.session_id, e.project_path,
           COUNT(DISTINCT e.model) AS models, MIN(e.idx) AS first_idx,
           MAX(0, ls.input_tokens - SUM(e.input)) AS input,
           MAX(0, ls.cache_read_tokens - SUM(e.cache_read)) AS cache_read,
           MAX(0, ls.cache_creation_tokens - SUM(e.cache_write)) AS cache_write,
           MAX(0, ls.output_tokens - SUM(e.output)) AS output
    FROM legacy_e e JOIN legacy_s ls ON ${sameSession('ls', 'e')}
    GROUP BY e.device_id, e.source, e.session_id, e.project_path
    HAVING MIN(e.has_tokens) = 0
  ),
  legacy AS (
    SELECT e.device_id, e.source, e.session_id, e.project_path, e.model,
           e.input + COALESCE(r.input, 0) AS input, e.cache_read + COALESCE(r.cache_read, 0) AS cache_read,
           e.cache_write + COALESCE(r.cache_write, 0) AS cache_write, e.output + COALESCE(r.output, 0) AS output,
           e.cost
    FROM legacy_e e LEFT JOIN legacy_r r ON ${sameSession('r', 'e')} AND r.models = 1 AND r.first_idx = e.idx
    UNION ALL
    SELECT device_id, source, session_id, project_path, '(unknown)', input, cache_read, cache_write, output, 0
    FROM legacy_r WHERE models > 1 AND input + cache_read + cache_write + output > 0
    UNION ALL
    SELECT ls.device_id, ls.source, ls.session_id, ls.project_path, '(unknown)',
           ls.input_tokens, ls.cache_read_tokens, ls.cache_creation_tokens, ls.output_tokens, ls.total_cost
    FROM legacy_s ls
    WHERE NOT EXISTS (SELECT 1 FROM legacy_e e WHERE ${sameSession('e', 'ls')})
  )`;
}

/** The tier class of an `h` row: how many thresholds its average prompt per request exceeds. */
export function tierClass(b: Binds, thresholds: number[]): string {
  if (thresholds.length === 0) return '0';
  return `(SELECT COUNT(*) FROM json_each(${b.add(JSON.stringify(thresholds))}) t
    WHERE h.input + h.cache_read + h.cache_write_5m + h.cache_write_1h > t.value * MAX(1, h.requests))`;
}

// Requests sum as MAX(1, requests), the denominator `tierClass` uses per bucket, so a group's
// average prompt stays within its buckets' tier class even when some record zero requests.
export const NEW_SUMS = `SUM(h.input) AS input, SUM(h.cache_read) AS cacheRead, SUM(h.cache_write_5m) AS cacheWrite5m,
  SUM(h.cache_write_1h) AS cacheWrite1h, SUM(h.output) AS output, SUM(MAX(1, h.requests)) AS requests, NULL AS cost`;

const LEGACY_SUMS = `SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite5m,
  0 AS cacheWrite1h, SUM(output) AS output, 0 AS requests, SUM(cost) AS cost`;

/** A priceable group: new (`cost` null) or legacy (`cost` is ccusage's stored cost). */
export interface GroupRow {
  key: string;
  model: string;
  speed: string;
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  requests: number;
  cost: number | null;
}

/** New and legacy groups by (key, model[, speed, tier]); `newKey` and `legacyKey` name the key column. */
function breakdown(b: Binds, userId: string, q: UsageQuery, thresholds: number[], newKey: string, legacyKey: string): string {
  const where = legacyWhere(b, userId, q);
  return `WITH ${legacyRows(where)}
    SELECT ${newKey} AS key, h.model, h.speed, ${tierClass(b, thresholds)} AS tier, ${NEW_SUMS}
    ${newRows(b, userId, q, 'hour')}
    GROUP BY 1, 2, 3, 4
    UNION ALL
    SELECT ${legacyKey} AS key, model, 'standard', 0, ${LEGACY_SUMS}
    FROM legacy GROUP BY 1, 2`;
}

interface Priced {
  tokens: number;
  costUsd: number;
  /** False only for new data on a model the table doesn't list. */
  priced: boolean;
}

interface PricedDetail extends Priced {
  t: GroupTokens;
  speed: Speed;
  byType: UsageTotals['costByType'];
  premiumUsd: number;
  cacheSavingsUsd: number;
}

function asSpeed(s: string): Speed {
  return s === 'fast' || s === 'ultrafast' ? s : 'standard';
}

export function price(rates: RateTable, row: GroupRow): PricedDetail {
  const t: GroupTokens = {
    input: row.input,
    cacheRead: row.cacheRead,
    cacheWrite5m: row.cacheWrite5m,
    cacheWrite1h: row.cacheWrite1h,
    output: row.output,
    requests: row.requests,
  };
  const tokens = t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h + t.output;
  const rate = lookupRate(rates, row.model);
  const none = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 };

  if (row.cost === null) {
    const speed = asSpeed(row.speed);
    if (rate === null) return { t, tokens, speed, costUsd: 0, priced: false, byType: none, premiumUsd: 0, cacheSavingsUsd: 0 };
    const p = priceGroup(rate, speed, t);
    return { t, tokens, speed, costUsd: p.costUsd, priced: true, byType: { ...p.byType, other: 0 }, premiumUsd: p.premiumUsd, cacheSavingsUsd: p.cacheSavingsUsd };
  }

  // Legacy: the stored cost, split in the list price's proportions. Legacy has no request counts,
  // so the split uses the base (untiered) rates.
  const cost = row.cost;
  const list = rate === null ? null : priceGroup({ ...rate, tiers: [] }, 'standard', t);
  if (list === null || list.costUsd <= 0) {
    return { t, tokens, speed: 'standard', costUsd: cost, priced: true, byType: { ...none, other: cost }, premiumUsd: 0, cacheSavingsUsd: 0 };
  }
  const scale = cost / list.costUsd;
  return {
    t,
    tokens,
    speed: 'standard',
    costUsd: cost,
    priced: true,
    byType: {
      input: list.byType.input * scale,
      cacheRead: list.byType.cacheRead * scale,
      cacheWrite: list.byType.cacheWrite * scale,
      output: list.byType.output * scale,
      other: 0,
    },
    premiumUsd: 0,
    cacheSavingsUsd: list.cacheSavingsUsd * scale,
  };
}

/** Sums of priced groups by key. */
class Tally {
  readonly entries = new Map<string, { tokens: number; costUsd: number; priced: boolean }>();
  add(key: string, p: Priced): void {
    const e = this.entries.get(key) ?? { tokens: 0, costUsd: 0, priced: false };
    e.tokens += p.tokens;
    e.costUsd += p.costUsd;
    e.priced ||= p.priced;
    this.entries.set(key, e);
  }
}

function byCostDesc<T extends { costUsd: number | null; tokens: number }>(a: T, b: T): number {
  return (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.tokens - a.tokens;
}

// Thresholds are fixed per parsed table, and the cached table is reused across requests.
const thresholdCache = new WeakMap<RateTable, number[]>();

export function tierThresholds(rates: RateTable): number[] {
  let thresholds = thresholdCache.get(rates);
  if (thresholds === undefined) {
    const all = new Set<number>();
    for (const rate of rates.values()) for (const tier of rate.tiers) all.add(tier.thresholdTokens);
    thresholds = [...all].sort((a, b) => a - b);
    thresholdCache.set(rates, thresholds);
  }
  return thresholds;
}

interface SeriesRow extends GroupRow {
  period: string;
  source: string;
}

interface ExcessRow extends GroupRow {
  kind: 'new' | 'daily';
  day: string;
  deviceId: string;
  source: string;
  tokens: number;
}

interface SessionCountRow {
  kind: 'total' | 'source' | 'project' | 'device';
  key: string;
  n: number;
}

/** A NUL-separated compound key; NUL never appears in ids, sources or paths. */
export const join = (...parts: string[]) => parts.join('\u0000');

export async function usageQuery(db: D1Database, rates: RateTable, userId: string, q: UsageQuery): Promise<UsageResponse> {
  const thresholds = tierThresholds(rates);
  const tzModifier = `${q.tzOffset >= 0 ? '+' : ''}${q.tzOffset} minutes`;

  const statements = [
    // 0. By (source, model): totals, providers and models.
    prepare(db, (b) => breakdown(b, userId, q, thresholds, 'h.source', 'source')),
    // 1. By project.
    prepare(db, (b) => breakdown(b, userId, q, thresholds, 'h.project_path', 'project_path')),
    // 2. By device.
    prepare(db, (b) => breakdown(b, userId, q, thresholds, 'h.device_id', 'device_id')),
    // 3. Sessions: distinct new identities plus unsuperseded legacy rows, each input deduplicated
    //    on its own and then added (a superseded legacy session is already excluded), overall and
    //    per source, device and project. A legacy row is keyed by its project too (ccusage kept
    //    one row per worktree), so legacy project siblings count separately, as /api/sessions
    //    lists them.
    prepare(db, (b) => {
      const where = legacyWhere(b, userId, q);
      return `WITH nw AS (
          SELECT DISTINCT h.device_id, h.source, h.session_id, h.project_path ${newRows(b, userId, q, 'hour')}
        ),
        lg AS (SELECT DISTINCT s.device_id, s.source, s.session_id, s.project_path FROM sessions s WHERE ${where}),
        sess AS (
          SELECT DISTINCT device_id, source, session_id FROM nw
          UNION ALL
          SELECT device_id, source, session_id FROM lg
        ),
        proj AS (SELECT * FROM nw UNION ALL SELECT * FROM lg)
        SELECT 'total' AS kind, '' AS key, COUNT(*) AS n FROM sess
        UNION ALL SELECT 'source', source, COUNT(*) FROM sess GROUP BY source
        UNION ALL SELECT 'device', device_id, COUNT(*) FROM sess GROUP BY device_id
        UNION ALL SELECT 'project', project_path, COUNT(*) FROM proj GROUP BY project_path`;
    }),
    // 4. Device labels.
    prepare(db, (b) => `SELECT id, label FROM devices WHERE user_id = ${b.add(userId)}`),
    // 5. The series from new data, by local day or UTC hour.
    prepare(db, (b) => {
      const period = q.resolution === 'hour' ? 'h.hour' : `strftime('%Y-%m-%d', h.hour || ':00:00', ${b.add(tzModifier)})`;
      return `SELECT ${period} AS period, h.source, h.model, h.speed, ${tierClass(b, thresholds)} AS tier, ${NEW_SUMS}
        ${newRows(b, userId, q, 'hour')}
        GROUP BY 1, 2, 3, 4, 5`;
    }),
  ];
  if (q.resolution === 'day') {
    // 6. Per (UTC day, device, source): new data over whole days in range, and usage_daily.
    statements.push(
      prepare(db, (b) => {
        const where = [`d.user_id = ${b.add(userId)}`];
        if (q.from !== undefined) where.push(`d.day >= substr(${b.add(q.from)}, 1, 10)`);
        if (q.to !== undefined) where.push(`d.day <= substr(${b.add(q.to)}, 1, 10)`);
        where.push(...inList(b, 'd.device_id', q.devices), ...inList(b, 'd.source', q.sources));
        return `SELECT 'new' AS kind, substr(h.hour, 1, 10) AS day, h.device_id AS deviceId, h.source, h.model, h.speed,
            ${tierClass(b, thresholds)} AS tier, ${NEW_SUMS}, 0 AS tokens
          ${newRows(b, userId, q, 'utcDay')}
          GROUP BY 2, 3, 4, 5, 6, 7
          UNION ALL
          SELECT 'daily', d.day, d.device_id, d.source, '', '', 0, 0, 0, 0, 0, 0, 0, d.total_cost, d.total_tokens
          FROM usage_daily d WHERE ${where.join(' AND ')}`;
      }),
    );
  }

  const results = await db.batch(statements);
  const rows = <T>(i: number) => (results[i]?.results ?? []) as T[];

  // Totals, providers and models.
  const totals: UsageTotals = {
    sessions: 0,
    processed: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
    premiumUsd: 0,
    unpricedTokenShare: 0,
    costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
    costBySpeed: { standard: 0, fast: 0, ultrafast: 0 },
  };
  let unpricedTokens = 0;
  const providers = new Tally();
  const models = new Tally();
  for (const row of rows<GroupRow>(0)) {
    const p = price(rates, row);
    totals.processed += p.tokens;
    totals.input += p.t.input;
    totals.cacheRead += p.t.cacheRead;
    totals.cacheWrite += p.t.cacheWrite5m + p.t.cacheWrite1h;
    totals.output += p.t.output;
    totals.costUsd += p.costUsd;
    totals.cacheSavingsUsd += p.cacheSavingsUsd;
    totals.premiumUsd += p.premiumUsd;
    for (const k of ['input', 'cacheRead', 'cacheWrite', 'output', 'other'] as const) totals.costByType[k] += p.byType[k];
    totals.costBySpeed[p.speed] += p.costUsd;
    if (!p.priced) unpricedTokens += p.tokens;
    providers.add(row.key, p);
    models.add(join(row.model, row.key), p);
  }
  totals.unpricedTokenShare = totals.processed > 0 ? unpricedTokens / totals.processed : 0;

  const projects = new Tally();
  for (const row of rows<GroupRow>(1)) projects.add(row.key, price(rates, row));
  const devices = new Tally();
  for (const row of rows<GroupRow>(2)) devices.add(row.key, price(rates, row));

  const sessions = new Map<string, number>();
  for (const r of rows<SessionCountRow>(3)) {
    if (r.kind === 'total') totals.sessions = r.n;
    else sessions.set(join(r.kind, r.key), r.n);
  }
  const sessionsOf = (kind: SessionCountRow['kind'], key: string) => sessions.get(join(kind, key)) ?? 0;
  const labels = new Map(rows<{ id: string; label: string }>(4).map((r) => [r.id, r.label]));

  // Series: new data, plus the legacy excess per (device, source, UTC day).
  const series = new Map<string, { period: string; source: string; tokens: number; costUsd: number }>();
  const addSeries = (period: string, source: string, tokens: number, costUsd: number) => {
    const key = join(period, source);
    const e = series.get(key) ?? { period, source, tokens: 0, costUsd: 0 };
    e.tokens += tokens;
    e.costUsd += costUsd;
    series.set(key, e);
  };
  for (const row of rows<SeriesRow>(5)) {
    const p = price(rates, row);
    addSeries(row.period, row.source, p.tokens, p.costUsd);
  }
  if (q.resolution === 'day') {
    const days = new Map<string, { day: string; source: string; newTokens: number; newCost: number; legacyTokens: number; legacyCost: number }>();
    for (const row of rows<ExcessRow>(6)) {
      const key = join(row.day, row.deviceId, row.source);
      const e = days.get(key) ?? { day: row.day, source: row.source, newTokens: 0, newCost: 0, legacyTokens: 0, legacyCost: 0 };
      if (row.kind === 'daily') {
        e.legacyTokens += row.tokens;
        e.legacyCost += row.cost ?? 0;
      } else {
        const p = price(rates, row);
        e.newTokens += p.tokens;
        e.newCost += p.costUsd;
      }
      days.set(key, e);
    }
    for (const e of days.values()) {
      const tokens = Math.max(0, e.legacyTokens - e.newTokens);
      const cost = Math.max(0, e.legacyCost - e.newCost);
      if (tokens > 0 || cost > 0) addSeries(e.day, e.source, tokens, cost);
    }
  }

  const split = (key: string) => key.split('\u0000') as [string, string];
  return {
    resolution: q.resolution,
    totals,
    providers: [...providers.entries]
      .map(([source, e]) => ({ source, sessions: sessionsOf('source', source), tokens: e.tokens, costUsd: e.costUsd }))
      .sort(byCostDesc),
    series: [...series.values()].sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : a.source < b.source ? -1 : 1)),
    models: [...models.entries]
      .map(([key, e]) => {
        const [model, source] = split(key);
        return { model, source, tokens: e.tokens, costUsd: e.priced ? e.costUsd : null };
      })
      .sort(byCostDesc),
    projects: [...projects.entries]
      .map(([projectPath, e]) => ({ projectPath, sessions: sessionsOf('project', projectPath), tokens: e.tokens, costUsd: e.costUsd }))
      .sort(byCostDesc),
    devices: [...devices.entries]
      .map(([deviceId, e]) => ({
        deviceId,
        label: labels.get(deviceId) ?? deviceId,
        sessions: sessionsOf('device', deviceId),
        tokens: e.tokens,
        costUsd: e.costUsd,
      }))
      .sort(byCostDesc),
  };
}
