import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import {
  chunkFiles,
  lastSyncAt,
  MAX_REQUEST_BYTES,
  syncUsage,
  toWire,
  type Segment,
  type SyncOpts,
} from '../src/sync';
import type { UsageBucket } from '../src/usage/types';
import { COLD_MS, fileKeyOf, Ledger } from '../src/usage/ledger';
import { piFileId, scanAll } from '../src/usage/scan';
import type { DirtyFile } from '../src/usage/ledger';
import type { SqliteModule } from '../src/usage/opencode';
import {
  addOpenCodeReply,
  createOldDb,
  createV2Db,
  deleteOpenCodeSession,
  insertV2Message,
  interceptSqlite,
  oldAssistant,
  openWritable,
  v2Assistant,
  writeOpenCodeDb,
  type V2Message,
} from './opencode-fixture';
import {
  canonical,
  logEnv,
  recordingFetch,
  SimServer,
  writeClaudeFile,
  writeCodexFile,
  writePiFile,
  type WireFile,
} from './usage-fixtures';

const cfg: Config = { serverUrl: 'https://api.example.dev', token: 'cccloud_xyz' };
const STATE_URL = 'https://api.example.dev/ingest/state';
const USAGE_URL = 'https://api.example.dev/ingest/usage';

let home: string;
let ledgerPath: string;
let logs: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ccc-sync-'));
  ledgerPath = join(home, 'cfg', 'ledger.json');
  logs = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const opts = (fetchFn: typeof fetch, extra: Partial<SyncOpts> = {}): SyncOpts => ({
  fetchFn,
  ledgerPath,
  scan: { env: logEnv(home), home, log: (m) => logs.push(m) },
  ...extra,
});

/** `n` Claude files of `hours` buckets each. */
const writeFiles = (n: number, hours: number) => {
  for (let i = 0; i < n; i++) writeClaudeFile(home, `s${String(i).padStart(2, '0')}`, { hours });
};

/** The server a single clean run of the current logs produces, for comparison. */
const cleanServer = async (extra: Partial<SyncOpts> = {}) => {
  const clean = recordingFetch();
  await syncUsage(cfg, { ...opts(clean.fetchFn, extra), ledgerPath: join(home, `clean-${Math.random()}`, 'ledger.json') });
  return clean.server;
};

const segShape = (bodies: Array<{ files: WireFile[] }>) => bodies.map((b) => b.files.map((f) => [f.seg, f.segs, f.buckets.length]));

