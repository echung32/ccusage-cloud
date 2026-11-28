import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redactPath } from '../../src/redact.js';
import { fileKeyOf, Ledger, TOMBSTONE_MS } from '../../src/usage/ledger.js';
import { piFileId, scanAll, type ScanOptions } from '../../src/usage/scan.js';
import { loadSqlite, type SqliteDb, type SqliteModule } from '../../src/usage/opencode.js';
import type { UsageBucket } from '../../src/usage/types.js';
import { addOpenCodeReply, addOpenCodeSession, deleteOpenCodeSession, writeOpenCodeDb } from '../opencode-fixture.js';
import { writePiFile } from '../usage-fixtures.js';

const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0;
const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;

let home: string;
let logs: string[];
let opts: ScanOptions;
let server: Map<string, UsageBucket[]>;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'usage-scan-'));
  logs = [];
  opts = { env: {}, home, redact: false, log: (m) => logs.push(m) };
  server = new Map();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** What the server does under R8: replace each posted file's rows wholesale. */
function upload(l: Ledger): number {
  const dirty = l.dirtyFiles();
  for (const f of dirty) server.set(f.fileKey, f.buckets);
  l.markClean(dirty.map((f) => f.fileKey));
  return dirty.length;
}

const sumOf = (buckets: UsageBucket[]) =>
  buckets.reduce(
    (acc, b) => ({ input: acc.input + b.tokens.input, output: acc.output + b.tokens.output, requests: acc.requests + b.requests }),
    { input: 0, output: 0, requests: 0 },
  );
const serverTotals = () => sumOf([...server.values()].flat());
/** Scan, upload, and return the server's totals. */
const sync = (l: Ledger, o: ScanOptions = opts) => {
  scanAll(l, o);
  upload(l);
  return serverTotals();
};
const sortedFiles = (l: Ledger) =>
  l.dirtyFiles().sort((a, b) => a.fileKey.localeCompare(b.fileKey)).map((f) => ({ ...f, buckets: [...f.buckets].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))) }));

const claudeLine = (id: string, output: number, at = '2026-07-24T10:05:00.000Z') =>
  JSON.stringify({
    type: 'assistant',
    timestamp: at,
    sessionId: 'sess-1',
    cwd: '/Users/x/repo',
    requestId: `req-${id}`,
    message: { id: `msg-${id}`, model: 'claude-x', usage: { input_tokens: 1, output_tokens: output } },
  });
const claudeDir = () => {
  const dir = join(home, '.claude', 'projects', '-Users-x-repo');
  mkdirSync(dir, { recursive: true });
  return dir;
};

const UUID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const STEM = `rollout-2026-07-24T10-00-00-${UUID}`;
const codexUsage = (input: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0,
  total_tokens: input + output,
});
const codexLines = (turns: number) => {
  const lines = [
    JSON.stringify({ timestamp: '2026-07-24T10:00:00.000Z', type: 'session_meta', payload: { id: UUID, cwd: '/w/repo' } }),
    JSON.stringify({ timestamp: '2026-07-24T10:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-x' } }),
  ];
  for (let i = 1; i <= turns; i++) {
    lines.push(
      JSON.stringify({
        timestamp: `2026-07-24T10:0${i}:00.000Z`,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: codexUsage(100, 10), total_token_usage: codexUsage(100 * i, 10 * i) },
        },
      }),
    );
  }
  return `${lines.join('\n')}\n`;
};
const sessionsDir = () => {
  const dir = join(home, '.codex', 'sessions', '2026', '07', '24');
  mkdirSync(dir, { recursive: true });
  return dir;
};
const setMtime = (path: string, ms: number) => utimesSync(path, new Date(ms), new Date(ms));

