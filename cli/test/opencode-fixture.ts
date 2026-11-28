import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { loadSqlite, type SqliteDb, type SqliteModule } from '../src/usage/opencode.js';

/** node:sqlite, loaded at runtime so vitest never resolves it (as the CLI does). */
function sqlite(): typeof import('node:sqlite') {
  const mod = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (!mod) throw new Error('node:sqlite is unavailable on this Node');
  return mod;
}

/** A writable connection to a fixture database; the caller closes it. */
export function openWritable(path: string): DatabaseSync {
  return new (sqlite().DatabaseSync)(path);
}

export interface Tokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

export interface V2Session {
  id: string;
  directory: string;
  timeUpdated: number;
  forkSessionId?: string | null;
  forkBoundary?: string | null;
}

export interface V2Message {
  id: string;
  sessionId: string;
  type: string;
  seq: number;
  timeCreated: number;
  timeUpdated: number;
  data: unknown;
}

/** An assistant row's `data`, shaped like OpenCode's v2 layout. */
export function v2Assistant(o: { model?: string; providerID?: string; created?: number; tokens?: Tokens }): unknown {
  return {
    time: { created: o.created ?? 1792744530426, completed: (o.created ?? 1792744530426) + 1000 },
    agent: 'build',
    model: { id: o.model ?? 'gpt-x', providerID: o.providerID ?? 'openai' },
    content: [],
    finish: 'stop',
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, ...o.tokens },
  };
}

/** Creates a v2-layout database (WAL) with the given rows. */
export function createV2Db(path: string, sessions: V2Session[], messages: V2Message[]): void {
  const db = openWritable(path);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(`CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT,
      slug TEXT, directory TEXT NOT NULL, title TEXT, version TEXT, time_created INTEGER,
      time_updated INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`);
    for (const s of sessions) insertV2Session(db, s);
    for (const m of messages) insertV2Message(db, m);
  } finally {
    db.close();
  }
}

export function insertV2Session(db: DatabaseSync, s: V2Session): void {
  db.prepare(
    `INSERT INTO session_v2 (id, project_id, fork_session_id, fork_boundary, slug, directory, title,
      version, time_created, time_updated) VALUES (?, 'prj', ?, ?, 'slug', ?, 'title', '1', ?, ?)`,
  ).run(s.id, s.forkSessionId ?? null, s.forkBoundary ?? null, s.directory, s.timeUpdated, s.timeUpdated);
}

export function insertV2Message(db: DatabaseSync, m: V2Message): void {
  db.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(m.id, m.sessionId, m.type, m.seq, m.timeCreated, m.timeUpdated, typeof m.data === 'string' ? m.data : JSON.stringify(m.data));
}

export interface OldMessage {
  id: string;
  sessionId: string;
  timeCreated: number;
  timeUpdated: number;
  data: unknown;
}

/** An assistant message's `data` in the old layout. */
export function oldAssistant(o: {
  model?: string;
  providerID?: string;
  cwd?: string;
  created?: number;
  tokens?: Tokens;
}): unknown {
  return {
    role: 'assistant',
    modelID: o.model ?? 'gpt-x',
    providerID: o.providerID ?? 'openai',
    path: { cwd: o.cwd ?? '/w', root: o.cwd ?? '/w' },
    time: { created: o.created ?? 1792744530426 },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, ...o.tokens },
  };
}

/**
 * Creates an old-layout database: `message` (optionally without `time_updated`) and, when
 * `sessions` is given, `session(id, directory)`.
 */
export function createOldDb(
  path: string,
  messages: OldMessage[],
  o: { sessions?: { id: string; directory: string }[]; withTimeUpdated?: boolean } = {},
): void {
  const withTimeUpdated = o.withTimeUpdated ?? true;
  const db = openWritable(path);
  try {
    db.exec(
      `CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER,
       ${withTimeUpdated ? 'time_updated INTEGER,' : ''} data TEXT)`,
    );
    if (o.sessions) {
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER)');
      const ins = db.prepare('INSERT INTO session (id, directory, time_updated) VALUES (?, ?, 0)');
      for (const s of o.sessions) ins.run(s.id, s.directory);
    }
    for (const m of messages) insertOldMessage(db, m, withTimeUpdated);
  } finally {
    db.close();
  }
}

