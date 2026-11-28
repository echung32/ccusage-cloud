import { createHash } from 'node:crypto';
import type { FileCursor } from './files.js';
import { isObject, tokenCount } from './parse-helpers.js';
import type { UsageRecord } from './types.js';

type SqlValue = string | number | null;
type Row = Record<string, unknown>;
type Statement = { all(...params: SqlValue[]): unknown[] };

/** The part of node:sqlite's `DatabaseSync` this module uses. */
export interface SqliteDb {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  close(): void;
}

export type SqliteModule = { DatabaseSync: new (path: string, opts: { readOnly: boolean }) => SqliteDb };

/** `process.getBuiltinModule('node:sqlite')` with its ExperimentalWarning suppressed; null when this Node lacks it. */
export function loadSqlite(): SqliteModule | null {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const opt = rest[0];
    const type =
      warning instanceof Error ? warning.name : typeof opt === 'string' ? opt : isObject(opt) ? opt['type'] : undefined;
    const message = typeof warning === 'string' ? warning : warning.message;
    if (type === 'ExperimentalWarning' && /sqlite/i.test(message)) return;
    (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const mod = process.getBuiltinModule?.('node:sqlite') as Partial<SqliteModule> | undefined;
    return typeof mod?.DatabaseSync === 'function' ? (mod as SqliteModule) : null;
  } catch {
    return null;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** A fork's boundary (its raw `fork_boundary`) and the cutoff it resolved to. */
export interface OpenCodeFork {
  boundary: string;
  cutoff: number;
}

export interface OpenCodeSession {
  id: string;
  cwd: string;
  signature: FileCursor;
  /** The fork cutoff this session's rows are read with (in the signature too); null: none. */
  cutoff: number | null;
  /** Where `cutoff` came from, to keep for when the boundary stops resolving; null without one. */
  fork: OpenCodeFork | null;
}

/**
 * One read of OpenCode's database. Every query between opening and `close()` runs in one read
 * transaction, so they all see the snapshot its first query fixed (WAL): a commit made meanwhile,
 * like a deleted session, shows up only in the next one.
 */
export interface OpenCodeDb {
  /**
   * Every session. A fork whose boundary resolves gets that cutoff. One whose boundary no longer
   * resolves (its parent or boundary message deleted) gets the `known` cutoff of that session when
   * it was resolved for the same boundary, else none.
   */
  sessions(known?: ReadonlyMap<string, OpenCodeFork>): OpenCodeSession[];
  /** A session's records, skipping rows at or below `cutoff`; omitted, the cutoff `sessions()` resolves. */
  records(sessionId: string, cutoff?: number | null): UsageRecord[];
  /** Ends the read transaction and closes the connection. */
  close(): void;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const rows = (stmt: Statement, ...params: SqlValue[]): Row[] => stmt.all(...params) as Row[];

/**
 * `count` rows, newest change `mtimeMs`, highest seq `maxSeq`, fork cutoff `cutoff`; the old
 * layout adds `dataLength`, the total length of its rows' `data`.
 */
function signature(
  count: number,
  mtimeMs: number,
  maxSeq: number | null,
  cutoff: number | null,
  dataLength?: number,
): FileCursor {
  const extra = dataLength === undefined ? '' : `:${dataLength}`;
  const head = createHash('sha256')
    .update(`${count}:${mtimeMs}:${maxSeq ?? ''}:${cutoff ?? ''}${extra}`)
    .digest('hex')
    .slice(0, 16);
  return { size: count, mtimeMs, offset: 0, head };
}

interface RowContext {
  layout: 'v2' | 'old';
  sessionId: string;
  /** The session's directory ('' if unknown). */
  cwd: string;
  /** The row's `time_created`, used when `data.time.created` is missing (v2 only; old: null). */
  timeCreated: number | null;
}

/** One assistant row's `data` as a record; null for a row that carries no countable usage. */
function parseRow(raw: unknown, ctx: RowContext): UsageRecord | null {
  if (typeof raw !== 'string') return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  let model: unknown;
  let providerID: unknown;
  let cwd = ctx.cwd;
  if (ctx.layout === 'v2') {
    const m = data['model'];
    if (isObject(m)) {
      model = m['id'];
      providerID = m['providerID'];
    }
  } else {
    if (data['role'] !== 'assistant') return null;
    model = data['modelID'];
    providerID = data['providerID'];
    const path = data['path'];
    cwd = (isObject(path) ? str(path['cwd']) : null) ?? ctx.cwd;
  }
  // Claude Code's own logs already count these.
  if (providerID === 'claude-agent') return null;
  if (typeof model !== 'string' || model === '') return null;

  const t = isObject(data['tokens']) ? data['tokens'] : {};
  const cache = isObject(t['cache']) ? t['cache'] : {};
  const input = tokenCount(t['input']);
  const reasoning = tokenCount(t['reasoning']);
  // OpenCode reports reasoning apart from output; it is billed as output.
  const output = tokenCount(t['output']) + reasoning;
  const cacheRead = tokenCount(cache['read']);
  const cacheWrite = tokenCount(cache['write']);
  if (input + output + cacheRead + cacheWrite === 0) return null;

  const time = data['time'];
  const timestampMs = (isObject(time) ? num(time['created']) : null) ?? ctx.timeCreated;
  if (timestampMs === null) return null;

  return {
    source: 'opencode',
    timestampMs,
    sessionId: ctx.sessionId,
    model,
    speed: 'standard',
    cwd,
    tokens: { input, cacheRead, cacheWrite5m: cacheWrite, cacheWrite1h: 0, output, reasoning },
    requests: 1,
    dedupeKey: null,
  };
}

function openV2(db: SqliteDb): Omit<OpenCodeDb, 'close'> {
  const cols = 'id, directory, fork_session_id, fork_boundary, time_updated';
  const listSessions = db.prepare(`SELECT ${cols} FROM session_v2 ORDER BY id`);
  const getSession = db.prepare(`SELECT ${cols} FROM session_v2 WHERE id = ?`);
  const boundarySeq = db.prepare('SELECT seq FROM session_message WHERE id = ? AND session_id = ?');
  const seqBefore = db.prepare('SELECT MAX(seq) AS seq FROM session_message WHERE session_id = ? AND seq < ?');
  const assistant = "FROM session_message WHERE session_id = ? AND type = 'assistant'";
  const stats = 'SELECT COUNT(*) AS n, MAX(time_updated) AS t, MAX(seq) AS s';
  const statsAll = db.prepare(`${stats} ${assistant}`);
  const statsAfter = db.prepare(`${stats} ${assistant} AND seq > ?`);
  const dataAll = db.prepare(`SELECT data, time_created ${assistant} ORDER BY seq, id`);
  const dataAfter = db.prepare(`SELECT data, time_created ${assistant} AND seq > ? ORDER BY seq, id`);

  /**
   * The highest seq a fork copied from its source (ccusage's forks.rs): the boundary message's
   * seq for `through`, the source's highest seq below it for `before` (seqs can be sparse).
   * Null when the session isn't a fork or its boundary can't be resolved.
   */
  const cutoffOf = (s: Row): number | null => {
    const parent = str(s['fork_session_id']);
    const raw = str(s['fork_boundary']);
    if (!parent || raw === null) return null;
    let boundary: unknown;
    try {
      boundary = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isObject(boundary)) return null;
    const messageId = str(boundary['messageID']);
    if (messageId === null) return null;
    const seq = num(rows(boundarySeq, messageId, parent)[0]?.['seq']);
    if (seq === null) return null;
    if (boundary['type'] === 'through') return seq;
    if (boundary['type'] === 'before') return num(rows(seqBefore, parent, seq)[0]?.['seq']);
    return null;
  };

  /** The resolved fork, else the known one for the same boundary, else none. */
  const forkOf = (s: Row, known: OpenCodeFork | undefined): OpenCodeFork | null => {
    const boundary = str(s['fork_boundary']);
    if (boundary === null) return null;
    const cutoff = cutoffOf(s);
    if (cutoff !== null) return { boundary, cutoff };
    return known?.boundary === boundary ? known : null;
  };

  return {
    sessions(known) {
      return rows(listSessions).flatMap((s) => {
        const id = str(s['id']);
        if (id === null) return [];
        const fork = forkOf(s, known?.get(id));
        const cutoff = fork?.cutoff ?? null;
        const st = (cutoff === null ? rows(statsAll, id) : rows(statsAfter, id, cutoff))[0] ?? {};
        const mtimeMs = Math.max(num(s['time_updated']) ?? 0, num(st['t']) ?? 0);
        const sig = signature(num(st['n']) ?? 0, mtimeMs, num(st['s']), cutoff);
        return [{ id, cwd: str(s['directory']) ?? '', signature: sig, cutoff, fork }];
      });
    },
    records(sessionId, given) {
      const s = rows(getSession, sessionId)[0];
      if (!s) return [];
      const cutoff = given === undefined ? cutoffOf(s) : given;
      const cwd = str(s['directory']) ?? '';
      const found = cutoff === null ? rows(dataAll, sessionId) : rows(dataAfter, sessionId, cutoff);
      return found.flatMap((r) => {
        const rec = parseRow(r['data'], { layout: 'v2', sessionId, cwd, timeCreated: num(r['time_created']) });
        return rec ? [rec] : [];
      });
    },
  };
}

function openOld(db: SqliteDb, tables: Set<string>): Omit<OpenCodeDb, 'close'> {
  const columns = (table: string) =>
    new Set(rows(db.prepare('SELECT name FROM pragma_table_info(?)'), table).map((r) => str(r['name'])));
  const msgCols = columns('message');
  const created = msgCols.has('time_created') ? 'time_created' : 'NULL';
  const changed = msgCols.has('time_updated')
    ? created === 'NULL'
      ? 'time_updated'
      : 'COALESCE(time_updated, time_created)'
    : created;
  const listSessions = db.prepare(
    // An in-place token update may change no time column (none exists without time_updated), so
    // the rows' total data length is part of the signature too.
    `SELECT session_id AS id, COUNT(*) AS n, MAX(${changed}) AS t, SUM(LENGTH(data)) AS len FROM message
     WHERE session_id IS NOT NULL GROUP BY session_id ORDER BY session_id`,
  );
  const messages = db.prepare(`SELECT data FROM message WHERE session_id = ? ORDER BY ${created}, id`);
  const sessionCols = tables.has('session') ? columns('session') : new Set<string | null>();
  const hasDirectory = sessionCols.has('id') && sessionCols.has('directory');
  const listSessionRows = sessionCols.has('id')
    ? db.prepare(`SELECT id${hasDirectory ? ', directory' : ''} FROM session WHERE id IS NOT NULL`)
    : null;
  const getDir = hasDirectory ? db.prepare('SELECT directory FROM session WHERE id = ?') : null;

  return {
    sessions() {
      const dirs = new Map<string, string>();
      for (const r of listSessionRows ? rows(listSessionRows) : []) {
        const id = str(r['id']);
        if (id !== null) dirs.set(id, str(r['directory']) ?? '');
      }
      const stats = new Map<string, Row>();
      for (const s of rows(listSessions)) {
        const id = str(s['id']);
        if (id !== null) stats.set(id, s);
      }
      // A session row without messages is an emptied session, not a gone one: count 0.
      const ids = [...new Set([...dirs.keys(), ...stats.keys()])].sort();
      return ids.map((id) => {
        const s = stats.get(id) ?? {};
        // No seq in this layout: every message counts, with no fork cutoff.
        const sig = signature(num(s['n']) ?? 0, num(s['t']) ?? 0, null, null, num(s['len']) ?? 0);
        return { id, cwd: dirs.get(id) ?? '', signature: sig, cutoff: null, fork: null };
      });
    },
    records(sessionId) {
      const cwd = (getDir ? str(rows(getDir, sessionId)[0]?.['directory']) : null) ?? '';
      return rows(messages, sessionId).flatMap((r) => {
        // Old records take their time from `data.time.created` only.
        const rec = parseRow(r['data'], { layout: 'old', sessionId, cwd, timeCreated: null });
        return rec ? [rec] : [];
      });
    },
  };
}

/** Throws if the file can't be opened or has neither known layout. */
export function openOpenCodeDb(path: string, sqlite: SqliteModule): OpenCodeDb {
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  const close = () => {
    try {
      // A read transaction has nothing to commit.
      db.exec('ROLLBACK');
    } catch {
      // None was open (BEGIN failed); closing ends any that was.
    } finally {
      db.close();
    }
  };
  try {
    // Deferred: the first SELECT (the table listing below) fixes the snapshot.
    db.exec('BEGIN');
    const tables = new Set(
      rows(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r['name'])),
    );
    let reader: Omit<OpenCodeDb, 'close'>;
    if (tables.has('session_message')) reader = openV2(db);
    else if (tables.has('message')) reader = openOld(db, tables);
    else throw new Error(`${path}: neither known OpenCode layout (no session_message or message table)`);
    return { ...reader, close };
  } catch (err) {
    close();
    throw err;
  }
}
