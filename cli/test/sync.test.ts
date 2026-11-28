import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { chunkFiles, lastSyncAt, LedgerLockLostError, syncUsage, type SyncOpts } from '../src/sync';
import { Ledger } from '../src/usage/ledger';
import type { DirtyFile } from '../src/usage/ledger';
import { canonical, logEnv, recordingFetch, writeClaudeFile, writeCodexFile } from './usage-fixtures';

const cfg: Config = { serverUrl: 'https://api.example.dev', token: 'cccloud_xyz' };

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

describe('syncUsage', () => {
  it('uploads dirty buckets then marks clean', async () => {
    writeFiles(2, 3);
    writeCodexFile(home, { turns: 2 });
    const rec = recordingFetch();
    const first = await syncUsage(cfg, opts(rec.fetchFn));
    expect(first).toEqual({ uploaded: 7, chunks: 1, filesRead: 3 });
    expect(rec.urls).toEqual(['https://api.example.dev/ingest/usage']);
    expect(rec.headers[0]!.authorization).toBe('Bearer cccloud_xyz');
    const files = rec.bodies[0]!.files;
    expect(files).toHaveLength(3);
    expect(files.map((f) => f.source).sort()).toEqual(['claude', 'claude', 'codex']);
    for (const f of files) expect(f.fileKey).toMatch(/^[0-9a-f]{16}$/);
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
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
    expect(lastSyncAt(ledgerPath)).not.toBeNull();

    const second = await syncUsage(cfg, opts(rec.fetchFn));
    expect(second).toEqual({ uploaded: 0, chunks: 0, filesRead: 0 });
    expect(rec.bodies).toHaveLength(1);
  });

  it('chunks', async () => {
    writeFiles(12, 100);
    const rec = recordingFetch();
    const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500 }));
    expect(res).toEqual({ uploaded: 1200, chunks: 3, filesRead: 12 });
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

    const cleanLedger = join(home, 'clean', 'ledger.json');
    const clean = recordingFetch();
    await syncUsage(cfg, { ...opts(clean.fetchFn), ledgerPath: cleanLedger });
    expect(canonical(failing.server)).toEqual(canonical(clean.server));
  });

  it('--rescan rebuilds', async () => {
    writeFiles(3, 4);
    writeCodexFile(home, { turns: 2 });
    const first = recordingFetch();
    const a = await syncUsage(cfg, opts(first.fetchFn));
    const again = recordingFetch();
    const b = await syncUsage(cfg, opts(again.fetchFn, { rescan: true }));
    expect(b).toEqual(a);
    expect(canonical(again.server)).toEqual(canonical(first.server));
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
    for (const f of sent) expect(f.replace).toBe(true);
    expect(sent.find((f) => f.fileKey === key)!.buckets).toEqual([]);
    expect(rec.server.get(key)!.size).toBe(0);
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

  it('uploads an emptied file as an empty bucket set', async () => {
    const path = writeClaudeFile(home, 'gone', { hours: 3 });
    writeFiles(1, 2);
    const rec = recordingFetch();
    await syncUsage(cfg, opts(rec.fetchFn));
    const key = rec.bodies[0]!.files.find((f) => f.buckets.length === 3)!.fileKey;
    writeFileSync(path, '');
    const res = await syncUsage(cfg, opts(rec.fetchFn));
    expect(res.uploaded).toBe(0);
    expect(res.chunks).toBe(1);
    expect(rec.bodies[1]!.files).toEqual([{ fileKey: key, source: 'claude', replace: true, buckets: [] }]);
    expect(rec.server.get(key)!.size).toBe(0);
  });

  it('splits a file larger than chunkSize into ordered segments (R26)', async () => {
    writeClaudeFile(home, 'big', { hours: 1200 });
    const rec = recordingFetch();
    const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 500 }));
    expect(res).toEqual({ uploaded: 1200, chunks: 3, filesRead: 1 });
    expect(rec.bodies.map((b) => b.files.map((f) => [f.replace, f.buckets.length]))).toEqual([
      [[true, 500]],
      [[false, 500]],
      [[false, 200]],
    ]);
    expect(new Set(rec.bodies.map((b) => b.files[0]!.fileKey)).size).toBe(1);
    expect([...rec.server.values()][0]!.size).toBe(1200);
  });

  it('packs small files around a split file without reordering its segments (R26)', async () => {
    writeClaudeFile(home, 'a-small', { hours: 3 });
    writeClaudeFile(home, 'b-big', { hours: 12 });
    writeClaudeFile(home, 'c-small', { hours: 2 });
    const rec = recordingFetch();
    const res = await syncUsage(cfg, opts(rec.fetchFn, { chunkSize: 5 }));
    expect(res.uploaded).toBe(17);
    for (const body of rec.bodies) expect(body.files.reduce((n, f) => n + f.buckets.length, 0)).toBeLessThanOrEqual(5);
    const bigKey = [...rec.server.entries()].find(([, rows]) => rows.size === 12)![0];
    const segments = rec.bodies.flatMap((b, i) => b.files.filter((f) => f.fileKey === bigKey).map((f) => ({ i, f })));
    expect(segments.map(({ f }) => [f.replace, f.buckets.length])).toEqual([[true, 5], [false, 5], [false, 2]]);
    const requests = segments.map(({ i }) => i);
    expect(requests).toEqual(requests.map((_, k) => requests[0]! + k));
    for (const body of rec.bodies) for (const f of body.files) if (f.fileKey !== bigKey) expect(f.replace).toBe(true);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
  });

  it('a failure mid-file leaves it dirty and the re-run restarts it with replace (R26)', async () => {
    writeClaudeFile(home, 'big', { hours: 1200 });
    const failing = recordingFetch([200, 503, 503, 503, 503]);
    await expect(syncUsage(cfg, opts(failing.fetchFn, { chunkSize: 500, retries: 3 }))).rejects.toThrow(/503/);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(1);
    expect([...failing.server.values()][0]!.size).toBe(500);

    const resumed = recordingFetch([], failing.server);
    const res = await syncUsage(cfg, opts(resumed.fetchFn, { chunkSize: 500 }));
    expect(res).toEqual({ uploaded: 1200, chunks: 3, filesRead: 0 });
    expect(resumed.bodies.map((b) => b.files[0]!.replace)).toEqual([true, false, false]);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);

    const clean = recordingFetch();
    await syncUsage(cfg, { ...opts(clean.fetchFn, { chunkSize: 500 }), ledgerPath: join(home, 'clean', 'ledger.json') });
    expect(canonical(failing.server)).toEqual(canonical(clean.server));
  });

  it('a new file truncated after a partial upload is replaced with an empty set (R27)', async () => {
    const path = writeClaudeFile(home, 'big', { hours: 1200 });
    const failing = recordingFetch([200, 503, 503, 503, 503]);
    await expect(syncUsage(cfg, opts(failing.fetchFn, { chunkSize: 500, retries: 3 }))).rejects.toThrow(/503/);
    const key = failing.bodies[0]!.files[0]!.fileKey;
    expect(failing.server.get(key)!.size).toBe(500);

    writeFileSync(path, '');
    const resumed = recordingFetch([], failing.server);
    const res = await syncUsage(cfg, opts(resumed.fetchFn, { chunkSize: 500 }));
    expect(res).toMatchObject({ uploaded: 0, chunks: 1 });
    expect(resumed.bodies[0]!.files).toEqual([{ fileKey: key, source: 'claude', replace: true, buckets: [] }]);
    expect(failing.server.get(key)!.size).toBe(0);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
  });

  it('rejects a chunkSize that is not a positive integer', async () => {
    for (const chunkSize of [0, -1, 1.5, Number.NaN]) {
      await expect(syncUsage(cfg, opts(recordingFetch().fetchFn, { chunkSize }))).rejects.toThrow(/chunkSize/);
    }
  });

  it('stops without saving when the lock is lost mid-sync (R29)', async () => {
    writeFiles(2, 3);
    const rec = recordingFetch();
    const stealing = (async (url: string | URL, init?: RequestInit) => {
      // Another process took the lock over (as stale) while this one was uploading.
      writeFileSync(join(home, 'cfg', 'ledger.lock'), JSON.stringify({ pid: 1, at: Date.now() }));
      return rec.fetchFn(url, init);
    }) as typeof fetch;
    await expect(syncUsage(cfg, opts(stealing, { chunkSize: 3 }))).rejects.toThrow(LedgerLockLostError);
    expect(rec.bodies).toHaveLength(1); // no second request
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(2); // the acknowledgement was not saved
    expect(lastSyncAt(ledgerPath)).toBeNull();
    expect(existsSync(join(home, 'cfg', 'ledger.lock'))).toBe(true); // the new owner's lock stays
  });

  it('4xx not retried', async () => {
    writeFiles(1, 2);
    const rec = recordingFetch([400]);
    await expect(syncUsage(cfg, opts(rec.fetchFn, { retries: 3 }))).rejects.toThrow(/400/);
    expect(rec.bodies).toHaveLength(1);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(1);
  });

  it('redacts project paths when cfg.redactProjects is set', async () => {
    writeClaudeFile(home, 's1', { hours: 1, cwd: '/work/secret' });
    const rec = recordingFetch();
    await syncUsage({ ...cfg, redactProjects: true }, opts(rec.fetchFn));
    const body = JSON.stringify(rec.bodies[0]);
    expect(body).not.toContain('secret');
    expect(rec.bodies[0]!.files[0]!.buckets[0]!.projectPath).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('chunkFiles', () => {
  const file = (n: number, key = `k${n}`): DirtyFile => ({
    fileKey: key,
    source: 'claude',
    buckets: Array.from({ length: n }, () => ({}) as DirtyFile['buckets'][number]),
  });
  /** `key:size`, `+` for a continuation (replace false), `~` for a segment that isn't the file's last. */
  const shape = (chunks: ReturnType<typeof chunkFiles>) =>
    chunks.map((c) => c.map((g) => `${g.file.fileKey}:${g.buckets.length}${g.replace ? '' : '+'}${g.last ? '' : '~'}`));

  it('packs whole files up to the limit', () => {
    expect(shape(chunkFiles([file(3), file(2), file(4), file(1)], 5))).toEqual([['k3:3', 'k2:2'], ['k4:4', 'k1:1']]);
  });
  it('splits a file larger than the limit into ordered segments', () => {
    expect(shape(chunkFiles([file(2), file(12), file(1)], 5))).toEqual([
      ['k2:2'],
      ['k12:5~'],
      ['k12:5+~'],
      ['k12:2+', 'k1:1'],
    ]);
  });
  it('sends a file of exactly the limit whole', () => {
    expect(shape(chunkFiles([file(5), file(1)], 5))).toEqual([['k5:5'], ['k1:1']]);
  });
  it('counts an empty file as one', () => {
    expect(shape(chunkFiles([file(4), file(0, 'e1'), file(0, 'e2')], 5))).toEqual([['k4:4', 'e1:0'], ['e2:0']]);
  });
  it('returns no chunks for no files', () => {
    expect(chunkFiles([], 500)).toEqual([]);
  });
  it('throws on a chunk size that is not a positive integer', () => {
    for (const n of [0, -2, 2.5, Number.NaN]) expect(() => chunkFiles([file(3)], n)).toThrow(/chunkSize/);
  });
});
