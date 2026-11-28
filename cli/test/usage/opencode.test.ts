import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { opencodeDbPath } from '../../src/usage/files.js';
import { loadSqlite, openOpenCodeDb, type OpenCodeDb, type SqliteModule } from '../../src/usage/opencode.js';
import {
  createOldDb,
  createV2Db,
  insertV2Message,
  oldAssistant,
  openWritable,
  v2Assistant,
  type V2Message,
  type V2Session,
} from '../opencode-fixture.js';

let dir: string;
let dbPath: string;
let sqlite: SqliteModule;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-opencode-'));
  dbPath = join(dir, 'opencode.db');
  const mod = loadSqlite();
  if (!mod) throw new Error('node:sqlite missing');
  sqlite = mod;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const T0 = 1792744530426;
const TOKENS = { input: 8560, output: 71, reasoning: 5, cache: { read: 10, write: 2 } };

function msg(sessionId: string, id: string, seq: number, type: string, data: unknown, timeUpdated = T0 + seq): V2Message {
  return { id, sessionId, type, seq, timeCreated: T0 + seq, timeUpdated, data };
}
const asst = (sessionId: string, id: string, seq: number, extra: Parameters<typeof v2Assistant>[0] = {}): V2Message =>
  msg(sessionId, id, seq, 'assistant', v2Assistant({ tokens: TOKENS, created: T0 + seq, ...extra }));

