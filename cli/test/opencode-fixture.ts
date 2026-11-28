import type { DatabaseSync } from 'node:sqlite';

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
    const ins = db.prepare(
      `INSERT INTO session_v2 (id, project_id, fork_session_id, fork_boundary, slug, directory, title,
        version, time_created, time_updated) VALUES (?, 'prj', ?, ?, 'slug', ?, 'title', '1', ?, ?)`,
    );
    for (const s of sessions) {
      ins.run(s.id, s.forkSessionId ?? null, s.forkBoundary ?? null, s.directory, s.timeUpdated, s.timeUpdated);
    }
    for (const m of messages) insertV2Message(db, m);
  } finally {
    db.close();
  }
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
