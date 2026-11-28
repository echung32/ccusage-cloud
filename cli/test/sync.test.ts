import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../src/config';
import { chunkFiles, lastSyncAt, syncUsage, type SyncOpts } from '../src/sync';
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

    const resumed = recordingFetch();
    const res = await syncUsage(cfg, opts(resumed.fetchFn));
    expect(res.uploaded).toBe(1201 - ackedBuckets);
    expect(Ledger.load(ledgerPath).stats().dirtyFiles).toBe(0);
    for (const [k, v] of resumed.server) failing.server.set(k, v);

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

  it('--rescan replaces an unreadable ledger instead of loading it', async () => {
    writeFiles(1, 2);
    const rec = recordingFetch();
    await syncUsage(cfg, opts(rec.fetchFn));
    writeFileSync(ledgerPath, '{ not json');
    const res = await syncUsage(cfg, opts(rec.fetchFn, { rescan: true }));
    expect(res.uploaded).toBe(2);
    expect(existsSync(`${ledgerPath}.bak`)).toBe(false);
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
    expect(rec.bodies[1]!.files).toEqual([{ fileKey: key, source: 'claude', buckets: [] }]);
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
  const shape = (chunks: DirtyFile[][]) => chunks.map((c) => c.map((f) => f.buckets.length));

  it('packs whole files up to the limit', () => {
    expect(shape(chunkFiles([file(3), file(2), file(4), file(1)], 5))).toEqual([[3, 2], [4, 1]]);
  });
  it('sends a file larger than the limit alone', () => {
    expect(shape(chunkFiles([file(2), file(7), file(1)], 5))).toEqual([[2], [7], [1]]);
  });
  it('counts an empty file as one', () => {
    expect(shape(chunkFiles([file(4), file(0), file(0)], 5))).toEqual([[4, 0], [0]]);
  });
  it('returns no chunks for no files', () => {
    expect(chunkFiles([], 500)).toEqual([]);
  });
});