describe('syncUsage', () => {
  it('uploads dirty buckets then marks clean', async () => {
    writeFiles(2, 3);
    writeCodexFile(home, { turns: 2 });
    const rec = recordingFetch();
    const first = await syncUsage(cfg, opts(rec.fetchFn));
    expect(first).toEqual({ uploaded: 7, chunks: 1, filesRead: 3, rejected: 0 });
    expect(rec.urls).toEqual([STATE_URL, USAGE_URL]);
    for (const h of rec.headers) expect(h.authorization).toBe('Bearer cccloud_xyz');
    const files = rec.bodies[0]!.files;
    expect(files).toHaveLength(3);
    expect(files.map((f) => f.source).sort()).toEqual(['claude', 'claude', 'codex']);
    for (const f of files) {
      expect(f.fileKey).toMatch(/^[0-9a-f]{16}$/);
      expect(f.hash).toMatch(/^[0-9a-f]{16}$/);
      expect(f).toMatchObject({ seg: 0, segs: 1 });
      expect(Object.keys(f).sort()).toEqual(['buckets', 'fileKey', 'hash', 'rev', 'seg', 'segs', 'source']);
    }
    const claude = files.find((f) => f.source === 'claude')!;
    expect(claude.buckets[0]).toEqual({
      hour: '2026-07-01T00',
      sessionId: claude.buckets[0]!.sessionId,
      model: 'claude-x',
      speed: 'standard',
      projectPath: '-Users-x-repo',
      input: 1,
      cacheRead: 2,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      output: 10,
      reasoning: 0,
      requests: 1,
      legacyIds: [claude.buckets[0]!.sessionId],
    });
    for (const f of files) expect(rec.server.fileState(f.fileKey)).toMatchObject({ hash: f.hash, complete: true });
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
    expect(lastSyncAt(ledgerPath)).not.toBeNull();

    const second = await syncUsage(cfg, opts(rec.fetchFn));
    expect(second).toEqual({ uploaded: 0, chunks: 0, filesRead: 0, rejected: 0 });
    expect(rec.urls).toEqual([STATE_URL, USAGE_URL, STATE_URL]);
    expect(rec.bodies).toHaveLength(1);
  });

  it('C2 (R44): sources restrict discovery and the uploads, including usage already pending', async () => {
    writeFiles(1, 2); // 13 + 15 tokens
    writeCodexFile(home, { turns: 2 }); // 220 tokens
    // Codex usage an earlier, unrestricted scan (a status run, say) left pending in the ledger.
    const pending = new Ledger();
    scanAll(pending, { env: logEnv(home), home, redact: false });
    pending.save(ledgerPath);
    const rec = recordingFetch();
    await syncUsage(cfg, opts(rec.fetchFn, { sources: ['claude'] }));
    expect(rec.bodies.flatMap((b) => b.files.map((f) => f.source))).toEqual(['claude']);
    expect(rec.server.totalTokens()).toBe(28);
    await syncUsage(cfg, opts(rec.fetchFn, { sources: ['claude'] }));
    expect(rec.server.totalTokens()).toBe(28);

    const fresh = join(home, 'fresh', 'ledger.json');
    const codexOnly = recordingFetch();
    await syncUsage(cfg, { ...opts(codexOnly.fetchFn, { sources: ['codex'] }), ledgerPath: fresh });
    expect(codexOnly.bodies.flatMap((b) => b.files.map((f) => f.source))).toEqual(['codex']);
    expect(codexOnly.server.totalTokens()).toBe(220);
    expect(Ledger.load(fresh).fileIds().every((id) => id.startsWith('codex:'))).toBe(true);
  });

  it('R33: the simulated server rejects an equal rev with another segs, as the worker does', () => {
    const server = new SimServer();
    const file = (segs: number): WireFile => ({ fileKey: 'f'.repeat(16), source: 'claude', rev: 5, hash: 'h', seg: 0, segs, buckets: [] });
    expect(server.apply({ files: [file(2)] }).files[0]!.accepted).toBe(true);
    expect(server.apply({ files: [file(1)] }).files[0]!.accepted).toBe(false);
    expect(server.fileState('f'.repeat(16))).toMatchObject({ rev: 5, complete: false });
  });

  it('chunks', async () => {
    writeFiles(12, 100);
    const rec = recordingFetch();
    const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500 }));
    expect(res).toEqual({ uploaded: 1200, chunks: 3, filesRead: 12, rejected: 0 });
    expect(rec.bodies.map((b) => b.files.reduce((n, f) => n + f.buckets.length, 0))).toEqual([500, 500, 200]);
  });

  it('partial failure converges (Review Focus 3)', async () => {
    writeFiles(12, 100);
    writeCodexFile(home, { turns: 3 });
    const failing = recordingFetch([200, 503, 503, 503, 503]);
    await expect(syncUsage(cfg, opts(failing.fetchFn, { retries: 3 }))).rejects.toThrow(/503/);
    expect(failing.bodies).toHaveLength(5);
    const ackedFiles = failing.bodies[0]!.files;
    const ackedBuckets = ackedFiles.reduce((n, f) => n + f.buckets.length, 0);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(13 - ackedFiles.length);
    expect(lastSyncAt(ledgerPath)).toBeNull();

    const resumed = recordingFetch([], failing.server);
    const res = await syncUsage(cfg, opts(resumed.fetchFn));
    expect(res.uploaded).toBe(1201 - ackedBuckets);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
    expect(canonical(failing.server)).toEqual(canonical(await cleanServer()));
  });

  it('--rescan rebuilds', async () => {
    writeFiles(3, 4);
    writeCodexFile(home, { turns: 2 });
    const first = recordingFetch();
    const a = await syncUsage(cfg, opts(first.fetchFn));
    const again = recordingFetch([], first.server);
    const b = await syncUsage(cfg, opts(again.fetchFn, { rescan: true }));
    expect(b).toEqual(a);
    expect(canonical(again.server)).toEqual(canonical(await cleanServer()));
  });

  it('--rescan re-uploads a file emptied since the last sync (R27)', async () => {
    const path = writeClaudeFile(home, 'shrunk', { hours: 3 });
    writeFiles(2, 2);
    const rec = recordingFetch();
    await syncUsage(cfg, opts(rec.fetchFn));
    const key = rec.bodies[0]!.files.find((f) => f.buckets.length === 3)!.fileKey;
    writeFileSync(path, '');
    const rescan = recordingFetch([], rec.server);
    const res = await syncUsage(cfg, opts(rescan.fetchFn, { rescan: true }));
    expect(res.uploaded).toBe(4);
    const sent = rescan.bodies.flatMap((b) => b.files);
    expect(sent).toHaveLength(3);
    for (const f of sent) expect(f).toMatchObject({ seg: 0, segs: 1 });
    expect(sent.find((f) => f.fileKey === key)!.buckets).toEqual([]);
    expect(rec.server.rowsOf(key)).toEqual([]);
    expect(rec.server.fileState(key)).toMatchObject({ complete: true });
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
  });

  it('--rescan over an unreadable ledger rebuilds and re-uploads everything', async () => {
    writeFiles(1, 2);
    const rec = recordingFetch();
    await syncUsage(cfg, opts(rec.fetchFn));
    writeFileSync(ledgerPath, '{ not json');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await syncUsage(cfg, opts(rec.fetchFn, { rescan: true }));
    expect(res.uploaded).toBe(2);
    expect(existsSync(`${ledgerPath}.bak`)).toBe(true);
  });

  it('uploads an emptied file as one empty segment', async () => {
    const path = writeClaudeFile(home, 'gone', { hours: 3 });
    writeFiles(1, 2);
    const rec = recordingFetch();
    await syncUsage(cfg, opts(rec.fetchFn));
    const key = rec.bodies[0]!.files.find((f) => f.buckets.length === 3)!.fileKey;
    writeFileSync(path, '');
    const res = await syncUsage(cfg, opts(rec.fetchFn));
    expect(res.uploaded).toBe(0);
    expect(res.chunks).toBe(1);
    expect(rec.bodies[1]!.files).toEqual([
      { fileKey: key, source: 'claude', rev: expect.any(Number), hash: expect.any(String), seg: 0, segs: 1, buckets: [] },
    ]);
    expect(rec.server.rowsOf(key)).toEqual([]);
    expect(rec.server.fileState(key)).toMatchObject({ complete: true });
  });

  it('splits a file larger than chunkSize into segments of one rev and hash', async () => {
    writeClaudeFile(home, 'big', { hours: 1200 });
    const rec = recordingFetch();
    const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500 }));
    expect(res).toEqual({ uploaded: 1200, chunks: 3, filesRead: 1, rejected: 0 });
    expect(segShape(rec.bodies)).toEqual([[[0, 3, 500]], [[1, 3, 500]], [[2, 3, 200]]]);
    const entries = rec.bodies.map((b) => b.files[0]!);
    expect(new Set(entries.map((f) => f.fileKey)).size).toBe(1);
    expect(new Set(entries.map((f) => f.rev)).size).toBe(1);
    expect(new Set(entries.map((f) => f.hash)).size).toBe(1);
    expect(rec.server.rowsOf(entries[0]!.fileKey)).toHaveLength(1200);
    expect(rec.server.fileState(entries[0]!.fileKey)).toMatchObject({ complete: true });
  });

  it('splits 500 buckets with 3,900-byte project paths across requests under the byte budget (R35)', async () => {
    writeClaudeFile(home, 'long', { hours: 500, cwd: `/${'d'.repeat(3899)}`, projectDir: 'long-cwd' });
    writeClaudeFile(home, 'small', { hours: 2 });
    const rec = recordingFetch();
    const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500 }));
    expect(res).toMatchObject({ uploaded: 502, rejected: 0 });
    expect(rec.bodies.length).toBeGreaterThan(2);
    for (const body of rec.bodies) {
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
      expect(new Set(body.files.map((f) => f.fileKey)).size).toBe(body.files.length);
    }
    const longKey = rec.server.fileKeys().find((k) => rec.server.rowsOf(k).length === 500)!;
    expect(rec.server.rowsOf(longKey)[0]!.projectPath).toHaveLength(3900);
    for (const f of rec.server.state().files) expect(f.complete).toBe(true);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
  });

  it('packs small files around a split file without reordering its segments', async () => {
    writeClaudeFile(home, 'a-small', { hours: 3 });
    writeClaudeFile(home, 'b-big', { hours: 12 });
    writeClaudeFile(home, 'c-small', { hours: 2 });
    const rec = recordingFetch();
    const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 5 }));
    expect(res.uploaded).toBe(17);
    for (const body of rec.bodies) expect(body.files.reduce((n, f) => n + f.buckets.length, 0)).toBeLessThanOrEqual(5);
    const bigKey = rec.server.fileKeys().find((k) => rec.server.rowsOf(k).length === 12)!;
    const segments = rec.bodies.flatMap((b, i) => b.files.filter((f) => f.fileKey === bigKey).map((f) => ({ i, f })));
    expect(segments.map(({ f }) => [f.seg, f.segs, f.buckets.length])).toEqual([[0, 3, 5], [1, 3, 5], [2, 3, 2]]);
    const requests = segments.map(({ i }) => i);
    expect(requests).toEqual(requests.map((_, k) => requests[0]! + k));
    for (const body of rec.bodies) for (const f of body.files) if (f.fileKey !== bigKey) expect(f).toMatchObject({ seg: 0, segs: 1 });
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
  });

  it('a failure mid-file leaves it incomplete on the server and the re-run sends it whole', async () => {
    writeClaudeFile(home, 'big', { hours: 1200 });
    const failing = recordingFetch([200, 503, 503, 503, 503]);
    await expect(syncUsage(cfg, opts(failing.fetchFn, { chunkSize: 500, retries: 3 }))).rejects.toThrow(/503/);
    const key = failing.bodies[0]!.files[0]!.fileKey;
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(1);
    expect(failing.server.rowsOf(key)).toHaveLength(500);
    expect(failing.server.fileState(key)).toMatchObject({ complete: false });

    const resumed = recordingFetch([], failing.server);
    const res = await syncUsage(cfg, opts(resumed.fetchFn, { chunkSize: 500 }));
    expect(res).toEqual({ uploaded: 1200, chunks: 3, filesRead: 0, rejected: 0 });
    expect(resumed.bodies.map((b) => b.files[0]!.seg)).toEqual([0, 1, 2]);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
    expect(failing.server.fileState(key)).toMatchObject({ complete: true });
    expect(canonical(failing.server)).toEqual(canonical(await cleanServer({ chunkSize: 500 })));
  });

  it('a new file truncated after a partial upload is replaced with an empty set (R27)', async () => {
    const path = writeClaudeFile(home, 'big', { hours: 1200 });
    const failing = recordingFetch([200, 503, 503, 503, 503]);
    await expect(syncUsage(cfg, opts(failing.fetchFn, { chunkSize: 500, retries: 3 }))).rejects.toThrow(/503/);
    const key = failing.bodies[0]!.files[0]!.fileKey;
    expect(failing.server.rowsOf(key)).toHaveLength(500);

    writeFileSync(path, '');
    const resumed = recordingFetch([], failing.server);
    const res = await syncUsage(cfg, opts(resumed.fetchFn, { chunkSize: 500 }));
    expect(res).toMatchObject({ uploaded: 0, chunks: 1 });
    expect(resumed.bodies[0]!.files).toEqual([
      { fileKey: key, source: 'claude', rev: expect.any(Number), hash: expect.any(String), seg: 0, segs: 1, buckets: [] },
    ]);
    expect(failing.server.rowsOf(key)).toEqual([]);
    expect(failing.server.fileState(key)).toMatchObject({ complete: true });
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
  });

  it('rejects a chunkSize that is not an integer from 1 to 500', async () => {
    for (const chunkSize of [0, -1, 1.5, Number.NaN, 501]) {
      await expect(syncUsage(cfg, opts(recordingFetch().fetchFn, { chunkSize }))).rejects.toThrow(/chunkSize/);
    }
  });

  describe('server truth (R31)', () => {
    it('rev is now×1000 plus a random 0..999, above lastRev and every server rev', async () => {
      writeFiles(2, 2);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn, { now: () => 5, random: () => 7 }));
      expect(rec.bodies[0]!.files.map((f) => f.rev)).toEqual([5_007, 5_007]);
      expect(Ledger.load(ledgerPath).lastRev()).toBe(5_007);

      // The clock went back: one past lastRev.
      writeClaudeFile(home, 's00', { hours: 3 });
      await syncUsage(cfg, opts(rec.fetchFn, { now: () => 4, random: () => 0 }));
      expect(rec.bodies[1]!.files.map((f) => f.rev)).toEqual([5_008]);

      // The server holds a higher rev (here, for a file this ledger doesn't know): one past it.
      rec.server.apply({ files: [{ fileKey: 'f'.repeat(16), source: 'claude', rev: 9_000, hash: 'h', seg: 0, segs: 1, buckets: [] }] });
      writeClaudeFile(home, 's01', { hours: 3 });
      await syncUsage(cfg, opts(rec.fetchFn, { now: () => 6, random: () => 0 }));
      expect(rec.bodies[2]!.files.map((f) => f.rev)).toEqual([9_001]);
      await syncUsage(cfg, opts(rec.fetchFn, { now: () => 6, random: () => 0 }));
      expect(Ledger.load(ledgerPath).lastRev()).toBe(9_002); // a run with nothing to send still advances
    });

    it('saves lastRev before the first upload', async () => {
      writeFiles(1, 1);
      let seen: number | undefined;
      const rec = recordingFetch([], new SimServer(), { before: () => void (seen = Ledger.load(ledgerPath).lastRev()) });
      await syncUsage(cfg, opts(rec.fetchFn, { now: () => 7, random: () => 1 }));
      expect(seen).toBe(7_001);
    });

    it('re-sends a file the server holds incomplete, even after a stale save marked it clean (finding 1)', async () => {
      writeClaudeFile(home, 'a', { hours: 2 });
      writeClaudeFile(home, 'b', { hours: 600 });
      const server = new SimServer();
      await syncUsage(cfg, opts(recordingFetch([], server).fetchFn, { now: () => 1_000 }));
      writeClaudeFile(home, 'a', { hours: 3 }); // A changes, B doesn't

      // The older run uploads A. While that request is in flight, a newer --rescan replaces B's first
      // segment and fails before its second.
      const rescan = recordingFetch([200, 200, 503], server);
      const older = recordingFetch([], server, {
        before: async (_body, call) => {
          if (call !== 0) return;
          await expect(syncUsage(cfg, opts(rescan.fetchFn, { rescan: true, retries: 0, now: () => 3_000 }))).rejects.toThrow(/503/);
        },
      });
      const res = await syncUsage(cfg, opts(older.fetchFn, { now: () => 2_000 }));
      expect(older.bodies.map((b) => b.files.map((f) => f.buckets.length))).toEqual([[3]]); // A only
      expect(segShape(rescan.bodies)).toEqual([[[0, 1, 3]], [[0, 2, 500]], [[1, 2, 100]]]);
      const bKey = rescan.bodies[1]!.files[0]!.fileKey;
      expect(res.rejected).toBe(1); // A was already written by the newer rescan
      expect(server.fileState(bKey)).toMatchObject({ complete: false });
      expect(server.rowsOf(bKey)).toHaveLength(500);

      // The older run saved last: its cache has B clean. The server's state wins.
      const next = recordingFetch([], server);
      const after = await syncUsage(cfg, opts(next.fetchFn, { now: () => 4_000 }));
      expect(after).toMatchObject({ uploaded: 600, rejected: 0 });
      expect(next.bodies.flatMap((b) => b.files.map((f) => f.fileKey))).toEqual([bKey, bKey]);
      expect(server.fileState(bKey)).toMatchObject({ complete: true });
      expect(canonical(server)).toEqual(canonical(await cleanServer()));
      expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
    });

    it('two runs from the same lastRev in the same ms get distinct revs, and the next sync repairs the server', async () => {
      writeClaudeFile(home, 'f', { hours: 1 });
      const server = new SimServer();
      await syncUsage(cfg, opts(recordingFetch([], server).fetchFn, { now: () => 1_000, random: () => 0 }));
      writeClaudeFile(home, 'f', { hours: 2 });
      const snapshot = readFileSync(ledgerPath, 'utf8'); // the ledger both runs load

      let yLanded!: () => void;
      const yApplied = new Promise<void>((r) => (yLanded = r));
      let releaseY!: () => void;
      const yMayAnswer = new Promise<void>((r) => (releaseY = r));
      const yFetch = recordingFetch([], server, {
        after: async () => {
          yLanded();
          await yMayAnswer;
        },
      });
      let y: ReturnType<typeof syncUsage> | undefined;
      const xFetch = recordingFetch([], server, {
        before: async () => {
          // Y loaded the same ledger before X saved; meanwhile the log grew. Y's upload lands
          // first, X's stale one after it, and Y saves its clean ledger last.
          writeFileSync(ledgerPath, snapshot);
          writeClaudeFile(home, 'f', { hours: 3 });
          y = syncUsage(cfg, opts(yFetch.fetchFn, { now: () => 2_000, random: () => 3 }));
          await yApplied;
        },
      });
      const x = await syncUsage(cfg, opts(xFetch.fetchFn, { now: () => 2_000, random: () => 7 }));
      releaseY();
      const yRes = await y!;
      const xRev = xFetch.bodies[0]!.files[0]!.rev;
      const yRev = yFetch.bodies[0]!.files[0]!.rev;
      expect([xRev, yRev]).toEqual([2_000_007, 2_000_003]);
      expect(x.rejected + yRes.rejected).toBe(0);
      const key = xFetch.bodies[0]!.files[0]!.fileKey;
      expect(server.rowsOf(key)).toHaveLength(2); // X's stale set
      expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0); // Y's save: the cache says clean

      const next = recordingFetch([], server);
      const after = await syncUsage(cfg, opts(next.fetchFn, { now: () => 3_000, random: () => 0 }));
      expect(after).toMatchObject({ uploaded: 3, rejected: 0 });
      expect(next.bodies[0]!.files[0]!.rev).toBe(3_000_000);
      expect(canonical(server)).toEqual(canonical(await cleanServer()));
      expect(server.fileState(key)).toMatchObject({ rev: 3_000_000, complete: true });
    });

    it('an equal-rev collision with another hash is rejected, and the next sync converges (R32)', async () => {
      const path = writeClaudeFile(home, 'f', { hours: 2 });
      const server = new SimServer();
      await syncUsage(cfg, opts(recordingFetch([], server).fetchFn, { now: () => 1_000, random: () => 0 }));
      writeClaudeFile(home, 'f', { hours: 1 });
      const snapshot = readFileSync(ledgerPath, 'utf8'); // the ledger both runs load

      // X sends one row. Y read the same ledger and state, saw the file emptied, and drew the same
      // random offset in the same ms: the same rev. Y's empty set reaches the server after X's row.
      let yAtUpload!: () => void;
      const yReady = new Promise<void>((r) => (yAtUpload = r));
      let xLanded!: () => void;
      const xApplied = new Promise<void>((r) => (xLanded = r));
      const same = { now: () => 2_000, random: () => 5 };
      const yFetch = recordingFetch([], server, {
        before: async () => {
          yAtUpload();
          await xApplied;
        },
      });
      let y: ReturnType<typeof syncUsage> | undefined;
      const xFetch = recordingFetch([], server, {
        before: async () => {
          writeFileSync(ledgerPath, snapshot);
          writeFileSync(path, '');
          y = syncUsage(cfg, opts(yFetch.fetchFn, same));
          await yReady;
        },
        after: () => xLanded(),
      });
      const x = await syncUsage(cfg, opts(xFetch.fetchFn, same));
      const yRes = await y!;
      const key = xFetch.bodies[0]!.files[0]!.fileKey;
      expect(xFetch.bodies[0]!.files[0]!.rev).toBe(2_000_005);
      expect(yFetch.bodies[0]!.files[0]).toMatchObject({ rev: 2_000_005, buckets: [] });
      expect([x.rejected, yRes.rejected]).toEqual([0, 1]);
      expect(server.rowsOf(key)).toHaveLength(1);

      const next = recordingFetch([], server);
      const after = await syncUsage(cfg, opts(next.fetchFn, { now: () => 3_000, random: () => 0 }));
      expect(after).toMatchObject({ chunks: 1, rejected: 0 });
      expect(server.rowsOf(key)).toEqual([]);
      expect(canonical(server)).toEqual(canonical(await cleanServer()));
    });

    it('--rescan over a lost ledger empties a file the server still holds rows for (R32)', async () => {
      const path = writeClaudeFile(home, 'f', { hours: 1 });
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      const key = rec.bodies[0]!.files[0]!.fileKey;
      rmSync(ledgerPath);
      writeFileSync(path, '');
      const res = await syncUsage(cfg, opts(rec.fetchFn, { rescan: true }));
      expect(res).toMatchObject({ chunks: 1, rejected: 0 });
      expect(rec.bodies[1]!.files).toEqual([expect.objectContaining({ fileKey: key, buckets: [] })]);
      expect(rec.server.rowsOf(key)).toEqual([]);
    });

    it('compacts only a file the server confirmed this run: a cold emptied file is sent first (R32)', async () => {
      const path = writeClaudeFile(home, 'f', { hours: 1 });
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      const key = rec.bodies[0]!.files[0]!.fileKey;
      // The ledger is lost and the file emptied ten days ago; the server still has its old row.
      rmSync(ledgerPath);
      writeFileSync(path, '');
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3_600_000);
      utimesSync(path, tenDaysAgo, tenDaysAgo);
      const res = await syncUsage(cfg, opts(rec.fetchFn));
      expect(res).toMatchObject({ chunks: 1, rejected: 0 });
      expect(rec.bodies[1]!.files).toEqual([expect.objectContaining({ fileKey: key, buckets: [] })]);
      expect(rec.server.rowsOf(key)).toEqual([]);
      expect(Ledger.load(ledgerPath).stats()).toMatchObject({ files: 1, buckets: 0 });
      expect(Ledger.load(ledgerPath).file(path)?.buckets).toEqual({}); // not compacted yet: confirmed next run

      await syncUsage(cfg, opts(rec.fetchFn));
      expect(rec.bodies).toHaveLength(2);
      expect(Ledger.load(ledgerPath).file(path)?.buckets).toBeNull(); // confirmed, so compacted
    });

    it('refuses a rev above Number.MAX_SAFE_INTEGER before sending anything (R32)', async () => {
      writeFiles(1, 1);
      const rec = recordingFetch();
      const top = Number.MAX_SAFE_INTEGER;
      rec.server.apply({ files: [{ fileKey: 'f'.repeat(16), source: 'claude', rev: top - 1, hash: 'h', seg: 0, segs: 1, buckets: [] }] });
      await syncUsage(cfg, opts(rec.fetchFn));
      expect(rec.bodies[0]!.files[0]!.rev).toBe(top); // MAX_SAFE_INTEGER itself is still a valid rev

      writeFiles(1, 2);
      await expect(syncUsage(cfg, opts(rec.fetchFn))).rejects.toThrow(/rev .*exceeds Number\.MAX_SAFE_INTEGER/);
      expect(rec.bodies).toHaveLength(1);
    });

    it('a delayed duplicate of seg 0 arriving after seg 1 at the same rev keeps both segments', async () => {
      writeClaudeFile(home, 'big', { hours: 1200 });
      let delayed: { files: WireFile[] } | undefined;
      const rec = recordingFetch([503], new SimServer(), {
        before: (body, call) => {
          if (call === 0) delayed = body; // the first attempt stalls in the network...
          if (call === 3) rec.server.apply(delayed!); // ...and reaches the server after seg 1
        },
      });
      const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500, retries: 1 }));
      expect(res).toMatchObject({ uploaded: 1200, rejected: 0 });
      expect(rec.bodies.map((b) => b.files[0]!.seg)).toEqual([0, 0, 1, 2]);
      const key = delayed!.files[0]!.fileKey;
      expect(rec.server.rowsOf(key)).toHaveLength(1200);
      expect(rec.server.fileState(key)).toMatchObject({ complete: true });
      expect(canonical(rec.server)).toEqual(canonical(await cleanServer({ chunkSize: 500 })));
    });

    it('an entry below the server rev is rejected without error, and the next sync goes above it', async () => {
      writeClaudeFile(home, 'f', { hours: 2 });
      const newerRev = 10 ** 15; // a run whose clock is far ahead of this one's
      const rec = recordingFetch([], new SimServer(), {
        // Between this run's state fetch and its upload, a newer run wrote the file (with other content).
        before: (body, call) => {
          if (call === 0) rec.server.apply({ files: [{ ...body.files[0]!, rev: newerRev, hash: 'other', buckets: [] }] });
        },
      });
      const res = await syncUsage(cfg, opts(rec.fetchFn, { now: () => 1_000 }));
      expect(res).toEqual({ uploaded: 0, chunks: 1, filesRead: 1, rejected: 1 });
      const sent = rec.bodies[0]!.files[0]!;
      expect(rec.server.fileState(sent.fileKey)).toMatchObject({ rev: newerRev });
      expect(rec.server.rowsOf(sent.fileKey)).toEqual([]); // the newer run's rows, untouched
      expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(1);

      // The server's hash isn't this file's: re-sent at one past the server's rev, and accepted.
      const res2 = await syncUsage(cfg, opts(rec.fetchFn, { now: () => 2_000 }));
      expect(res2).toMatchObject({ uploaded: 2, rejected: 0 });
      expect(rec.bodies[1]!.files[0]!.rev).toBe(newerRev + 1);
      expect(canonical(rec.server)).toEqual(canonical(await cleanServer()));
    });

    it('stops sending a file once one of its segments is rejected', async () => {
      writeClaudeFile(home, 'a-big', { hours: 1200 });
      writeClaudeFile(home, 'b-small', { hours: 2 });
      const rec = recordingFetch([], new SimServer(), {
        before: (body, call) => {
          // A newer run rewrote the big file after this run's first segment landed.
          if (call === 1) rec.server.apply({ files: [{ ...body.files[0]!, rev: Number.MAX_SAFE_INTEGER, seg: 0, segs: 1, buckets: [] }] });
        },
      });
      const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500 }));
      const bigKey = rec.bodies[0]!.files[0]!.fileKey;
      expect(rec.bodies.map((b) => b.files.map((f) => [f.fileKey === bigKey ? 'big' : 'small', f.seg]))).toEqual([
        [['big', 0]],
        [['big', 1]],
        [['small', 0]], // the big file's third segment is not sent
      ]);
      expect(res).toEqual({ uploaded: 502, chunks: 3, filesRead: 2, rejected: 1 });
      expect(Ledger.load(ledgerPath).dirtyFiles().map((f) => f.fileKey)).toEqual([bigKey]);
    });

    it('a retry at the same rev adds no duplicates', async () => {
      writeClaudeFile(home, 'big', { hours: 1200 });
      // Every request is applied once with its response lost, then retried at the same rev.
      const rec = recordingFetch(['lost', 200, 'lost', 200, 'lost', 200]);
      const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500, retries: 3 }));
      expect(res).toEqual({ uploaded: 1200, chunks: 3, filesRead: 1, rejected: 0 });
      expect(rec.bodies).toHaveLength(6);
      expect(canonical(rec.server)).toEqual(canonical(await cleanServer({ chunkSize: 500 })));
    });

    it('a deleted file is re-sent while the server lacks it, and dropped once the server confirms it', async () => {
      const path = writeClaudeFile(home, 'gone', { hours: 2 });
      await syncUsage(cfg, opts(recordingFetch().fetchFn));
      unlinkSync(path);
      // The cache says acknowledged, but this server never got it.
      const rec = recordingFetch();
      const res = await syncUsage(cfg, opts(rec.fetchFn));
      expect(res).toMatchObject({ uploaded: 2, chunks: 1 });
      expect(Ledger.load(ledgerPath).stats().files).toBe(1); // kept until the server confirms

      const again = await syncUsage(cfg, opts(rec.fetchFn));
      expect(again).toMatchObject({ uploaded: 0, chunks: 0 });
      expect(Ledger.load(ledgerPath).stats().files).toBe(0);
      expect(rec.server.rowsOf(rec.bodies[0]!.files[0]!.fileKey)).toHaveLength(2); // the server keeps its rows
    });

    it('re-reads and re-sends a compacted file the server does not confirm', async () => {
      writeFiles(2, 3);
      const first = recordingFetch();
      await syncUsage(cfg, opts(first.fetchFn));
      const compact = { scan: { env: logEnv(home), home, now: Date.now() + COLD_MS + 60_000 } };
      await syncUsage(cfg, opts(first.fetchFn, compact));
      expect(Ledger.load(ledgerPath).stats()).toMatchObject({ files: 2, buckets: 0 }); // compacted

      const other = recordingFetch();
      const res = await syncUsage(cfg, opts(other.fetchFn));
      expect(res).toMatchObject({ uploaded: 6, filesRead: 2 });
      expect(canonical(other.server)).toEqual(canonical(first.server));
    });

    it('judges files first seen in this scan by the server too: a rebuilt ledger re-sends nothing held', async () => {
      writeFiles(2, 3);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      writeFileSync(ledgerPath, '{ not json');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      writeClaudeFile(home, 's00', { hours: 4 }); // one file changed meanwhile
      const res = await syncUsage(cfg, opts(rec.fetchFn));
      expect(res).toMatchObject({ uploaded: 4, chunks: 1, filesRead: 2 });
      expect(rec.bodies[1]!.files).toHaveLength(1);
      expect(canonical(rec.server)).toEqual(canonical(await cleanServer()));
    });

    it('leaves alone files the server has that the ledger does not know', async () => {
      writeFiles(1, 2);
      const rec = recordingFetch();
      const stranger = { fileKey: 'e'.repeat(16), source: 'claude', rev: 1, hash: 'h', seg: 0, segs: 2, buckets: [] };
      rec.server.apply({ files: [stranger] });
      await syncUsage(cfg, opts(rec.fetchFn));
      expect(rec.bodies.flatMap((b) => b.files.map((f) => f.fileKey))).not.toContain(stranger.fileKey);
      expect(rec.server.fileState(stranger.fileKey)).toMatchObject({ rev: 1, complete: false });
    });

    it('fails without uploading when the state request fails', async () => {
      writeFiles(1, 2);
      const rec = recordingFetch([], new SimServer(), { stateStatuses: [503, 503] });
      await expect(syncUsage(cfg, opts(rec.fetchFn, { retries: 1 }))).rejects.toThrow(/503/);
      expect(rec.bodies).toHaveLength(0);
      expect(lastSyncAt(ledgerPath)).toBeNull();
    });

    it('fails on a state response that is not a files list', async () => {
      writeFiles(1, 1);
      const fetchFn = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
      await expect(syncUsage(cfg, opts(fetchFn))).rejects.toThrow(/unexpected response from \/ingest\/state/);
    });

    it('treats a segment missing from the response as not accepted', async () => {
      writeFiles(1, 1);
      const fetchFn = (async () => new Response(JSON.stringify({ files: [] }), { status: 200 })) as unknown as typeof fetch;
      const res = await syncUsage(cfg, opts(fetchFn));
      expect(res.rejected).toBe(1);
      expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(1);
    });

    it('fails on an upload response without a files list', async () => {
      writeFiles(1, 1);
      const fetchFn = (async (url: string | URL) =>
        new Response(String(url).endsWith('/ingest/state') ? '{"files":[]}' : '{}', { status: 200 })) as unknown as typeof fetch;
      await expect(syncUsage(cfg, opts(fetchFn))).rejects.toThrow(/unexpected response from \/ingest\/usage/);
      expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(1);
    });
  });

  it('4xx not retried', async () => {
    writeFiles(1, 2);
    const rec = recordingFetch([400]);
    await expect(syncUsage(cfg, opts(rec.fetchFn, { retries: 3 }))).rejects.toThrow(/400/);
    expect(rec.bodies).toHaveLength(1);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(1);
  });

  it('redacts project paths when cfg.redactProjects is set, and hashes the redacted set', async () => {
    writeClaudeFile(home, 's1', { hours: 1, cwd: '/work/secret' });
    const rec = recordingFetch();
    const redacted = { ...cfg, redactProjects: true };
    await syncUsage(redacted, opts(rec.fetchFn));
    const body = JSON.stringify(rec.bodies[0]);
    expect(body).not.toContain('secret');
    expect(rec.bodies[0]!.files[0]!.buckets[0]!.projectPath).toMatch(/^[0-9a-f]{64}$/);
    // The server's hash matches the local hash of the redacted view: nothing to re-send.
    expect(await syncUsage(redacted, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, chunks: 0 });
  });

  describe('Pi', () => {
    const T = Date.parse('2026-10-08T11:05:00.000Z');
    const reply = (responseId: string, ts: number, output: number) => ({ responseId, ts, output });

    it.each([
      ['a', 'b'],
      ['b', 'a'],
    ] as const)('a forked reply counts once, under the earlier-discovered file (%s seen first)', async (early, late) => {
      const replies = {
        a: [reply('resp_1', T, 10), reply('resp_a', T + 60_000, 3)],
        b: [reply('resp_1', T, 10), reply('resp_b', T + 60_000, 2)],
      };
      const own = { a: 3, b: 2 };
      const rec = recordingFetch();
      const first = writePiFile(home, early, { replies: replies[early] });
      await syncUsage(cfg, opts(rec.fetchFn));
      const second = writePiFile(home, late, { replies: replies[late] });
      await syncUsage(cfg, opts(rec.fetchFn));
      const outputOf = (path: string) => rec.server.rowsOf(fileKeyOf(piFileId(path))).reduce((n, b) => n + Number(b['output']), 0);
      expect(outputOf(first)).toBe(10 + own[early]);
      expect(outputOf(second)).toBe(own[late]);
      expect(rec.server.totalTokens()).toBe(3 + 10 + 3 + 2); // one input token per reply counted
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
    });

    // Claude's key is `${message.id}:${requestId}`. With id `pi:resp_1` it is exactly Pi's key
    // `pi:${responseId}:${ts}`; with `pi\0pi:resp_1` it is a NUL-joined, source-tagged form of it.
    it.each([
      ['claude', 'pi:resp_1'],
      ['pi', 'pi:resp_1'],
      ['claude', 'pi\0pi:resp_1'],
      ['pi', 'pi\0pi:resp_1'],
    ] as const)(
      'a Claude reply and a Pi reply with colliding key strings both count (%s seen first, Claude id %j)',
      async (early, claudeId) => {
        const writeClaude = () => {
          const dir = join(home, '.claude', 'projects', '-Users-x-repo');
          mkdirSync(dir, { recursive: true });
          const line = JSON.stringify({
            type: 'assistant',
            timestamp: new Date(T).toISOString(),
            sessionId: 'sess-1',
            cwd: '/Users/x/repo',
            requestId: String(T),
            message: { id: claudeId, model: 'claude-x', usage: { input_tokens: 1, output_tokens: 7 } },
          });
          writeFileSync(join(dir, 'a.jsonl'), `${line}\n`);
        };
        const writePi = () => writePiFile(home, 'z', { replies: [reply('resp_1', T, 10)] });
        const rec = recordingFetch();
        (early === 'claude' ? writeClaude : writePi)();
        await syncUsage(cfg, opts(rec.fetchFn));
        (early === 'claude' ? writePi : writeClaude)();
        await syncUsage(cfg, opts(rec.fetchFn));
        expect(rec.server.totalTokens()).toBe(1 + 7 + 1 + 10);
        expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
        expect(rec.server.totalTokens()).toBe(1 + 7 + 1 + 10);
      },
    );

    it('I2: --source pi lets the fork take over a reply its owner dropped', async () => {
      writePiFile(home, 'a', { replies: [reply('resp_1', T, 10)] });
      writePiFile(home, 'b', { replies: [reply('resp_1', T, 10)] });
      const piOnly = { sources: ['pi' as const] };
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn, piOnly));
      expect(rec.server.totalTokens()).toBe(11);
      writePiFile(home, 'a', { replies: [] });
      await syncUsage(cfg, opts(rec.fetchFn, piOnly));
      expect(rec.server.totalTokens()).toBe(11);
      expect(await syncUsage(cfg, opts(rec.fetchFn, piOnly))).toMatchObject({ uploaded: 0, filesRead: 0 });
      expect(rec.server.totalTokens()).toBe(11);
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
      expect(rec.server.totalTokens()).toBe(11);
    });

    it('uploads a Pi bucket with the session uuid as its legacy id', async () => {
      const uuid = '01a11b54-501b-7667-a4f2-7c59ee5b6f82';
      writePiFile(home, `2026-10-08T11-44-32-796Z_${uuid}`, { cwd: '/w/repo', replies: [reply('resp_1', T, 10)] });
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      const files = rec.bodies[0]!.files;
      expect(files.map((f) => f.source)).toEqual(['pi']);
      expect(files[0]!.buckets).toEqual([
        {
          hour: '2026-10-08T11',
          sessionId: uuid,
          model: 'pi-model',
          speed: 'standard',
          projectPath: '-w-repo',
          input: 1,
          cacheRead: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          output: 10,
          reasoning: 0,
          requests: 1,
          legacyIds: [uuid],
        },
      ]);
    });
  });

  describe('OpenCode', () => {
    const SESSIONS = [
      { id: 'ses_a', directory: '/w/a', replies: 2 },
      { id: 'ses_b', directory: '/w/b', replies: 1 },
    ];
    const A = fileKeyOf('opencode:ses_a');
    const B = fileKeyOf('opencode:ses_b');
    const withScan = (fetchFn: typeof fetch, scan: Partial<SyncOpts['scan']>, extra: Partial<SyncOpts> = {}) =>
      opts(fetchFn, { ...extra, scan: { ...opts(fetchFn).scan, ...scan } });
    const skippedLogs = () => logs.filter((m) => m.startsWith('Skipped OpenCode usage:'));
    const opencodeIds = () => Ledger.load(ledgerPath).fileIds().filter((id) => id.startsWith('opencode:')).sort();

    it('uploads one file per session, its buckets under the session id and directory', async () => {
      writeOpenCodeDb(home, SESSIONS);
      const rec = recordingFetch();
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 2, filesRead: 2, rejected: 0 });
      const files = new Map(rec.bodies[0]!.files.map((f) => [f.fileKey, f]));
      expect([...files.keys()].sort()).toEqual([A, B].sort());
      const bucket = { hour: '2026-10-08T11', model: 'gpt-x', speed: 'standard', cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 0 };
      expect(files.get(A)).toMatchObject({
        source: 'opencode',
        buckets: [{ ...bucket, sessionId: 'ses_a', projectPath: '-w-a', input: 2, output: 20, requests: 2, legacyIds: ['ses_a'] }],
      });
      expect(files.get(B)).toMatchObject({
        source: 'opencode',
        buckets: [{ ...bucket, sessionId: 'ses_b', projectPath: '-w-b', input: 1, output: 10, requests: 1, legacyIds: ['ses_b'] }],
      });
      expect(skippedLogs()).toEqual([]);
    });

    it('sends nothing and reads nothing when no session changed', async () => {
      writeOpenCodeDb(home, SESSIONS);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toEqual({ uploaded: 0, chunks: 0, filesRead: 0, rejected: 0 });
      expect(rec.bodies).toHaveLength(1);
    });

    it('re-uploads only the session that gained a row', async () => {
      const db = writeOpenCodeDb(home, SESSIONS);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      addOpenCodeReply(db, 'ses_a', 3);
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 1, filesRead: 1 });
      expect(rec.bodies[1]!.files.map((f) => f.fileKey)).toEqual([A]);
      expect(rec.server.rowsOf(A)).toMatchObject([{ output: 30, requests: 3 }]);
    });

    it('drops a session deleted from the database, keeping its server rows', async () => {
      const db = writeOpenCodeDb(home, SESSIONS);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      deleteOpenCodeSession(db, 'ses_b');
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
      expect(opencodeIds()).toEqual(['opencode:ses_a']);
      expect(rec.server.rowsOf(B)).toHaveLength(1);
      expect(rec.bodies).toHaveLength(1);
      expect(Ledger.load(ledgerPath).dirtyFiles()).toEqual([]);
    });

    it('I4: an old-layout session emptied of its messages uploads an empty replacement', async () => {
      const dir = join(home, '.local', 'share', 'opencode');
      mkdirSync(dir, { recursive: true });
      const db = join(dir, 'opencode.db');
      const at = Date.parse('2026-10-08T11:05:00.000Z');
      const data = oldAssistant({ cwd: '/w/a', created: at, tokens: { input: 1, output: 10 } });
      createOldDb(db, [{ id: 'm1', sessionId: 'ses_a', timeCreated: at, timeUpdated: at, data }], {
        sessions: [{ id: 'ses_a', directory: '/w/a' }],
      });
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      expect(rec.server.totalTokens()).toBe(11);
      const w = openWritable(db);
      w.prepare('DELETE FROM message WHERE id = ?').run('m1');
      w.close();
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, chunks: 1, filesRead: 1 });
      expect(rec.server.totalTokens()).toBe(0);
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
      expect(rec.server.totalTokens()).toBe(0);
      expect(opencodeIds()).toEqual(['opencode:ses_a']);
    });

    it('C1: a session deleted mid-scan keeps its uploaded rows', async () => {
      const db = writeOpenCodeDb(home, SESSIONS);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      expect(rec.server.totalTokens()).toBe(33);
      // ses_b changes, so this scan reads its rows; just before that, another connection deletes it.
      const w = openWritable(db);
      w.prepare('UPDATE session_v2 SET time_updated = time_updated + 1 WHERE id = ?').run('ses_b');
      w.close();
      let deleted = false;
      const sqlite = interceptSqlite((sql) => {
        if (deleted || !sql.startsWith('SELECT data')) return;
        deleted = true;
        deleteOpenCodeSession(db, 'ses_b');
      });
      await syncUsage(cfg, withScan(rec.fetchFn, { sqlite }));
      expect(deleted).toBe(true);
      // This scan saw ses_b as it was when the scan began.
      expect(opencodeIds()).toEqual(['opencode:ses_a', 'opencode:ses_b']);
      expect(rec.server.rowsOf(B)).toMatchObject([{ input: 1, output: 10 }]);
      expect(rec.server.totalTokens()).toBe(33);
      // The next scan finds it gone: dropped, its server rows kept.
      await syncUsage(cfg, opts(rec.fetchFn));
      expect(opencodeIds()).toEqual(['opencode:ses_a']);
      expect(rec.server.totalTokens()).toBe(33);
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
      expect(rec.server.totalTokens()).toBe(33);
    });

    describe('I1: a fork whose parent is deleted', () => {
      const at = Date.parse('2026-10-08T11:05:00.000Z');
      const row = (sessionId: string, id: string, seq: number): V2Message => ({
        id,
        sessionId,
        type: 'assistant',
        seq,
        timeCreated: at + seq,
        timeUpdated: at + seq,
        data: v2Assistant({ created: at + seq, tokens: { input: 1, output: 10 } }),
      });
      /** ses_p has one reply; ses_f copied it (seq 1) through msg_p1 and added one of its own (seq 2). */
      const writeForked = () => {
        const dir = join(home, '.local', 'share', 'opencode');
        mkdirSync(dir, { recursive: true });
        const db = join(dir, 'opencode.db');
        createV2Db(
          db,
          [
            { id: 'ses_p', directory: '/w/p', timeUpdated: at },
            {
              id: 'ses_f',
              directory: '/w/f',
              timeUpdated: at,
              forkSessionId: 'ses_p',
              forkBoundary: JSON.stringify({ type: 'through', messageID: 'msg_p1' }),
            },
          ],
          [row('ses_p', 'msg_p1', 1), row('ses_f', 'msg_f1', 1), row('ses_f', 'msg_f2', 2)],
        );
        return db;
      };

      it('keeps the cutoff it resolved, so the copied reply is never counted twice', async () => {
        const db = writeForked();
        const rec = recordingFetch();
        await syncUsage(cfg, opts(rec.fetchFn));
        expect(rec.server.totalTokens()).toBe(22);
        deleteOpenCodeSession(db, 'ses_p');
        await syncUsage(cfg, opts(rec.fetchFn));
        expect(opencodeIds()).toEqual(['opencode:ses_f']);
        expect(rec.server.totalTokens()).toBe(22);
        expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
        expect(rec.server.totalTokens()).toBe(22);
        // A new reply in the fork is read with the stored cutoff: only it is added.
        const w = openWritable(db);
        insertV2Message(w, row('ses_f', 'msg_f3', 3));
        w.close();
        expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ filesRead: 1 });
        expect(rec.server.totalTokens()).toBe(33);
        expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 0, filesRead: 0 });
        expect(rec.server.totalTokens()).toBe(33);
      });

      it('keeps it through compaction and --rescan', async () => {
        const db = writeForked();
        const rec = recordingFetch();
        const cold = { now: at + 30 * 24 * 3_600_000 };
        await syncUsage(cfg, withScan(rec.fetchFn, cold));
        await syncUsage(cfg, withScan(rec.fetchFn, cold));
        expect(Ledger.load(ledgerPath).file('opencode:ses_f')!.buckets).toBeNull();
        deleteOpenCodeSession(db, 'ses_p');
        await syncUsage(cfg, withScan(rec.fetchFn, cold, { rescan: true }));
        expect(opencodeIds()).toEqual(['opencode:ses_f']);
        expect(rec.server.totalTokens()).toBe(22);
        expect(await syncUsage(cfg, withScan(rec.fetchFn, cold))).toMatchObject({ uploaded: 0, filesRead: 0 });
        expect(rec.server.totalTokens()).toBe(22);
      });
    });

    it('Review Focus 1: a corrupt database is skipped with one log line; its entries stay and Claude still syncs', async () => {
      const db = writeOpenCodeDb(home, SESSIONS);
      writeClaudeFile(home, 's1', { hours: 1 });
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      for (const side of ['-wal', '-shm']) rmSync(db + side, { force: true });
      writeFileSync(db, Buffer.alloc(8192, 0xa7));
      const s2 = writeClaudeFile(home, 's2', { hours: 1 });
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toMatchObject({ uploaded: 1, filesRead: 1 });
      expect(skippedLogs()).toHaveLength(1);
      expect(rec.bodies[1]!.files.map((f) => f.fileKey)).toEqual([fileKeyOf(s2)]);
      const ledger = Ledger.load(ledgerPath);
      expect(ledger.file('opencode:ses_a')).toBeDefined();
      expect(ledger.file('opencode:ses_b')).toBeDefined();
      expect(rec.server.rowsOf(A)).toHaveLength(1);
      expect(rec.server.rowsOf(B)).toHaveLength(1);
    });

    it('Review Focus 2: without node:sqlite, the other sources sync and OpenCode entries are kept', async () => {
      writeOpenCodeDb(home, SESSIONS);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      writeClaudeFile(home, 's1', { hours: 1 });
      writeCodexFile(home, { turns: 1 });
      writePiFile(home, 'p1', { replies: [{ responseId: 'resp_1', ts: Date.parse('2026-10-08T11:05:00.000Z') }] });
      expect(await syncUsage(cfg, withScan(rec.fetchFn, { sqlite: null }))).toMatchObject({ filesRead: 3 });
      expect(skippedLogs()).toHaveLength(1);
      expect(rec.bodies[1]!.files.map((f) => f.source).sort()).toEqual(['claude', 'codex', 'pi']);
      expect(opencodeIds()).toEqual(['opencode:ses_a', 'opencode:ses_b']);
    });

    it('--source opencode reads only the database', async () => {
      writeOpenCodeDb(home, SESSIONS);
      writeClaudeFile(home, 's1', { hours: 1 });
      const rec = recordingFetch();
      expect(await syncUsage(cfg, opts(rec.fetchFn, { sources: ['opencode'] }))).toMatchObject({ filesRead: 2 });
      expect(rec.bodies[0]!.files.map((f) => f.source)).toEqual(['opencode', 'opencode']);
      expect(Ledger.load(ledgerPath).fileIds().sort()).toEqual(['opencode:ses_a', 'opencode:ses_b']);
    });

    it('--source claude never opens the database', async () => {
      writeOpenCodeDb(home, SESSIONS);
      const s1 = writeClaudeFile(home, 's1', { hours: 1 });
      const throwing = {
        DatabaseSync: class {
          constructor() {
            throw new Error('opened the OpenCode database');
          }
        },
      } as unknown as SqliteModule;
      const rec = recordingFetch();
      const sync = await syncUsage(cfg, withScan(rec.fetchFn, { sqlite: throwing }, { sources: ['claude'] }));
      expect(sync).toMatchObject({ filesRead: 1 });
      expect(rec.bodies[0]!.files.map((f) => f.fileKey)).toEqual([fileKeyOf(s1)]);
      expect(skippedLogs()).toEqual([]);
      // The stub does throw once the scan reads OpenCode.
      await syncUsage(cfg, withScan(rec.fetchFn, { sqlite: throwing }));
      expect(skippedLogs()).toEqual(['Skipped OpenCode usage: opened the OpenCode database']);
    });

    it('--rescan re-reads and re-uploads every session', async () => {
      writeOpenCodeDb(home, SESSIONS);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      expect(await syncUsage(cfg, opts(rec.fetchFn, { rescan: true }))).toMatchObject({ uploaded: 2, filesRead: 2 });
      expect(rec.bodies[1]!.files.map((f) => f.fileKey).sort()).toEqual([A, B].sort());
    });

    it("keeps sessions recorded from another database's path when OPENCODE_DATA_DIR switches", async () => {
      writeOpenCodeDb(home, SESSIONS);
      const otherDir = join(home, 'other-opencode');
      writeOpenCodeDb(home, [{ id: 'ses_c', replies: 1 }], otherDir);
      const rec = recordingFetch();
      await syncUsage(cfg, opts(rec.fetchFn));
      const other = withScan(rec.fetchFn, { env: { ...logEnv(home), OPENCODE_DATA_DIR: otherDir } });
      expect(await syncUsage(cfg, other)).toMatchObject({ uploaded: 1, filesRead: 1 });
      expect(rec.bodies[1]!.files.map((f) => f.fileKey)).toEqual([fileKeyOf('opencode:ses_c')]);
      expect(opencodeIds()).toEqual(['opencode:ses_a', 'opencode:ses_b', 'opencode:ses_c']);
      // Back: the unchanged sessions aren't re-read or re-sent, and ses_c keeps its entry.
      expect(await syncUsage(cfg, opts(rec.fetchFn))).toEqual({ uploaded: 0, chunks: 0, filesRead: 0, rejected: 0 });
      expect(rec.bodies).toHaveLength(2);
      expect(opencodeIds()).toEqual(['opencode:ses_a', 'opencode:ses_b', 'opencode:ses_c']);
      expect(skippedLogs()).toEqual([]);
    });
  });
});