describe('scanAll', () => {
  it('counts a pending compacted file until re-read, and drops it once gone (R29)', () => {
    const f = join(claudeDir(), 'sess-1.jsonl');
    writeFileSync(f, `${claudeLine('a', 1)}\n`);
    setMtime(f, Date.parse('2026-01-01T00:00:00Z'));
    const l = new Ledger();
    scanAll(l, opts);
    upload(l);
    l.compactCold(Date.parse('2026-02-01T00:00:00Z'));
    l.markAllForRescan();
    expect(l.stats()).toMatchObject({ files: 1, buckets: 0, dirtyFiles: 1 });
    expect(l.dirtyFiles()).toEqual([]);
    unlinkSync(f);
    scanAll(l, opts);
    expect(l.stats()).toEqual({ files: 0, buckets: 0, dirtyFiles: 0 });
  });

  it('mid-write (Review Focus 1)', () => {
    const f = join(claudeDir(), 'sess-1.jsonl');
    const third = claudeLine('c', 300);
    writeFileSync(f, `${claudeLine('a', 1)}\n${claudeLine('b', 20)}\n${third.slice(0, 30)}`);
    const l = new Ledger();
    expect(scanAll(l, opts)).toEqual({ filesRead: 1, filesSkipped: 0, zstdSkipped: 0, malformedRecords: 0 });
    upload(l);
    expect(serverTotals()).toEqual({ input: 2, output: 21, requests: 2 });
    appendFileSync(f, `${third.slice(30)}\n`);
    expect(sync(l)).toEqual({ input: 3, output: 321, requests: 3 });
    expect(scanAll(l, opts).filesRead).toBe(0); // unchanged
    expect(l.stats().dirtyFiles).toBe(0);
    expect(server.get(fileKeyOf(f))![0]!.legacyIds).toEqual(['sess-1']);
  });

  it('a full rebuild reproduces identical per-file bucket sets', () => {
    const dir = claudeDir();
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, `${claudeLine('a', 5)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('a', 5)}\n${claudeLine('b', 7, '2026-07-24T11:00:00.000Z')}\n`);
    const rollout = join(sessionsDir(), `${STEM}.jsonl`);
    const all = codexLines(3).split('\n');
    writeFileSync(rollout, `${all.slice(0, 3).join('\n')}\n`);
    const l = new Ledger();
    scanAll(l, opts);
    appendFileSync(f, `${claudeLine('c', 9)}\n`);
    appendFileSync(rollout, `${all.slice(3, 5).join('\n')}\n`);
    scanAll(l, opts);
    const fresh = new Ledger();
    scanAll(fresh, opts);
    expect(sortedFiles(l)).toEqual(sortedFiles(fresh));
    expect(sortedFiles(fresh)).toHaveLength(3);
  });

  it('a deleted file is never reset: the server keeps its rows and nothing is dirty', () => {
    const dir = claudeDir();
    const gone = join(dir, 'sess-1.jsonl');
    const live = join(dir, 'sess-1-sidechain.jsonl');
    writeFileSync(gone, `${claudeLine('a', 5)}\n`);
    writeFileSync(live, `${claudeLine('b', 2)}\n`); // same bucket key, separate file rows
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 7, requests: 2 });
    unlinkSync(gone);
    expect(scanAll(l, opts)).toEqual({ filesRead: 0, filesSkipped: 0, zstdSkipped: 0, malformedRecords: 0 });
    expect(l.stats()).toEqual({ files: 1, buckets: 1, dirtyFiles: 0 });
    expect(l.file(gone)).toBeUndefined();
    // The live file appends to the same bucket key: the server total includes both files.
    appendFileSync(live, `${claudeLine('c', 30)}\n`);
    expect(sync(l)).toEqual({ input: 3, output: 37, requests: 3 });
  });

  it('C1: a bucket key reopened after its only file was deleted keeps the old usage', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    writeFileSync(a, `${claudeLine('a', 10)}\n`);
    const l = new Ledger();
    sync(l);
    unlinkSync(a);
    sync(l);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('b', 2)}\n`);
    expect(sync(l)).toEqual({ input: 2, output: 12, requests: 2 });
  });

  it('a deleted file that is still dirty waits until it has been uploaded', () => {
    const a = join(claudeDir(), 'a.jsonl');
    writeFileSync(a, `${claudeLine('a', 10)}\n`);
    const l = new Ledger();
    scanAll(l, opts);
    unlinkSync(a);
    scanAll(l, opts);
    expect(l.stats().dirtyFiles).toBe(1);
    expect(upload(l)).toBe(1);
    scanAll(l, opts);
    expect(l.stats()).toEqual({ files: 0, buckets: 0, dirtyFiles: 0 });
    expect(serverTotals()).toEqual({ input: 1, output: 10, requests: 1 });
  });

  it('C2: a deleted owner keeps a surviving copy suppressed for 45 days', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n${claudeLine('x', 2)}\n`);
    const now = Date.parse('2026-11-01T00:00:00Z');
    const l = new Ledger();
    expect(sync(l, { ...opts, now })).toEqual({ input: 2, output: 12, requests: 2 });
    unlinkSync(a);
    sync(l, { ...opts, now });
    // Rewritten with a new head, so it is re-read whole.
    writeFileSync(b, `\n${claudeLine('x', 2)}\n${claudeLine('k', 10)}\n`);
    expect(scanAll(l, { ...opts, now: now + TOMBSTONE_MS - 1 }).filesRead).toBeGreaterThan(0);
    upload(l);
    expect(serverTotals()).toEqual({ input: 2, output: 12, requests: 2 });
  });

  it('C3: rewriting an owner lets a sibling copy take over the request', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('k', 10)}\n${claudeLine('x', 2)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 12, requests: 2 });
    writeFileSync(a, `${claudeLine('y', 1)}\n`);
    expect(sync(l)).toEqual({ input: 3, output: 13, requests: 3 });
  });

  it('C2 (review 2): an owner deleted just before a redaction change keeps its copy suppressed', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('k', 10)}\n${claudeLine('x', 2)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 12, requests: 2 });
    unlinkSync(a);
    expect(sync(l, { ...opts, redact: true })).toEqual({ input: 2, output: 12, requests: 2 });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'C3 (review 2): a sibling unreadable during the owner rewrite is re-read once it is readable',
    () => {
      const dir = claudeDir();
      const a = join(dir, 'a.jsonl');
      const b = join(dir, 'b.jsonl');
      writeFileSync(a, `${claudeLine('k', 10)}\n`);
      writeFileSync(b, `${claudeLine('k', 10)}\n${claudeLine('x', 2)}\n`);
      const l = new Ledger();
      sync(l);
      writeFileSync(a, `${claudeLine('y', 1)}\n`);
      chmodSync(b, 0o000);
      try {
        sync(l);
        expect(l.file(b)!.needsFullRead).toBe(true);
      } finally {
        chmodSync(b, 0o644);
      }
      expect(sync(l)).toEqual({ input: 3, output: 13, requests: 3 });
      expect(l.file(b)!.needsFullRead).toBe(false);
    },
  );

  it('rebuild reorder (review 2): a later, lexically earlier copy never takes over on a rebuild', () => {
    const dir = claudeDir();
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('k', 10)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    writeFileSync(join(dir, 'a.jsonl'), `${claudeLine('k', 10)}\n`);
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(sync(l, { ...opts, redact: true })).toEqual({ input: 1, output: 10, requests: 1 });
    expect([...server.values()].flat().every((b) => /^[0-9a-f]{64}$/.test(b.projectPath))).toBe(true);
  });

  it('deleted pending (review 2): a redaction change keeps a deleted file’s unacknowledged usage', () => {
    const a = join(claudeDir(), 'a.jsonl');
    writeFileSync(a, `${claudeLine('a', 10)}\n`);
    const l = new Ledger();
    scanAll(l, opts); // not uploaded
    unlinkSync(a);
    scanAll(l, opts);
    expect(sync(l, { ...opts, redact: true })).toEqual({ input: 1, output: 10, requests: 1 });
    expect(server.get(fileKeyOf(a))![0]!.projectPath).toMatch(/^[0-9a-f]{64}$/);
    scanAll(l, { ...opts, redact: true });
    expect(l.file(a)).toBeUndefined(); // dropped once acknowledged
  });

  it('R12: a file whose usage disappears uploads an empty replacement', () => {
    const f = join(claudeDir(), 'a.jsonl');
    writeFileSync(f, `${claudeLine('a', 10)}\n`);
    const l = new Ledger();
    sync(l);
    writeFileSync(f, '{"type":"user"}\n');
    scanAll(l, opts);
    expect(l.dirtyFiles()).toEqual([{ fileKey: fileKeyOf(f), source: 'claude', buckets: [] }]);
    upload(l);
    expect(serverTotals()).toEqual({ input: 0, output: 0, requests: 0 });
    expect(l.stats().dirtyFiles).toBe(0);
  });

  it('R16: a compacted file that changes is re-read whole', () => {
    const f = join(claudeDir(), 'a.jsonl');
    writeFileSync(f, `${claudeLine('a', 10)}\n`);
    const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
    const l = new Ledger();
    scanAll(l, { ...opts, now: later });
    expect(l.file(f)!.buckets).not.toBeNull(); // not acknowledged yet
    upload(l);
    scanAll(l, { ...opts, now: later });
    expect(l.file(f)!.buckets).toBeNull();
    expect(l.stats()).toEqual({ files: 1, buckets: 0, dirtyFiles: 0 });
    expect(scanAll(l, { ...opts, now: later }).filesRead).toBe(0); // still compared by cursor
    appendFileSync(f, `${claudeLine('b', 5)}\n`);
    expect(sync(l, { ...opts, now: later })).toEqual({ input: 2, output: 15, requests: 2 });
    expect(l.file(f)!.buckets).not.toBeNull();
  });

  it('I2 (review 2): a record that cannot be bucketed is skipped and counted, never thrown', () => {
    const f = join(claudeDir(), 'a.jsonl');
    writeFileSync(f, `${claudeLine('a', 10, '+010000-01-01T00:00:00.000Z')}\n${claudeLine('b', 3)}\n`);
    const l = new Ledger();
    expect(scanAll(l, opts)).toEqual({ filesRead: 1, filesSkipped: 0, zstdSkipped: 0, malformedRecords: 1 });
    upload(l);
    expect(serverTotals()).toEqual({ input: 1, output: 3, requests: 1 });
    expect(logs.some((m) => m.includes('out-of-range'))).toBe(true);
  });

  it('R18 repro 1: a deleted owner restored empty uploads an empty replacement', () => {
    const a = join(claudeDir(), 'a.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    unlinkSync(a);
    sync(l);
    expect(l.file(a)).toBeUndefined();
    writeFileSync(a, '');
    expect(sync(l)).toEqual({ input: 0, output: 0, requests: 0 });
    expect(server.get(fileKeyOf(a))).toEqual([]);
  });

  it('R18 repro 2: a restored owner that dropped its key lets the sibling copy count', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('k', 10)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    unlinkSync(a);
    sync(l);
    writeFileSync(a, `${claudeLine('y', 2)}\n`);
    expect(sync(l)).toEqual({ input: 2, output: 12, requests: 2 });
  });

  it.skipIf(!canChmod)('R20 repro 1: seq is assigned at discovery, even for a file that can’t be read yet', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n`);
    chmodSync(a, 0o000);
    const l = new Ledger();
    try {
      expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
      expect(l.seqOf(a)).toBeLessThan(l.seqOf(b));
      expect(l.ownsKey(b, 'msg-k:req-k')).toBe(true);
    } finally {
      chmodSync(a, 0o644);
    }
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
    expect(sumOf(server.get(fileKeyOf(a))!).output).toBe(10);
    expect(server.get(fileKeyOf(b))).toEqual([]);
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 }); // stable on the next scan
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
  });

  it('R20 repro 2: a key released mid-pass goes to the earliest-seen sibling', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    const c = join(dir, 'c.jsonl');
    writeFileSync(a, `${claudeLine('x', 1)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n`);
    writeFileSync(c, `${claudeLine('z', 1)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 3, output: 12, requests: 3 });
    appendFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(b, `${claudeLine('w', 2)}\n`); // rewritten without k
    appendFileSync(c, `${claudeLine('k', 10)}\n`);
    expect(sync(l)).toEqual({ input: 4, output: 14, requests: 4 });
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
    expect(sumOf(server.get(fileKeyOf(a))!).output).toBe(11);
    expect(sumOf(server.get(fileKeyOf(c))!).output).toBe(1);
    sync(l);
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
  });

  it('R21 repro: toggling redaction on, off and on hashes a pending project exactly once', () => {
    const a = join(claudeDir(), 'a.jsonl');
    writeFileSync(a, `${claudeLine('a', 10)}\n`);
    const l = new Ledger();
    scanAll(l, opts); // never uploaded
    unlinkSync(a); // and can't be re-read
    scanAll(l, { ...opts, redact: true });
    scanAll(l, { ...opts, redact: false });
    scanAll(l, { ...opts, redact: true });
    expect(l.dirtyFiles().flatMap((f) => f.buckets.map((b) => b.projectPath))).toEqual([redactPath('-Users-x-repo')]);
    upload(l);
    scanAll(l, { ...opts, redact: true });
    expect(l.file(a)).toBeUndefined();
  });

  it.skipIf(!canChmod)('R23 (review 4): a re-derive that could not read every file repeats on the next scan', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    const path = join(home, 'ledger.json');
    writeFileSync(a, `${claudeLine('x', 1)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n`);
    let l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
    appendFileSync(a, `${claudeLine('k', 99)}\n`); // earlier file gets a copy of b's key
    chmodSync(b, 0o000);
    try {
      expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 }); // b still owns k
    } finally {
      chmodSync(b, 0o644);
    }
    l.save(path);
    l = Ledger.load(path); // the pending re-derive survives a restart
    expect(sync(l)).toEqual({ input: 2, output: 100, requests: 2 });
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
    expect(server.get(fileKeyOf(b))).toEqual([]);
    expect(sync(l)).toEqual({ input: 2, output: 100, requests: 2 });
    expect(scanAll(l, opts).filesRead).toBe(0); // the re-derive completed and was cleared
  });

  it.skipIf(!canChmod)('R25 (review 5): a cross-directory claim retries both directories together', () => {
    const projects = join(home, '.claude', 'projects');
    const a = join(projects, '-Users-x-a', 'a.jsonl');
    const b = join(projects, '-Users-x-b', 'b.jsonl');
    mkdirSync(join(projects, '-Users-x-a'), { recursive: true });
    mkdirSync(join(projects, '-Users-x-b'), { recursive: true });
    writeFileSync(a, `${claudeLine('x', 1)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
    appendFileSync(a, `${claudeLine('k', 99)}\n`);
    chmodSync(b, 0o000);
    try {
      expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
    } finally {
      chmodSync(b, 0o644);
    }
    expect(sync(l)).toEqual({ input: 2, output: 100, requests: 2 });
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
    expect(server.get(fileKeyOf(b))).toEqual([]);
    expect(sync(l)).toEqual({ input: 2, output: 100, requests: 2 });
    expect(l.rederivePending()).toBe(false);
  });

  it.skipIf(!canChmod)('R25 (review 5): a directory whose listing fails keeps its pending re-derive', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    writeFileSync(a, `${claudeLine('x', 1)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n`);
    const l = new Ledger();
    sync(l);
    appendFileSync(a, `${claudeLine('k', 99)}\n`);
    chmodSync(b, 0o000);
    try {
      expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
    } finally {
      chmodSync(b, 0o644);
    }
    expect(l.rederivePending()).toBe(true);
    chmodSync(dir, 0o000);
    try {
      expect(scanAll(l, opts).filesRead).toBe(0); // nothing listed
      expect(l.rederivePending()).toBe(true);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(sync(l)).toEqual({ input: 2, output: 100, requests: 2 });
    expect(l.rederivePending()).toBe(false);
  });

  it.each([
    ['seen after the owner', 'c.jsonl'],
    ['seen before the owner', 'a.jsonl'],
  ])('R24 (review 4): a tombstoned owner suppresses its copy without blocking a sibling %s', (_name, sibling) => {
    const dir = claudeDir();
    const owner = join(dir, 'b.jsonl');
    const s = join(dir, sibling);
    writeFileSync(owner, `${claudeLine('k', 10)}\n`);
    if (sibling === 'a.jsonl') writeFileSync(s, ''); // discovered first, no usage yet
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    unlinkSync(owner);
    sync(l);
    expect(l.file(owner)).toBeUndefined();
    writeFileSync(s, `${claudeLine('k', 10)}\n${claudeLine('x', 7)}\n`);
    for (let i = 0; i < 2; i++) {
      scanAll(l, opts);
      upload(l);
      expect(sumOf(server.get(fileKeyOf(s))!)).toEqual({ input: 1, output: 7, requests: 1 });
    }
    expect(serverTotals()).toEqual({ input: 2, output: 17, requests: 2 });
  });

  it('I2 (R46): after a tombstone expires, the deleted owner keeps the single count on the server', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n${claudeLine('x', 2)}\n`);
    const now = Date.parse('2026-11-01T00:00:00Z');
    const l = new Ledger();
    expect(sync(l, { ...opts, now })).toEqual({ input: 2, output: 12, requests: 2 });
    unlinkSync(a);
    expect(sync(l, { ...opts, now })).toEqual({ input: 2, output: 12, requests: 2 });
    expect(sync(l, { ...opts, now: now + TOMBSTONE_MS - 1 })).toEqual({ input: 2, output: 12, requests: 2 });
    expect(sync(l, { ...opts, now: now + TOMBSTONE_MS })).toEqual({ input: 2, output: 12, requests: 2 });
    expect(sumOf(server.get(fileKeyOf(b))!).output).toBe(2); // the copy stays suppressed
    expect(l.ownsKey(b, 'msg-k:req-k')).toBe(false);
    expect(l.rederivePending()).toBe(false);
    // Rewritten (so re-read whole) much later: still suppressed.
    writeFileSync(b, `\n${claudeLine('x', 2)}\n${claudeLine('k', 10)}\n`);
    expect(sync(l, { ...opts, now: now + 3 * TOMBSTONE_MS })).toEqual({ input: 2, output: 12, requests: 2 });
    expect(scanAll(l, { ...opts, now: now + 3 * TOMBSTONE_MS }).filesRead).toBe(0);
  });

  it('R46: an expired owner drops the keys that no live file holds', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    const path = join(home, 'ledger.json');
    writeFileSync(a, `${claudeLine('k', 10)}\n${claudeLine('only-a', 3)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n${claudeLine('only-b', 4)}\n`);
    const now = Date.parse('2026-11-01T00:00:00Z');
    const l = new Ledger();
    const totals = { input: 3, output: 17, requests: 3 };
    expect(sync(l, { ...opts, now })).toEqual(totals);
    unlinkSync(a);
    sync(l, { ...opts, now });
    expect(sync(l, { ...opts, now: now + TOMBSTONE_MS })).toEqual(totals);
    const retired = () => {
      l.save(path);
      return (JSON.parse(readFileSync(path, 'utf8')) as { retired?: Record<string, string> }).retired;
    };
    expect(Object.keys(retired() ?? {})).toEqual([a]);
    expect(Buffer.from(retired()![a]!, 'base64')).toHaveLength(8); // only k, which b holds
    // b goes too; when its own tombstone expires, the re-derive finds k in no live file.
    unlinkSync(b);
    expect(sync(l, { ...opts, now: now + TOMBSTONE_MS })).toEqual(totals);
    expect(sync(l, { ...opts, now: now + 2 * TOMBSTONE_MS })).toEqual(totals);
    expect(retired()).toBeUndefined();
  });

  it('R46: a file restored after its tombstone expired takes its keys back', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n${claudeLine('x', 2)}\n`);
    const now = Date.parse('2026-11-01T00:00:00Z');
    const l = new Ledger();
    sync(l, { ...opts, now });
    unlinkSync(a);
    sync(l, { ...opts, now });
    expect(sync(l, { ...opts, now: now + TOMBSTONE_MS })).toEqual({ input: 2, output: 12, requests: 2 });
    // Back at the same path (so over the same server rows) without k: the copy counts k now.
    writeFileSync(a, `${claudeLine('y', 1)}\n`);
    expect(sync(l, { ...opts, now: now + TOMBSTONE_MS })).toEqual({ input: 3, output: 13, requests: 3 });
    expect(l.ownsKey(b, 'msg-k:req-k')).toBe(true);
  });

  it('I2: --source claude lets a copy take over a key its owner dropped, as before Pi', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('k', 10)}\n`);
    const claudeOnly: ScanOptions = { ...opts, sources: ['claude'] };
    const l = new Ledger();
    expect(sync(l, claudeOnly)).toEqual({ input: 1, output: 10, requests: 1 });
    writeFileSync(a, '{"type":"user"}\n');
    expect(sync(l, claudeOnly)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(sync(l, claudeOnly)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(l.rederivePending()).toBe(false);
  });

  it('I3 (R47): an owner cleared in one Claude directory lets a copy in another take over', () => {
    const env = { CLAUDE_CONFIG_DIR: `${join(home, 'c1')},${join(home, 'c2')}` };
    const o = { ...opts, env };
    const d1 = join(home, 'c1', 'projects', '-Users-x-repo');
    const d2 = join(home, 'c2', 'projects', '-Users-x-repo');
    mkdirSync(d1, { recursive: true });
    mkdirSync(d2, { recursive: true });
    const a = join(d1, 'a.jsonl');
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    writeFileSync(join(d2, 'b.jsonl'), `${claudeLine('k', 10)}\n${claudeLine('x', 2)}\n`);
    const l = new Ledger();
    expect(sync(l, o)).toEqual({ input: 2, output: 12, requests: 2 });
    writeFileSync(a, '{"type":"user"}\n');
    expect(sync(l, o)).toEqual({ input: 2, output: 12, requests: 2 });
    expect(sync(l, o)).toEqual({ input: 2, output: 12, requests: 2 });
  });

  it.skipIf(!canChmod)('R47: a pending re-derive also reads a known file whose root this scan omits', () => {
    const c1 = join(home, 'c1');
    const c2 = join(home, 'c2');
    const both = { ...opts, env: { CLAUDE_CONFIG_DIR: `${c1},${c2}` } };
    const d1 = join(c1, 'projects', '-Users-x-repo');
    const d2 = join(c2, 'projects', '-Users-x-repo');
    mkdirSync(d1, { recursive: true });
    mkdirSync(d2, { recursive: true });
    const a = join(d1, 'a.jsonl');
    const b = join(d2, 'b.jsonl');
    writeFileSync(a, `${claudeLine('x', 1)}\n`);
    writeFileSync(b, `${claudeLine('k', 10)}\n`);
    const l = new Ledger();
    expect(sync(l, both)).toEqual({ input: 2, output: 11, requests: 2 });
    appendFileSync(a, `${claudeLine('k', 99)}\n`); // the earlier file gets a copy of b's key
    chmodSync(b, 0o000);
    try {
      expect(sync(l, both)).toEqual({ input: 2, output: 11, requests: 2 });
    } finally {
      chmodSync(b, 0o644);
    }
    expect(l.rederivePending()).toBe(true);
    // c1 is left out of this scan; a is still read at its known path.
    expect(sync(l, { ...opts, env: { CLAUDE_CONFIG_DIR: c2 } })).toEqual({ input: 2, output: 100, requests: 2 });
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
    expect(l.rederivePending()).toBe(false);
    expect(sync(l, both)).toEqual({ input: 2, output: 100, requests: 2 });
  });

  it('R24 (review 4): an empty file deleted and restored keeps its discovery order', () => {
    const dir = claudeDir();
    const a = join(dir, 'a.jsonl');
    const b = join(dir, 'b.jsonl');
    writeFileSync(a, '');
    writeFileSync(b, `${claudeLine('k', 10)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(l.seqOf(a)).toBe(0);
    unlinkSync(a);
    sync(l);
    expect(l.file(a)).toBeUndefined();
    writeFileSync(a, `${claudeLine('k', 10)}\n`);
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(l.seqOf(a)).toBe(0);
    expect(l.ownsKey(a, 'msg-k:req-k')).toBe(true);
    expect(server.get(fileKeyOf(b))).toEqual([]);
  });

  it('I5: a same-size correction past the head is re-read and replaces the server total', () => {
    const f = join(claudeDir(), 'a.jsonl');
    const line = (input: number) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-07-24T10:05:00.000Z',
        sessionId: 'sess-1',
        cwd: '/Users/x/repo',
        requestId: 'req-a',
        message: { id: 'msg-a', model: 'claude-x', usage: { input_tokens: input, output_tokens: 1 } },
      });
    writeFileSync(f, `${line(44)}\n`);
    setMtime(f, Date.parse('2026-07-24T10:06:00Z'));
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 44, output: 1, requests: 1 });
    writeFileSync(f, `${line(88)}\n`);
    setMtime(f, Date.parse('2026-07-24T10:07:00Z'));
    expect(sync(l)).toEqual({ input: 88, output: 1, requests: 1 });
  });

  it('a rewritten Claude file is reset and re-read', () => {
    const f = join(claudeDir(), 'sess-1.jsonl');
    writeFileSync(f, `${claudeLine('a', 5)}\n${claudeLine('b', 5)}\n`);
    const l = new Ledger();
    sync(l);
    writeFileSync(f, `${claudeLine('z', 7)}\n`);
    expect(sync(l)).toEqual({ input: 1, output: 7, requests: 1 });
  });

  it('keeps entries for files that still exist outside the scanned roots', () => {
    const f = join(claudeDir(), 'a.jsonl');
    writeFileSync(f, `${claudeLine('a', 5)}\n`);
    const l = new Ledger();
    sync(l);
    scanAll(l, { ...opts, env: { CLAUDE_CONFIG_DIR: join(home, 'elsewhere') } });
    expect(l.file(f)).toBeDefined();
    expect(scanAll(l, opts).filesRead).toBe(0);
  });

  it('a message streamed across two reads is merged, not double counted', () => {
    const f = join(claudeDir(), 'a.jsonl');
    writeFileSync(f, `${claudeLine('a', 5)}\n`);
    const l = new Ledger();
    sync(l);
    appendFileSync(f, `${claudeLine('a', 50)}\n${claudeLine('b', 1)}\n`);
    expect(sync(l)).toEqual({ input: 2, output: 51, requests: 2 });
  });

  it('I1: turning redaction on rebuilds every file without plaintext projects', () => {
    const f = join(claudeDir(), 'a.jsonl');
    writeFileSync(f, `${claudeLine('a', 5)}\n`);
    const l = new Ledger();
    scanAll(l, opts); // not uploaded
    scanAll(l, { ...opts, redact: true });
    const paths = l.dirtyFiles().flatMap((x) => x.buckets.map((b) => b.projectPath));
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(logs.some((m) => m.includes('Redaction'))).toBe(true);
  });

  it('codex append restores parser state', () => {
    const f = join(sessionsDir(), `${STEM}.jsonl`);
    const all = codexLines(3).split('\n');
    writeFileSync(f, `${all.slice(0, 4).join('\n')}\n`); // meta, context, 2 turns
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 200, output: 20, requests: 2 });
    expect(l.file(`codex:${UUID}`)!.codexState!.sessionId).toBe(UUID);
    appendFileSync(f, `${all[4]}\n`);
    expect(sync(l)).toEqual({ input: 300, output: 30, requests: 3 });
    const [b] = server.get(fileKeyOf(`codex:${UUID}`))!;
    expect(b).toMatchObject({ source: 'codex', sessionId: UUID, model: 'gpt-x', projectPath: '-w-repo' });
    expect(b!.legacyIds).toEqual([STEM, `2026/07/24/${STEM}`]);
  });

  it('I4: a repeated identified Codex request counts once, across incremental reads too', () => {
    const f = join(sessionsDir(), `${STEM}.jsonl`);
    const record = (responseId: string, minute: number) =>
      JSON.stringify({
        timestamp: `2026-07-24T10:0${minute}:00.000Z`,
        type: 'token_usage_record',
        payload: { usage: codexUsage(6, 4), response_id: responseId },
      });
    const head = codexLines(0);
    writeFileSync(f, `${head}${record('resp-1', 1)}\n${record('resp-1', 2)}\n`);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 6, output: 4, requests: 1 });
    appendFileSync(f, `${record('resp-1', 3)}\n${record('resp-2', 4)}\n`);
    expect(sync(l)).toEqual({ input: 12, output: 8, requests: 2 });
    const fresh = new Ledger();
    scanAll(fresh, opts);
    expect(sumOf(fresh.dirtyFiles().flatMap((x) => x.buckets))).toEqual({ input: 12, output: 8, requests: 2 });
  });

  it('I2: codex append with missing or unusable state re-reads the whole file', () => {
    const f = join(sessionsDir(), `${STEM}.jsonl`);
    const all = codexLines(3).split('\n');
    writeFileSync(f, `${all.slice(0, 3).join('\n')}\n`);
    const l = new Ledger();
    sync(l);
    l.file(`codex:${UUID}`)!.codexState = {} as never;
    appendFileSync(f, `${all[3]}\n`);
    expect(sync(l)).toEqual({ input: 200, output: 20, requests: 2 });
    delete l.file(`codex:${UUID}`)!.codexState;
    appendFileSync(f, `${all[4]}\n`);
    expect(sync(l)).toEqual({ input: 300, output: 30, requests: 3 });
    expect(logs).toEqual([]);
  });

  it.skipIf(!zstdCompress)('codex compressed+moved (Review Focus 2)', () => {
    const content = codexLines(2);
    const plain = join(sessionsDir(), `${STEM}.jsonl`);
    writeFileSync(plain, content);
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 200, output: 20, requests: 2 });

    unlinkSync(plain);
    const zst = join(sessionsDir(), `${STEM}.jsonl.zst`);
    writeFileSync(zst, zstdCompress!(Buffer.from(content)));
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(l.stats()).toEqual({ files: 1, buckets: 1, dirtyFiles: 0 }); // same buckets
    expect(l.file(`codex:${UUID}`)!.codexState).toBeUndefined(); // never appended

    unlinkSync(zst);
    const archived = join(home, '.codex', 'archived_sessions');
    mkdirSync(archived, { recursive: true });
    writeFileSync(join(archived, `${STEM}.jsonl.zst`), zstdCompress!(Buffer.from(content)));
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(l.stats().files).toBe(1);
    expect(sync(l)).toEqual({ input: 200, output: 20, requests: 2 });
  });

  it.skipIf(!zstdCompress)('C4: a newer plain → zst copy with fewer tokens does not replace the rollout', () => {
    const plain = join(sessionsDir(), `${STEM}.jsonl`);
    const zst = join(sessionsDir(), `${STEM}.jsonl.zst`);
    writeFileSync(plain, codexLines(2));
    setMtime(plain, 1_000_000);
    const l = new Ledger();
    sync(l);
    writeFileSync(zst, zstdCompress!(Buffer.from(codexLines(1))));
    setMtime(zst, 2_000_000);
    scanAll(l, opts);
    expect(l.file(`codex:${UUID}`)!.path).toBe(plain);
    expect(l.stats().dirtyFiles).toBe(0);
    expect(serverTotals()).toEqual({ input: 200, output: 20, requests: 2 });
  });

  it.skipIf(!zstdCompress)('C4 (review 2): a redaction rebuild keeps the baseline and rejects the prefix again', () => {
    const plain = join(sessionsDir(), `${STEM}.jsonl`);
    const zst = join(sessionsDir(), `${STEM}.jsonl.zst`);
    writeFileSync(plain, codexLines(2));
    setMtime(plain, 1_000_000);
    const l = new Ledger();
    sync(l);
    writeFileSync(zst, zstdCompress!(Buffer.from(codexLines(1))));
    setMtime(zst, 2_000_000);
    sync(l);
    expect(sync(l, { ...opts, redact: true })).toEqual({ input: 200, output: 20, requests: 2 });
    expect(l.file(`codex:${UUID}`)!.path).toBe(plain);
  });

  it.skipIf(!zstdCompress)('R19 repro: a compacted rollout is redacted from the complete copy it kept', () => {
    const plain = join(sessionsDir(), `${STEM}.jsonl`);
    const zst = join(sessionsDir(), `${STEM}.jsonl.zst`);
    writeFileSync(plain, codexLines(2));
    setMtime(plain, 1_000_000);
    const l = new Ledger();
    sync(l);
    writeFileSync(zst, zstdCompress!(Buffer.from(codexLines(1))));
    setMtime(zst, 2_000_000);
    sync(l); // rejected: the plain copy is kept
    sync(l);
    const id = `codex:${UUID}`;
    expect(l.file(id)!.buckets).toBeNull(); // compacted
    expect(l.file(id)!.preferPath).toBe(plain);
    expect(sync(l, { ...opts, redact: true })).toEqual({ input: 200, output: 20, requests: 2 });
    expect(server.get(fileKeyOf(id))![0]!.projectPath).toBe(redactPath('-w-repo'));
    scanAll(l, { ...opts, redact: true });
    expect(upload(l)).toBe(0);
    // Once the kept copy is gone, normal selection resumes (and still rejects the shorter one).
    unlinkSync(plain);
    expect(sync(l, { ...opts, redact: true })).toEqual({ input: 200, output: 20, requests: 2 });
  });

  it.skipIf(!zstdCompress)('C4: a newer zst → plain copy with fewer tokens does not replace the rollout', () => {
    const plain = join(sessionsDir(), `${STEM}.jsonl`);
    const zst = join(sessionsDir(), `${STEM}.jsonl.zst`);
    writeFileSync(zst, zstdCompress!(Buffer.from(codexLines(2))));
    setMtime(zst, 1_000_000);
    const l = new Ledger();
    sync(l);
    writeFileSync(plain, codexLines(1));
    setMtime(plain, 2_000_000);
    scanAll(l, opts);
    expect(l.file(`codex:${UUID}`)!.path).toBe(zst);
    expect(l.stats().dirtyFiles).toBe(0);
    expect(serverTotals()).toEqual({ input: 200, output: 20, requests: 2 });
  });

  it.skipIf(!zstdCompress)('picks the newest copy of a rollout, then the larger', () => {
    const plain = join(sessionsDir(), `${STEM}.jsonl`);
    const zst = join(sessionsDir(), `${STEM}.jsonl.zst`);
    writeFileSync(plain, codexLines(2));
    writeFileSync(zst, zstdCompress!(Buffer.from(codexLines(2))));
    setMtime(plain, 2_000_000);
    setMtime(zst, 1_000_000);
    const l = new Ledger();
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(l.file(`codex:${UUID}`)!.path).toBe(plain);
    setMtime(zst, 2_000_000); // tie: the plain file is larger
    const l2 = new Ledger();
    scanAll(l2, opts);
    expect(l2.file(`codex:${UUID}`)!.path).toBe(plain);
  });

  it('R7: without zstd, reads the plain .jsonl of a rollout that also has a .zst', () => {
    const plain = join(sessionsDir(), `${STEM}.jsonl`);
    const zst = join(sessionsDir(), `${STEM}.jsonl.zst`);
    writeFileSync(plain, codexLines(2));
    writeFileSync(zst, 'compressed copy');
    setMtime(plain, 1_000_000);
    setMtime(zst, 2_000_000); // newer, but unreadable here
    const l = new Ledger();
    expect(scanAll(l, { ...opts, zstd: null })).toEqual({ filesRead: 1, filesSkipped: 0, zstdSkipped: 0, malformedRecords: 0 });
    expect(l.file(`codex:${UUID}`)!.path).toBe(plain);
    upload(l);
    expect(serverTotals()).toEqual({ input: 200, output: 20, requests: 2 });
    expect(logs).toEqual([]);
  });

  it('counts skipped .zst files and logs once per scan', () => {
    const sessions = join(home, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `rollout-2026-07-24T10-00-00-${UUID.replace(/b$/, 'c')}.jsonl.zst`), 'x');
    writeFileSync(join(sessions, `rollout-2026-07-24T10-00-00-${UUID.replace(/b$/, 'd')}.jsonl.zst`), 'x');
    const l = new Ledger();
    expect(scanAll(l, { ...opts, zstd: null })).toEqual({ filesRead: 0, filesSkipped: 2, zstdSkipped: 2, malformedRecords: 0 });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/2 .*zst/);
  });

  it('I7: logs progress while a large scan reads its files', () => {
    const dir = claudeDir();
    writeFileSync(join(dir, 'a.jsonl'), `${claudeLine('a', 5)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('b', 5)}\n`);
    const l = new Ledger();
    scanAll(l, { ...opts, progressBytes: 1 });
    expect(logs.filter((m) => /^Scanning usage logs: \d+ file\(s\), [\d.]+ MiB read/.test(m))).toHaveLength(2);
    logs.length = 0;
    scanAll(new Ledger(), opts); // the default threshold is far above these files
    expect(logs).toEqual([]);
  });

  it('logs an unreadable file and continues', () => {
    const dir = claudeDir();
    writeFileSync(join(dir, 'a.jsonl'), `${claudeLine('a', 5)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('b', 5)}\n`);
    const sessions = join(home, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `${STEM}.jsonl.zst`), 'not zstd');
    const l = new Ledger();
    const result = scanAll(l, { ...opts, zstd: () => { throw new Error('bad frame'); } });
    expect(result).toEqual({ filesRead: 2, filesSkipped: 1, zstdSkipped: 0, malformedRecords: 0 });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('bad frame');
  });
});

describe('scanAll: Pi', () => {
  const T = Date.parse('2026-10-08T11:05:00.000Z');
  const reply = (responseId: string, ts: number, output: number) => ({ responseId, ts, output });
  const piSessions = () => join(home, '.pi', 'agent', 'sessions');

  it('C2: a deleted owner keeps its fork copy suppressed, and the usage still counts once after expiry (R46)', () => {
    const a = writePiFile(home, 'a', { replies: [reply('resp_1', T, 10), reply('resp_a', T + 60_000, 3)] });
    const b = writePiFile(home, 'b', { replies: [reply('resp_1', T, 10), reply('resp_b', T + 120_000, 2)] });
    const now = Date.parse('2026-11-01T00:00:00Z');
    const totals = { input: 3, output: 15, requests: 3 };
    const l = new Ledger();
    expect(sync(l, { ...opts, now })).toEqual(totals);
    unlinkSync(a);
    expect(sync(l, { ...opts, now })).toEqual(totals);
    expect(l.file(piFileId(a))).toBeUndefined();
    // Rewritten, so read whole again: the deleted owner still holds resp_1.
    writePiFile(home, 'b', { replies: [reply('resp_b', T + 120_000, 2), reply('resp_1', T, 10)] });
    expect(scanAll(l, { ...opts, now: now + TOMBSTONE_MS - 1 }).filesRead).toBe(1);
    upload(l);
    expect(serverTotals()).toEqual(totals);
    expect(sumOf(server.get(fileKeyOf(piFileId(b)))!).output).toBe(2);
    // Once the tombstone expires, the server's rows of the deleted owner stay the single count.
    expect(sync(l, { ...opts, now: now + TOMBSTONE_MS })).toEqual(totals);
    expect(sumOf(server.get(fileKeyOf(piFileId(b)))!).output).toBe(2);
    expect(l.rederivePending()).toBe(false);
  });

  it('C3: rewriting the owner without the reply lets the fork copy take it over', () => {
    const a = writePiFile(home, 'a', { replies: [reply('resp_1', T, 10)] });
    const b = writePiFile(home, 'b', { replies: [reply('resp_1', T, 10), reply('resp_b', T + 60_000, 2)] });
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 12, requests: 2 });
    writePiFile(home, 'a', { replies: [reply('resp_y', T + 120_000, 1)] });
    expect(sync(l)).toEqual({ input: 3, output: 13, requests: 3 });
    expect(l.ownsKey(piFileId(b), `pi:resp_1:${T}`, 'pi')).toBe(true);
    expect(l.ownsKey(piFileId(a), `pi:resp_1:${T}`, 'pi')).toBe(false);
    expect(l.rederivePending()).toBe(false);
  });

  it('a Claude key and a Pi key with the same raw string never suppress each other', () => {
    // Claude's key is `${message.id}:${requestId}`; this one is byte for byte Pi's key for resp_1.
    const key = `pi:resp_1:${T}`;
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: new Date(T).toISOString(),
      sessionId: 'sess-1',
      cwd: '/Users/x/repo',
      requestId: String(T),
      message: { id: 'pi:resp_1', model: 'claude-x', usage: { input_tokens: 1, output_tokens: 7 } },
    });
    const claude = join(claudeDir(), 'a.jsonl');
    writeFileSync(claude, `${line}\n`);
    const pi = writePiFile(home, 'z', { replies: [reply('resp_1', T, 10)] });
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 17, requests: 2 });
    expect(l.ownsKey(claude, key)).toBe(true);
    expect(l.ownsKey(piFileId(pi), key, 'pi')).toBe(true);
    // A rewrite of either re-reads it whole; neither takes the other's reply.
    writeFileSync(claude, `\n${line}\n`);
    writePiFile(home, 'z', { replies: [reply('resp_1', T, 10)], cwd: '/w/repo' });
    expect(sync(l)).toEqual({ input: 2, output: 17, requests: 2 });
    expect(l.rederivePending()).toBe(false);
  });

  it('Review Focus 3: a last reply without its newline counts once, after the newline arrives', () => {
    const f = writePiFile(home, 's', {
      replies: [reply('resp_1', T, 10), reply('resp_2', T + 60_000, 20)],
      trailingNewline: false,
    });
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 1, output: 10, requests: 1 });
    appendFileSync(f, '\n');
    expect(sync(l)).toEqual({ input: 2, output: 30, requests: 2 });
    expect(scanAll(l, opts).filesRead).toBe(0);
    expect(sync(l)).toEqual({ input: 2, output: 30, requests: 2 });
  });

  it('a changed Pi file is re-read whole, so a new reply keeps the header’s cwd', () => {
    const first = reply('resp_1', T, 10);
    const f = writePiFile(home, 's', { cwd: '/w/app', replies: [first] });
    const l = new Ledger();
    scanAll(l, opts);
    // Grown with the same head: Claude would append, a Pi file is read whole.
    writePiFile(home, 's', { cwd: '/w/app', replies: [first, reply('resp_2', T + 3_600_000, 5)] });
    scanAll(l, opts);
    const fresh = new Ledger();
    scanAll(fresh, opts);
    expect(sortedFiles(l)).toEqual(sortedFiles(fresh));
    const buckets = l.dirtyFiles().flatMap((x) => x.buckets);
    expect(buckets).toHaveLength(2);
    expect(buckets.every((b) => b.projectPath === '-w-app')).toBe(true);
    expect(l.file(piFileId(f))!.codexState).toBeUndefined();
  });

  it('I2: --source pi reads only Pi files and re-derives Pi ownership itself', () => {
    writeFileSync(join(claudeDir(), 'c.jsonl'), `${claudeLine('c', 5)}\n`);
    const a = writePiFile(home, 'a', { replies: [reply('resp_x', T, 1)] });
    const b = writePiFile(home, 'b', { replies: [reply('resp_1', T, 10)] });
    const piOnly: ScanOptions = { ...opts, sources: ['pi'] };
    const l = new Ledger();
    expect(scanAll(l, piOnly).filesRead).toBe(2);
    expect(l.fileIds().sort()).toEqual([a, b].map(piFileId).sort());
    upload(l);
    // The earlier file gets a copy of b's reply: ownership is out of order, and settled now.
    writePiFile(home, 'a', { replies: [reply('resp_x', T, 1), reply('resp_1', T, 10)] });
    expect(sync(l, piOnly)).toEqual({ input: 2, output: 11, requests: 2 });
    expect(l.rederivePending()).toBe(false);
    expect(l.ownsKey(piFileId(a), `pi:resp_1:${T}`, 'pi')).toBe(true);
    expect(server.get(fileKeyOf(piFileId(b)))).toEqual([]);
    expect(sync(l, piOnly)).toEqual({ input: 2, output: 11, requests: 2 });
    expect(sync(l)).toEqual({ input: 3, output: 16, requests: 3 });
  });

  it('I2: --source pi lets a fork copy take over a reply its owner dropped', () => {
    const piOnly: ScanOptions = { ...opts, sources: ['pi'] };
    writePiFile(home, 'a', { replies: [reply('resp_1', T, 10)] });
    const b = writePiFile(home, 'b', { replies: [reply('resp_1', T, 10)] });
    const l = new Ledger();
    expect(sync(l, piOnly)).toEqual({ input: 1, output: 10, requests: 1 });
    writePiFile(home, 'a', { replies: [] });
    expect(sync(l, piOnly)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(l.ownsKey(piFileId(b), `pi:resp_1:${T}`, 'pi')).toBe(true);
    expect(sync(l, piOnly)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(scanAll(l, piOnly).filesRead).toBe(0);
  });

  it.skipIf(!canChmod)('I2: --source pi settles only Pi; a pending Claude re-derive stays pending', () => {
    const dir = claudeDir();
    const ca = join(dir, 'a.jsonl');
    const cb = join(dir, 'b.jsonl');
    writeFileSync(ca, `${claudeLine('x', 1)}\n`);
    writeFileSync(cb, `${claudeLine('k', 10)}\n`);
    writePiFile(home, 'a', { replies: [reply('resp_1', T, 10)] });
    const b = writePiFile(home, 'b', { replies: [reply('resp_1', T, 10)] });
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 3, output: 21, requests: 3 });
    appendFileSync(ca, `${claudeLine('k', 99)}\n`);
    chmodSync(cb, 0o000);
    try {
      sync(l, { ...opts, sources: ['claude'] });
    } finally {
      chmodSync(cb, 0o644);
    }
    expect(l.rederivePending('claude')).toBe(true);
    writePiFile(home, 'a', { replies: [] });
    expect(sync(l, { ...opts, sources: ['pi'] })).toEqual({ input: 3, output: 21, requests: 3 });
    expect(l.ownsKey(piFileId(b), `pi:resp_1:${T}`, 'pi')).toBe(true);
    expect(l.rederivePending('pi')).toBe(false);
    expect(l.rederivePending('claude')).toBe(true);
    expect(sync(l, { ...opts, sources: ['claude'] })).toEqual({ input: 3, output: 110, requests: 3 });
    expect(l.rederivePending()).toBe(false);
  });

  it.skipIf(!canChmod)('R25: a Pi directory whose listing fails keeps a pending re-derive', () => {
    const a = writePiFile(home, 'a', { replies: [reply('resp_x', T, 1)] });
    const b = writePiFile(home, 'b', { replies: [reply('resp_1', T, 10)] });
    const l = new Ledger();
    expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
    writePiFile(home, 'a', { replies: [reply('resp_x', T, 1), reply('resp_1', T, 10)] });
    chmodSync(b, 0o000); // the re-derive can't read b, so it stays pending
    try {
      expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
    } finally {
      chmodSync(b, 0o644);
    }
    expect(l.rederivePending('pi')).toBe(true);
    const dir = join(piSessions(), '--w-repo--');
    chmodSync(dir, 0o000);
    try {
      expect(scanAll(l, opts).filesRead).toBe(0); // nothing listed
      expect(l.rederivePending()).toBe(true);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
    expect(l.ownsKey(piFileId(a), `pi:resp_1:${T}`, 'pi')).toBe(true);
    expect(l.rederivePending()).toBe(false);
  });

  it.skipIf(!canChmod)('an unreadable subagent-artifacts directory does not keep a re-derive pending', () => {
    const a = writePiFile(home, 'a', { replies: [reply('resp_x', T, 1)] });
    writePiFile(home, 'b', { replies: [reply('resp_1', T, 10)] });
    const l = new Ledger();
    sync(l);
    const artifacts = join(piSessions(), '--w-repo--', 'subagent-artifacts');
    mkdirSync(artifacts);
    chmodSync(artifacts, 0o000);
    try {
      // The earlier file gets a copy of b's reply: the re-derive runs and completes.
      writePiFile(home, 'a', { replies: [reply('resp_x', T, 1), reply('resp_1', T, 10)] });
      expect(sync(l)).toEqual({ input: 2, output: 11, requests: 2 });
      expect(l.rederivePending()).toBe(false);
      expect(l.ownsKey(piFileId(a), `pi:resp_1:${T}`, 'pi')).toBe(true);
    } finally {
      chmodSync(artifacts, 0o755);
    }
  });

  it('reads nothing when PI_CODING_AGENT_DIR itself is inside a subagent-artifacts directory', () => {
    const f = writePiFile(home, 's', { replies: [reply('resp_1', T, 10)] });
    const agent = join(home, 'x', 'subagent-artifacts', 'agent');
    mkdirSync(join(agent, 'sessions', 'p'), { recursive: true });
    writeFileSync(join(agent, 'sessions', 'p', 's.jsonl'), readFileSync(f));
    const l = new Ledger();
    expect(scanAll(l, { ...opts, env: { PI_CODING_AGENT_DIR: agent } }).filesRead).toBe(0);
    expect(l.fileIds()).toEqual([]);
  });

  it('I3: with CODEX_HOME and PI_CODING_AGENT_DIR the same directory, Pi still counts its files', () => {
    const agent = join(home, '.pi', 'agent');
    const both = { ...opts, env: { CODEX_HOME: agent, PI_CODING_AGENT_DIR: agent } };
    const f = writePiFile(home, `2026-10-08T11-44-32-796Z_01a11b54-501b-7667-a4f2-7c59ee5b6f82`, {
      replies: [reply('resp_1', T, 10)],
    });
    const l = new Ledger();
    expect(sync(l, both)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(l.file(piFileId(f))).toMatchObject({ source: 'pi', path: f });
    expect(sync(l, both)).toEqual({ input: 1, output: 10, requests: 1 });
    expect(scanAll(l, both).filesRead).toBe(0);
  });

  it('skips files under a subagent-artifacts directory', () => {
    const f = writePiFile(home, 's', { replies: [reply('resp_1', T, 10)] });
    const nested = join(piSessions(), 'x', 'subagent-artifacts');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'task.jsonl'), readFileSync(f));
    const l = new Ledger();
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(l.fileIds()).toEqual([piFileId(f)]);
  });
});

describe('scanAll: OpenCode', () => {
  const SESSIONS = [
    { id: 'ses_a', directory: '/w/a', replies: 2 },
    { id: 'ses_b', directory: '/w/b', replies: 1 },
  ];
  const IDS = ['opencode:ses_a', 'opencode:ses_b'];
  const skippedLogs = () => logs.filter((m) => m.startsWith('Skipped OpenCode usage:'));

  /**
   * The real node:sqlite, counting opens, closes and session-row queries (`SELECT data…`); the
   * `failDataQuery`-th such query (from 1; 0: none) throws.
   */
  function countingSqlite(failDataQuery = 0) {
    const real = loadSqlite()!;
    const calls = { opened: 0, closed: 0, dataQueries: 0 };
    const mod: SqliteModule = {
      DatabaseSync: class {
        private readonly db: SqliteDb;
        constructor(path: string, o: { readOnly: boolean }) {
          this.db = new real.DatabaseSync(path, o);
          calls.opened++;
        }
        prepare(sql: string) {
          const stmt = this.db.prepare(sql);
          if (!sql.startsWith('SELECT data')) return stmt;
          return {
            all: (...params: Array<string | number | null>) => {
              if (++calls.dataQueries === failDataQuery) throw new Error('database is locked');
              return stmt.all(...params);
            },
          };
        }
        exec(sql: string) {
          this.db.exec(sql);
        }
        close() {
          calls.closed++;
          this.db.close();
        }
      },
    };
    return { mod, calls };
  }

  it('reads each session once into its own entry, then nothing while unchanged', () => {
    writeOpenCodeDb(home, SESSIONS);
    const l = new Ledger();
    const { mod, calls } = countingSqlite();
    expect(scanAll(l, { ...opts, sqlite: mod })).toMatchObject({ filesRead: 2, filesSkipped: 0 });
    expect(l.fileIds()).toEqual(IDS);
    expect(l.file('opencode:ses_a')).toMatchObject({ source: 'opencode', path: join(home, '.local', 'share', 'opencode', 'opencode.db') });
    expect(scanAll(l, { ...opts, sqlite: mod }).filesRead).toBe(0);
    expect(calls).toEqual({ opened: 2, closed: 2, dataQueries: 2 });
    expect(skippedLogs()).toEqual([]);
  });

  it('a read that fails closes the database, logs once, and leaves every entry as it was', () => {
    const db = writeOpenCodeDb(home, SESSIONS);
    const l = new Ledger();
    sync(l);
    const before = l.file('opencode:ses_a')!.cursor;
    addOpenCodeReply(db, 'ses_a', 3);
    deleteOpenCodeSession(db, 'ses_b');
    const { mod, calls } = countingSqlite(1);
    expect(scanAll(l, { ...opts, sqlite: mod })).toMatchObject({ filesRead: 0, filesSkipped: 1 });
    expect(skippedLogs()).toEqual(['Skipped OpenCode usage: database is locked']);
    expect(calls).toEqual({ opened: 1, closed: 1, dataQueries: 1 });
    expect(l.fileIds()).toEqual(IDS);
    expect(l.file('opencode:ses_a')!.cursor).toEqual(before);
    // Readable again: the change is read and the gone session dropped.
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(l.fileIds()).toEqual(['opencode:ses_a']);
  });

  it.each([
    [2, 'a tombstoned session'],
    [3, 'a new session'],
  ])('a later read failing (query %i, %s) discovers, revives and applies nothing', (failAt) => {
    const db = writeOpenCodeDb(home, SESSIONS);
    const l = new Ledger();
    sync(l);
    deleteOpenCodeSession(db, 'ses_b');
    sync(l);
    const tombstones = () => {
      const p = join(home, `ledger-${Math.random()}.json`);
      l.save(p);
      return Object.keys((JSON.parse(readFileSync(p, 'utf8')) as { tombstones: object }).tombstones);
    };
    expect(l.fileIds()).toEqual(['opencode:ses_a']);
    expect(tombstones()).toEqual(['opencode:ses_b']);
    const before = l.file('opencode:ses_a')!.cursor;
    // Changed sessions are read in id order: ses_a (a new row), ses_b (back), ses_c (new).
    addOpenCodeReply(db, 'ses_a', 3);
    addOpenCodeSession(db, { id: 'ses_b', directory: '/w/b', replies: 1 });
    addOpenCodeSession(db, { id: 'ses_c', directory: '/w/c', replies: 1 });
    const { mod, calls } = countingSqlite(failAt);
    expect(scanAll(l, { ...opts, sqlite: mod })).toMatchObject({ filesRead: 0, filesSkipped: 1 });
    expect(calls).toEqual({ opened: 1, closed: 1, dataQueries: failAt });
    expect(skippedLogs()).toEqual(['Skipped OpenCode usage: database is locked']);
    expect(l.fileIds()).toEqual(['opencode:ses_a']);
    expect(l.file('opencode:ses_a')!.cursor).toEqual(before);
    expect(tombstones()).toEqual(['opencode:ses_b']);
    // The next successful scan imports all three.
    expect(scanAll(l, opts)).toMatchObject({ filesRead: 3, filesSkipped: 0 });
    expect(l.fileIds().sort()).toEqual(['opencode:ses_a', 'opencode:ses_b', 'opencode:ses_c']);
    expect(tombstones()).toEqual([]);
    expect(sumOf(l.dirtyFiles().flatMap((f) => f.buckets))).toEqual({ input: 4, output: 40, requests: 4 });
  });

  it('an OpenCode directory that cannot be listed is logged once and drops nothing', () => {
    if (!canChmod) return;
    writeOpenCodeDb(home, SESSIONS);
    const l = new Ledger();
    sync(l);
    const dir = join(home, '.local', 'share', 'opencode');
    chmodSync(dir, 0o000);
    try {
      expect(scanAll(l, opts)).toMatchObject({ filesRead: 0, filesSkipped: 1 });
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(skippedLogs()).toHaveLength(1);
    expect(l.fileIds()).toEqual(IDS);
  });

  it('a deleted session not yet uploaded waits for its upload before it is dropped', () => {
    const db = writeOpenCodeDb(home, SESSIONS);
    const l = new Ledger();
    scanAll(l, opts);
    deleteOpenCodeSession(db, 'ses_b');
    scanAll(l, opts);
    expect(l.fileIds()).toEqual(IDS);
    expect(upload(l)).toBe(2);
    scanAll(l, opts);
    expect(l.fileIds()).toEqual(['opencode:ses_a']);
    expect(server.get(fileKeyOf('opencode:ses_b'))).toHaveLength(1);
  });

  it('without node:sqlite and without a database, nothing is logged', () => {
    const l = new Ledger();
    expect(scanAll(l, { ...opts, sqlite: null })).toMatchObject({ filesRead: 0, filesSkipped: 0 });
    expect(logs).toEqual([]);
  });

  it('a compacted session that changes is re-read whole', () => {
    const db = writeOpenCodeDb(home, SESSIONS);
    const l = new Ledger();
    const cold = { ...opts, now: Date.parse('2026-11-20T00:00:00.000Z') };
    sync(l, cold);
    scanAll(l, cold);
    expect(l.file('opencode:ses_a')!.buckets).toBeNull();
    expect(scanAll(l, cold).filesRead).toBe(0);
    addOpenCodeReply(db, 'ses_a', 3);
    expect(scanAll(l, cold).filesRead).toBe(1);
    expect(sumOf(l.dirtyFiles().flatMap((f) => f.buckets))).toEqual({ input: 3, output: 30, requests: 3 });
  });
});