function withDb<T>(fn: (db: OpenCodeDb) => T): T {
  const db = openOpenCodeDb(dbPath, sqlite);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const sessions = () => withDb((db) => db.sessions());
const records = (id: string) => withDb((db) => db.records(id));
const sig = (id: string) => sessions().find((s) => s.id === id)?.signature;

const basicSessions: V2Session[] = [
  { id: 'ses_a', directory: '/w/a', timeUpdated: T0 },
  { id: 'ses_b', directory: '/w/b', timeUpdated: T0 },
];
const basicMessages: V2Message[] = [
  asst('ses_a', 'msg_a1', 1),
  msg('ses_a', 'msg_a2', 2, 'user', { role: 'user' }),
  msg('ses_a', 'msg_a3', 3, 'idle', {}),
  asst('ses_a', 'msg_a4', 4, { model: 'gpt-y', tokens: { input: 1, output: 2 } }),
  asst('ses_b', 'msg_b1', 1),
];

describe('openOpenCodeDb (v2)', () => {
  beforeEach(() => createV2Db(dbPath, basicSessions, basicMessages));

  it('reads assistant rows as records', () => {
    const rs = records('ses_a');
    expect(rs).toHaveLength(2);
    expect(rs[0]).toEqual({
      source: 'opencode',
      timestampMs: T0 + 1,
      sessionId: 'ses_a',
      model: 'gpt-x',
      speed: 'standard',
      cwd: '/w/a',
      tokens: { input: 8560, cacheRead: 10, cacheWrite5m: 2, cacheWrite1h: 0, output: 76, reasoning: 5 },
      requests: 1,
      dedupeKey: null,
    });
    expect(rs[1]?.model).toBe('gpt-y');
    expect(records('ses_missing')).toEqual([]);
  });

  it('lists every session with its directory and a signature', () => {
    const ss = sessions();
    expect(ss.map((s) => [s.id, s.cwd, s.signature.size, s.signature.offset])).toEqual([
      ['ses_a', '/w/a', 2, 0],
      ['ses_b', '/w/b', 1, 0],
    ]);
    expect(ss[0]?.signature.mtimeMs).toBe(T0 + 4);
    expect(ss[0]?.signature.head).toMatch(/^[0-9a-f]{16}$/);
  });

  it('lists a session without assistant rows with count 0', () => {
    rmSync(dbPath);
    createV2Db(dbPath, [{ id: 'ses_e', directory: '/w/e', timeUpdated: T0 + 99 }], [msg('ses_e', 'u', 1, 'user', {})]);
    expect(sessions()).toEqual([
      {
        id: 'ses_e',
        cwd: '/w/e',
        signature: { size: 0, mtimeMs: T0 + 99, offset: 0, head: expect.stringMatching(/^[0-9a-f]{16}$/) },
        cutoff: null,
        fork: null,
      },
    ]);
  });

  it('keeps the signature when nothing changed', () => {
    expect(sessions()).toEqual(sessions());
  });

  it('changes only the touched session when an assistant row is added', () => {
    const before = sessions();
    const db = openWritable(dbPath);
    insertV2Message(db, asst('ses_a', 'msg_a5', 5));
    db.close();
    const after = sessions();
    expect(after[0]?.signature).not.toEqual(before[0]?.signature);
    expect(after[0]?.signature.size).toBe(3);
    expect(after[1]?.signature).toEqual(before[1]?.signature);
  });

  it("changes when an existing row's time_updated increases", () => {
    const before = sig('ses_a');
    const db = openWritable(dbPath);
    db.prepare('UPDATE session_message SET time_updated = ? WHERE id = ?').run(T0 + 1000, 'msg_a1');
    db.close();
    const after = sig('ses_a');
    expect(after).not.toEqual(before);
    expect(after?.mtimeMs).toBe(T0 + 1000);
  });
});

describe('forks', () => {
  const parent: V2Message[] = [
    asst('ses_p', 'p3', 3),
    msg('ses_p', 'p5', 5, 'user', {}),
    asst('ses_p', 'p7', 7),
    asst('ses_p', 'p9', 9),
  ];
  const fork = (boundary: string | null, parentId = 'ses_p'): V2Session => ({
    id: 'ses_f',
    directory: '/w/f',
    timeUpdated: T0,
    forkSessionId: parentId,
    forkBoundary: boundary,
  });
  const forkRows: V2Message[] = [asst('ses_f', 'f3', 3), asst('ses_f', 'f7', 7), asst('ses_f', 'f12', 12)];
  const seqs = () => records('ses_f').map((r) => r.timestampMs - T0);

  it('through: skips copies up to the boundary seq', () => {
    createV2Db(
      dbPath,
      [{ id: 'ses_p', directory: '/w/p', timeUpdated: T0 }, fork(JSON.stringify({ type: 'through', messageID: 'p7' }))],
      [...parent, ...forkRows],
    );
    expect(seqs()).toEqual([12]);
    expect(sig('ses_f')?.size).toBe(1);
    expect(records('ses_p')).toHaveLength(3);
  });

  it("before: cutoff is the parent's highest seq below the boundary", () => {
    createV2Db(
      dbPath,
      [{ id: 'ses_p', directory: '/w/p', timeUpdated: T0 }, fork(JSON.stringify({ type: 'before', messageID: 'p9' }))],
      [...parent, ...forkRows, asst('ses_f', 'f8', 8)],
    );
    expect(seqs()).toEqual([8, 12]);
  });

  it('before: counts parent rows of every type below the boundary', () => {
    createV2Db(
      dbPath,
      [{ id: 'ses_p', directory: '/w/p', timeUpdated: T0 }, fork(JSON.stringify({ type: 'before', messageID: 'p9' }))],
      [...parent, msg('ses_p', 'p8', 8, 'user', {}), ...forkRows, asst('ses_f', 'f8', 8)],
    );
    expect(seqs()).toEqual([12]);
  });

  it('an unresolvable boundary counts every fork row', () => {
    createV2Db(dbPath, [fork(JSON.stringify({ type: 'through', messageID: 'p7' }), 'ses_gone')], forkRows);
    expect(seqs()).toEqual([3, 7, 12]);
    rmSync(dbPath);
    createV2Db(
      dbPath,
      [{ id: 'ses_p', directory: '/w/p', timeUpdated: T0 }, fork('not json')],
      [...parent, ...forkRows],
    );
    expect(seqs()).toEqual([3, 7, 12]);
  });

  describe('I1: a known cutoff', () => {
    const through = (messageID: string) => JSON.stringify({ type: 'through', messageID });
    const withParent = (boundary: string) =>
      createV2Db(dbPath, [{ id: 'ses_p', directory: '/w/p', timeUpdated: T0 }, fork(boundary)], [...parent, ...forkRows]);
    const fork_ = (known?: Map<string, { boundary: string; cutoff: number }>) =>
      withDb((db) => db.sessions(known)).find((s) => s.id === 'ses_f')!;

    it('reports the fork it resolved, and the sessions without one have none', () => {
      withParent(through('p7'));
      expect(fork_()).toMatchObject({ cutoff: 7, fork: { boundary: through('p7'), cutoff: 7 } });
      expect(withDb((db) => db.sessions()).find((s) => s.id === 'ses_p')).toMatchObject({ cutoff: null, fork: null });
    });

    it('uses the known cutoff for the same boundary once it is unresolvable', () => {
      withParent(through('p7'));
      const resolved = fork_();
      const db = openWritable(dbPath);
      db.prepare('DELETE FROM session_message WHERE session_id = ?').run('ses_p');
      db.prepare('DELETE FROM session_v2 WHERE id = ?').run('ses_p');
      db.close();
      expect(fork_()).toMatchObject({ cutoff: null, fork: null });
      const known = new Map([['ses_f', resolved.fork!]]);
      const s = fork_(known);
      expect(s).toEqual(resolved);
      expect(withDb((d) => d.records('ses_f', s.cutoff)).map((r) => r.timestampMs - T0)).toEqual([12]);
      // A known cutoff for another boundary doesn't apply.
      expect(fork_(new Map([['ses_f', { boundary: through('p9'), cutoff: 9 }]]))).toMatchObject({ cutoff: null, fork: null });
    });

    it('a new boundary that resolves replaces the known one', () => {
      withParent(through('p9'));
      expect(fork_(new Map([['ses_f', { boundary: through('p7'), cutoff: 7 }]]))).toMatchObject({
        cutoff: 9,
        fork: { boundary: through('p9'), cutoff: 9 },
      });
    });

    it('records applies the cutoff it is given', () => {
      withParent(through('p7'));
      expect(withDb((db) => db.records('ses_f', null)).map((r) => r.timestampMs - T0)).toEqual([3, 7, 12]);
      expect(withDb((db) => db.records('ses_f', 3)).map((r) => r.timestampMs - T0)).toEqual([7, 12]);
    });
  });

  it('includes the cutoff in the signature', () => {
    createV2Db(
      dbPath,
      [{ id: 'ses_p', directory: '/w/p', timeUpdated: T0 }, fork(JSON.stringify({ type: 'through', messageID: 'p7' }))],
      [...parent, ...forkRows],
    );
    const before = sig('ses_f');
    const db = openWritable(dbPath);
    db.prepare('UPDATE session_v2 SET fork_boundary = ? WHERE id = ?').run(
      JSON.stringify({ type: 'through', messageID: 'p9' }),
      'ses_f',
    );
    db.close();
    expect(sig('ses_f')?.head).not.toBe(before?.head);
  });
});

describe('skipped rows', () => {
  it('skips claude-agent, all-zero, model-less and unparseable rows', () => {
    createV2Db(
      dbPath,
      [{ id: 'ses_a', directory: '/w', timeUpdated: T0 }],
      [
        asst('ses_a', 'm1', 1, { providerID: 'claude-agent' }),
        asst('ses_a', 'm2', 2, { tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
        msg('ses_a', 'm3', 3, 'assistant', { tokens: TOKENS, time: { created: T0 } }),
        msg('ses_a', 'm4', 4, 'assistant', '{not json'),
        asst('ses_a', 'm5', 5, { tokens: { input: -5, output: Number.NaN, cache: { read: 0, write: 1 } } }),
        msg('ses_a', 'm6', 6, 'assistant', { ...(v2Assistant({ tokens: TOKENS }) as object), time: {} }),
      ],
    );
    const rs = records('ses_a');
    expect(rs.map((r) => r.tokens)).toEqual([
      { input: 0, cacheRead: 0, cacheWrite5m: 1, cacheWrite1h: 0, output: 0, reasoning: 0 },
      { input: 8560, cacheRead: 10, cacheWrite5m: 2, cacheWrite1h: 0, output: 76, reasoning: 5 },
    ]);
    // No data.time.created: the row's time_created.
    expect(rs[1]?.timestampMs).toBe(T0 + 6);
  });
});

describe('old layout', () => {
  const oldRows = [
    { id: 'm1', sessionId: 'ses_a', timeCreated: T0 + 1, timeUpdated: T0 + 1, data: oldAssistant({ cwd: '/w/a', created: T0 + 1, tokens: TOKENS }) },
    { id: 'm2', sessionId: 'ses_a', timeCreated: T0 + 2, timeUpdated: T0 + 2, data: { role: 'user' } },
    {
      id: 'm3',
      sessionId: 'ses_a',
      timeCreated: T0 + 4,
      timeUpdated: T0 + 4,
      data: oldAssistant({ cwd: '/w/a', model: 'gpt-y', created: T0 + 4, tokens: { input: 1, output: 2 } }),
    },
    { id: 'm4', sessionId: 'ses_a', timeCreated: T0 + 5, timeUpdated: T0 + 5, data: oldAssistant({ providerID: 'claude-agent', tokens: TOKENS }) },
    { id: 'm5', sessionId: 'ses_b', timeCreated: T0 + 1, timeUpdated: T0 + 1, data: oldAssistant({ cwd: '/w/b', created: T0 + 1, tokens: TOKENS }) },
  ];

  it('produces the same records as v2 for equivalent data', () => {
    createOldDb(dbPath, oldRows);
    const old = records('ses_a');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    createV2Db(dbPath, basicSessions, basicMessages);
    expect(old).toEqual(records('ses_a'));
  });

  it('lists distinct sessions with signatures over all their messages', () => {
    createOldDb(dbPath, oldRows, { sessions: [{ id: 'ses_a', directory: '/w/a' }] });
    const ss = sessions();
    expect(ss.map((s) => [s.id, s.cwd, s.signature.size, s.signature.mtimeMs])).toEqual([
      ['ses_a', '/w/a', 4, T0 + 5],
      ['ses_b', '', 1, T0 + 1],
    ]);
    expect(sessions()).toEqual(ss);
  });

  it('I4: lists a session row without messages with count 0, alongside message-only sessions', () => {
    createOldDb(dbPath, oldRows, {
      sessions: [
        { id: 'ses_a', directory: '/w/a' },
        { id: 'ses_e', directory: '/w/e' },
      ],
    });
    expect(sessions().map((s) => [s.id, s.cwd, s.signature.size])).toEqual([
      ['ses_a', '/w/a', 4],
      ['ses_b', '', 1],
      ['ses_e', '/w/e', 0],
    ]);
    expect(records('ses_e')).toEqual([]);
  });

  it('falls back to time_created when time_updated is absent', () => {
    createOldDb(dbPath, oldRows, { withTimeUpdated: false });
    expect(sig('ses_a')?.mtimeMs).toBe(T0 + 5);
    expect(records('ses_a')).toHaveLength(2);
  });

  it('changes the signature when a row is updated in place without time_updated', () => {
    createOldDb(dbPath, oldRows, { withTimeUpdated: false });
    const before = sig('ses_a');
    const db = openWritable(dbPath);
    db.prepare('UPDATE message SET data = ? WHERE id = ?').run(
      JSON.stringify(oldAssistant({ cwd: '/w/a', model: 'gpt-y', created: T0 + 4, tokens: { input: 123456, output: 2 } })),
      'm3',
    );
    db.close();
    const after = sig('ses_a');
    expect(after?.head).not.toBe(before?.head);
    expect(records('ses_a')[1]?.tokens.input).toBe(123456);
  });

  it('skips an assistant message without data.time.created', () => {
    const data = oldAssistant({ cwd: '/w/a', tokens: TOKENS }) as Record<string, unknown>;
    createOldDb(dbPath, [{ id: 'm1', sessionId: 'ses_a', timeCreated: T0, timeUpdated: T0, data: { ...data, time: {} } }]);
    expect(records('ses_a')).toEqual([]);
    expect(sig('ses_a')).toMatchObject({ size: 1, mtimeMs: T0 });
  });
});

describe('opening', () => {
  it('reads committed rows while another connection holds a write transaction', () => {
    createV2Db(dbPath, basicSessions, basicMessages);
    const writer = openWritable(dbPath);
    try {
      writer.exec('BEGIN IMMEDIATE');
      insertV2Message(writer, asst('ses_a', 'msg_a9', 9));
      expect(sig('ses_a')?.size).toBe(2);
      expect(records('ses_a')).toHaveLength(2);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
  });

  it('C1: reads one snapshot, so a commit between listing and reading changes nothing', () => {
    createV2Db(dbPath, basicSessions, basicMessages);
    const db = openOpenCodeDb(dbPath, sqlite);
    try {
      const before = db.sessions();
      const other = openWritable(dbPath);
      try {
        other.prepare('DELETE FROM session_message WHERE session_id = ?').run('ses_a');
        other.prepare('DELETE FROM session_v2 WHERE id = ?').run('ses_a');
      } finally {
        other.close();
      }
      expect(db.records('ses_a')).toHaveLength(2);
      expect(db.sessions()).toEqual(before);
    } finally {
      db.close();
    }
    expect(sessions().map((s) => s.id)).toEqual(['ses_b']);
  });

  it('throws for a file that is not a database', () => {
    writeFileSync(dbPath, 'not a database');
    expect(() => openOpenCodeDb(dbPath, sqlite)).toThrow();
  });

  it('throws for a database with neither layout', () => {
    const db = openWritable(dbPath);
    db.exec('CREATE TABLE other (x)');
    db.close();
    expect(() => openOpenCodeDb(dbPath, sqlite)).toThrow(/layout/);
  });

  it('throws for a missing file', () => {
    expect(() => openOpenCodeDb(join(dir, 'nope.db'), sqlite)).toThrow();
  });
});

describe('loadSqlite', () => {
  it('returns node:sqlite and restores emitWarning', () => {
    const emit = process.emitWarning;
    const mod = loadSqlite();
    expect(typeof mod?.DatabaseSync).toBe('function');
    expect(process.emitWarning).toBe(emit);
  });
});

describe('opencodeDbPath', () => {
  const home = () => join(dir, 'home');
  const defaultDir = () => join(home(), '.local', 'share', 'opencode');
  const touch = (path: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '');
  };

  it('defaults to ~/.local/share/opencode/opencode.db', () => {
    touch(join(defaultDir(), 'opencode.db'));
    expect(opencodeDbPath({}, home())).toBe(join(defaultDir(), 'opencode.db'));
  });

  it('ignores a relative XDG_DATA_HOME', () => {
    touch(join(defaultDir(), 'opencode.db'));
    expect(opencodeDbPath({ XDG_DATA_HOME: 'rel' }, home())).toBe(join(defaultDir(), 'opencode.db'));
  });

  it('uses an absolute XDG_DATA_HOME', () => {
    const xdg = join(dir, 'xdg');
    touch(join(xdg, 'opencode', 'opencode.db'));
    expect(opencodeDbPath({ XDG_DATA_HOME: xdg }, home())).toBe(join(xdg, 'opencode', 'opencode.db'));
  });

  it('uses the first non-blank OPENCODE_DATA_DIR entry', () => {
    const data = join(dir, 'data');
    touch(join(data, 'opencode.db'));
    touch(join(defaultDir(), 'opencode.db'));
    expect(opencodeDbPath({ OPENCODE_DATA_DIR: ` ,${data},${defaultDir()}`, XDG_DATA_HOME: dir }, home())).toBe(
      join(data, 'opencode.db'),
    );
  });

  it('returns null for an empty OPENCODE_DATA_DIR', () => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    touch(join(defaultDir(), 'opencode.db'));
    expect(opencodeDbPath({ OPENCODE_DATA_DIR: empty }, home())).toBeNull();
  });

  it('returns null when the directory is missing or not a directory', () => {
    expect(opencodeDbPath({}, home())).toBeNull();
    const file = join(dir, 'file');
    writeFileSync(file, '');
    expect(opencodeDbPath({ OPENCODE_DATA_DIR: file }, home())).toBeNull();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'throws when the directory exists but cannot be listed',
    () => {
      mkdirSync(defaultDir(), { recursive: true });
      chmodSync(defaultDir(), 0o000);
      try {
        expect(() => opencodeDbPath({}, home())).toThrow(/EACCES/);
      } finally {
        chmodSync(defaultDir(), 0o755);
      }
    },
  );

  it('accepts only regular files, so a directory named like a database masks nothing', () => {
    mkdirSync(join(defaultDir(), 'opencode.db'), { recursive: true });
    mkdirSync(join(defaultDir(), 'opencode-alpha.db'));
    touch(join(defaultDir(), 'opencode-beta.db'));
    expect(opencodeDbPath({}, home())).toBe(join(defaultDir(), 'opencode-beta.db'));
    rmSync(join(defaultDir(), 'opencode-beta.db'));
    expect(opencodeDbPath({}, home())).toBeNull();
  });

  it('finds the first opencode-*.db when opencode.db is absent', () => {
    touch(join(defaultDir(), 'opencode-zeta.db'));
    touch(join(defaultDir(), 'opencode-beta.db'));
    touch(join(defaultDir(), 'other.db'));
    expect(opencodeDbPath({}, home())).toBe(join(defaultDir(), 'opencode-beta.db'));
  });
});