describe('chunkFiles', () => {
  const bucket = (i: number, pathBytes = 8): UsageBucket => ({
    source: 'claude',
    hour: `2026-07-01T${String(i % 24).padStart(2, '0')}`,
    sessionId: `s${i}`,
    model: 'claude-x',
    speed: 'standard',
    projectPath: 'p'.repeat(pathBytes),
    tokens: { input: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1, reasoning: 0 },
    requests: 1,
    legacyIds: [],
  });
  const file = (n: number, key = `k${n}`, pathBytes?: number): DirtyFile => ({
    fileKey: key,
    source: 'claude',
    buckets: Array.from({ length: n }, (_, i) => bucket(i, pathBytes)),
  });
  /** The exact body bytes of a chunk, at the widest rev a sync can use. */
  const bodyBytes = (chunk: Segment[]) =>
    Buffer.byteLength(
      JSON.stringify({ files: chunk.map((s) => toWire(s, Number.MAX_SAFE_INTEGER, '0123456789abcdef')) }),
    );
  /** `key:size`, plus `@seg/segs` for a file split into several segments. */
  const shape = (chunks: ReturnType<typeof chunkFiles>) =>
    chunks.map((c) => c.map((g) => `${g.file.fileKey}:${g.buckets.length}${g.segs > 1 ? `@${g.seg}/${g.segs}` : ''}`));

  it('packs whole files up to the limit', () => {
    expect(shape(chunkFiles([file(3), file(2), file(4), file(1)], 5))).toEqual([['k3:3', 'k2:2'], ['k4:4', 'k1:1']]);
  });
  it('splits a file larger than the limit into ordered segments', () => {
    expect(shape(chunkFiles([file(2), file(12), file(1)], 5))).toEqual([
      ['k2:2'],
      ['k12:5@0/3'],
      ['k12:5@1/3'],
      ['k12:2@2/3', 'k1:1'],
    ]);
  });
  it('sends a file of exactly the limit whole', () => {
    expect(shape(chunkFiles([file(5), file(1)], 5))).toEqual([['k5:5'], ['k1:1']]);
  });
  it('counts an empty file as one, as a single segment', () => {
    const chunks = chunkFiles([file(4), file(0, 'e1'), file(0, 'e2')], 5);
    expect(shape(chunks)).toEqual([['k4:4', 'e1:0'], ['e2:0']]);
    expect(chunks[1]![0]).toMatchObject({ seg: 0, segs: 1, buckets: [] });
  });
  it('returns no chunks for no files', () => {
    expect(chunkFiles([], 500)).toEqual([]);
  });
  it('throws on a chunk size that is not an integer from 1 to 500', () => {
    for (const n of [0, -2, 2.5, Number.NaN, 501]) expect(() => chunkFiles([file(3)], n)).toThrow(/chunkSize/);
  });

  it('splits by bytes (R35): 500 buckets with 3,900-byte paths need several requests', () => {
    const chunks = chunkFiles([file(500, 'long', 3900)], 500);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c).toHaveLength(1);
      expect(bodyBytes(c)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    }
    const segs = chunks.map((c) => c[0]!);
    expect(segs.map((s) => s.seg)).toEqual(segs.map((_, i) => i));
    expect(new Set(segs.map((s) => s.segs))).toEqual(new Set([segs.length]));
    expect(segs.flatMap((s) => s.buckets)).toEqual(file(500, 'long', 3900).buckets);
  });

  it('packs small files after a byte-split segment only while the budget allows', () => {
    const one = bodyBytes(chunkFiles([file(1, 'a', 500)], 500)[0]!);
    // Room for two such files per request, not three (the packer's estimate runs ~80 bytes over each entry).
    const chunks = chunkFiles([file(1, 'a', 500), file(1, 'b', 500), file(1, 'c', 500)], 500, { maxBytes: 2 * one + 250 });
    expect(shape(chunks)).toEqual([['a:1', 'b:1'], ['c:1']]);
  });

  describe('a single bucket at the byte budget', () => {
    const wire = { rev: 1_795_000_000_000_123, hashOf: () => '0123456789abcdef' };
    const exact = (chunk: Segment[]) =>
      Buffer.byteLength(JSON.stringify({ files: chunk.map((s) => toWire(s, wire.rev, wire.hashOf())) }));
    /** The path length that makes bucket `at` of an `n`-bucket file exactly `bytes` in a request of its own. */
    const pathFor = (bytes: number, n: number, at: number) => {
      const probe = { fileKey: 'edge', source: 'claude' as const, buckets: file(n, 'edge').buckets };
      const seg = { file: probe, seg: at, segs: n, buckets: [probe.buckets[at]!] };
      return 8 + bytes - exact([seg]);
    };
    const withPath = (n: number, at: number, path: number): DirtyFile => {
      const f = file(n, 'edge');
      f.buckets[at] = { ...f.buckets[at]!, projectPath: 'p'.repeat(path) };
      return f;
    };

    it('sends a one-bucket request of exactly MAX_REQUEST_BYTES', () => {
      const f = withPath(1, 0, pathFor(MAX_REQUEST_BYTES, 1, 0));
      const chunks = chunkFiles([f], 500, { wire });
      expect(chunks).toHaveLength(1);
      expect(exact(chunks[0]!)).toBe(MAX_REQUEST_BYTES);
    });

    it('throws one byte over it, before sending anything', () => {
      const f = withPath(1, 0, pathFor(MAX_REQUEST_BYTES, 1, 0) + 1);
      expect(() => chunkFiles([f], 500, { wire })).toThrow(/needs a 900001-byte request, over the 900000-byte request budget/);
    });

    it('gives an exactly-fitting bucket mid-file a request of its own, measured at its real seg', () => {
      const f = withPath(3, 1, pathFor(MAX_REQUEST_BYTES, 3, 1));
      const chunks = chunkFiles([f, file(1, 'after')], 500, { wire });
      expect(shape(chunks)).toEqual([['edge:1@0/3'], ['edge:1@1/3'], ['edge:1@2/3', 'after:1']]);
      expect(exact(chunks[1]!)).toBe(MAX_REQUEST_BYTES);
      for (const c of chunks) expect(exact(c)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    });
  });

  it('never puts two segments of one file in a request, and keeps every limit (R34, R35)', () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let round = 0; round < 200; round++) {
      const chunkSize = 1 + rand(8);
      const maxBytes = 1500 + rand(3000);
      const files = Array.from({ length: 1 + rand(6) }, (_, f) => ({
        fileKey: `f${round}-${f}`,
        source: 'claude' as const,
        buckets: Array.from({ length: rand(20) }, (_, i) => bucket(i, rand(900))),
      }));
      const chunks = chunkFiles(files, chunkSize, { maxBytes });
      for (const c of chunks) {
        expect(new Set(c.map((s) => s.file.fileKey)).size).toBe(c.length);
        expect(c.reduce((n, s) => n + Math.max(1, s.buckets.length), 0)).toBeLessThanOrEqual(chunkSize);
        expect(bodyBytes(c)).toBeLessThanOrEqual(maxBytes);
      }
      for (const f of files) {
        const segs = chunks.flat().filter((s) => s.file.fileKey === f.fileKey);
        expect(segs.map((s) => s.seg)).toEqual(segs.map((_, i) => i));
        expect(segs.every((s) => s.segs === segs.length)).toBe(true);
        expect(segs.flatMap((s) => s.buckets)).toEqual(f.buckets);
      }
    }
  });
});