export function insertOldMessage(db: DatabaseSync, m: OldMessage, withTimeUpdated = true): void {
  const data = typeof m.data === 'string' ? m.data : JSON.stringify(m.data);
  if (withTimeUpdated) {
    db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(
      m.id,
      m.sessionId,
      m.timeCreated,
      m.timeUpdated,
      data,
    );
  } else {
    db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)').run(
      m.id,
      m.sessionId,
      m.timeCreated,
      data,
    );
  }
}

/** The first reply's time in the fixture databases `writeOpenCodeDb` builds. */
export const OPENCODE_T0 = Date.parse('2026-10-08T11:05:00.000Z');

/** Reply `n` (from 1) of a fixture session: seq n, one minute apart, 1 input and 10 output tokens. */
function reply(sessionId: string, n: number): V2Message {
  const at = OPENCODE_T0 + (n - 1) * 60_000;
  return {
    id: `msg_${sessionId}_${n}`,
    sessionId,
    type: 'assistant',
    seq: n,
    timeCreated: at,
    timeUpdated: at,
    data: v2Assistant({ created: at, tokens: { input: 1, output: 10 } }),
  };
}

/**
 * Writes `opencode.db` (v2 layout) in `dir`, by default `<home>/.local/share/opencode` (where
 * `logEnv(home)` points OPENCODE_DATA_DIR), with `replies` assistant rows per session; returns its path.
 */
export function writeOpenCodeDb(
  home: string,
  sessions: Array<{ id: string; directory?: string; replies: number }>,
  dir = join(home, '.local', 'share', 'opencode'),
): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'opencode.db');
  createV2Db(
    path,
    sessions.map((s) => ({ id: s.id, directory: s.directory ?? '/w/repo', timeUpdated: OPENCODE_T0 })),
    sessions.flatMap((s) => Array.from({ length: s.replies }, (_, i) => reply(s.id, i + 1))),
  );
  return path;
}

/** Adds reply `n` to a session of a `writeOpenCodeDb` database. */
export function addOpenCodeReply(path: string, sessionId: string, n: number): void {
  const db = openWritable(path);
  try {
    insertV2Message(db, reply(sessionId, n));
  } finally {
    db.close();
  }
}

/** Adds a session with `replies` rows to a `writeOpenCodeDb` database. */
export function addOpenCodeSession(path: string, s: { id: string; directory?: string; replies: number }): void {
  const db = openWritable(path);
  try {
    insertV2Session(db, { id: s.id, directory: s.directory ?? '/w/repo', timeUpdated: OPENCODE_T0 });
    for (let n = 1; n <= s.replies; n++) insertV2Message(db, reply(s.id, n));
  } finally {
    db.close();
  }
}

/** Deletes a session and its rows from a `writeOpenCodeDb` database. */
export function deleteOpenCodeSession(path: string, sessionId: string): void {
  const db = openWritable(path);
  try {
    db.prepare('DELETE FROM session_message WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM session_v2 WHERE id = ?').run(sessionId);
  } finally {
    db.close();
  }
}

/**
 * The real node:sqlite, calling `before(sql)` just before each of the reader's queries runs, so a
 * test can commit from another connection mid-scan.
 */
export function interceptSqlite(before: (sql: string) => void): SqliteModule {
  const loaded = loadSqlite();
  if (!loaded) throw new Error('node:sqlite is unavailable on this Node');
  const real = loaded;
  return {
    DatabaseSync: class {
      private readonly db: SqliteDb;
      constructor(path: string, o: { readOnly: boolean }) {
        this.db = new real.DatabaseSync(path, o);
      }
      prepare(sql: string) {
        const stmt = this.db.prepare(sql);
        return {
          all: (...params: Array<string | number | null>) => {
            before(sql);
            return stmt.all(...params);
          },
        };
      }
      exec(sql: string) {
        this.db.exec(sql);
      }
      close() {
        this.db.close();
      }
    },
  };
}
