import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config';
import { Ledger, ledgerPath as defaultLedgerPath, type DirtyFile } from './usage/ledger';
import { scanAll, type ScanOptions } from './usage/scan';
import type { UsageBucket } from './usage/types';

export interface SyncOpts {
  fetchFn?: typeof fetch;
  ledgerPath?: string;
  /** Max buckets per request; a larger file is split into ordered segments (R26). */
  chunkSize?: number;
  retries?: number;
  /** Re-read every file whole and re-upload it as a complete set, empty files included (R27). */
  rescan?: boolean;
  scan?: Partial<ScanOptions>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function postJson(
  url: URL,
  body: unknown,
  token: string,
  fetchFn: typeof fetch,
  retries: number,
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let status = 0;
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      if (res.ok) return;
      status = res.status;
      if (status < 500) throw new Error(`request failed: ${status} ${await res.text()}`);
      lastErr = new Error(`request failed: ${status}`);
    } catch (err) {
      if (status > 0 && status < 500) throw err; // re-throw 4xx immediately, no retry
      lastErr = err;
    }
    if (attempt < retries) await sleep(250 * 2 ** attempt);
  }
  throw lastErr instanceof Error ? lastErr : new Error('request failed');
}

/** Part of a file's upload. A file within the limit is a single segment. */
export interface Segment {
  file: DirtyFile;
  buckets: UsageBucket[];
  /** The first segment replaces the file's rows on the server; later ones upsert into them. */
  replace: boolean;
  /** The file is clean once its last segment is acknowledged. */
  last: boolean;
}

function segmentsOf(file: DirtyFile, chunkSize: number): Segment[] {
  if (file.buckets.length <= chunkSize) return [{ file, buckets: file.buckets, replace: true, last: true }];
  const out: Segment[] = [];
  for (let i = 0; i < file.buckets.length; i += chunkSize) {
    out.push({
      file,
      buckets: file.buckets.slice(i, i + chunkSize),
      replace: i === 0,
      last: i + chunkSize >= file.buckets.length,
    });
  }
  return out;
}

/**
 * Packs files into requests of at most `chunkSize` buckets (R26). A larger file is split into
 * ordered segments sent in consecutive requests; an empty file (a deletion of its rows) counts as one.
 */
export function chunkFiles(files: DirtyFile[], chunkSize: number): Segment[][] {
  const chunks: Segment[][] = [];
  let current: Segment[] = [];
  let size = 0;
  for (const segment of files.flatMap((f) => segmentsOf(f, chunkSize))) {
    const n = Math.max(1, segment.buckets.length);
    if (current.length > 0 && size + n > chunkSize) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(segment);
    size += n;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The `POST /ingest/usage` form of a segment: token channels flattened onto each bucket. */
function toWire(segment: Segment) {
  return {
    fileKey: segment.file.fileKey,
    source: segment.file.source,
    replace: segment.replace,
    buckets: segment.buckets.map((b) => ({
      hour: b.hour,
      sessionId: b.sessionId,
      model: b.model,
      speed: b.speed,
      projectPath: b.projectPath,
      input: b.tokens.input,
      cacheRead: b.tokens.cacheRead,
      cacheWrite5m: b.tokens.cacheWrite5m,
      cacheWrite1h: b.tokens.cacheWrite1h,
      output: b.tokens.output,
      reasoning: b.tokens.reasoning,
      requests: b.requests,
      legacyIds: b.legacyIds,
    })),
  };
}

function syncMetaPath(ledgerFile: string): string {
  return join(dirname(ledgerFile), 'sync-meta.json');
}

/** When the last sync finished uploading everything, in ms; null if never. */
export function lastSyncAt(ledgerFile = defaultLedgerPath()): number | null {
  try {
    const meta = JSON.parse(readFileSync(syncMetaPath(ledgerFile), 'utf8')) as { lastSyncAt?: unknown };
    return typeof meta.lastSyncAt === 'number' ? meta.lastSyncAt : null;
  } catch {
    return null;
  }
}

function saveLastSyncAt(ledgerFile: string, at: number): void {
  const path = syncMetaPath(ledgerFile);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ lastSyncAt: at })}\n`);
  chmodSync(path, 0o600);
}

function scanOptions(cfg: Config, opts: SyncOpts): ScanOptions {
  return { redact: cfg.redactProjects ?? false, log: (m) => console.warn(m), ...opts.scan };
}

/** Thrown when another process holds the ledger lock; the ledger was not touched. */
export class LedgerBusyError extends Error {
  constructor() {
    super('another sync is running');
  }
}

/** A lock older than this is from a process that died without removing it. */
export const LOCK_STALE_MS = 30 * 60 * 1000;

function lockAge(path: string, now: number): number {
  try {
    const at = (JSON.parse(readFileSync(path, 'utf8')) as { at?: unknown }).at;
    if (typeof at === 'number' && Number.isFinite(at)) return now - at;
  } catch {
    // Unreadable or half-written: fall back to its mtime.
  }
  try {
    return now - statSync(path).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY; // gone already
  }
}

interface LedgerLock {
  /** Re-stamps the lock so a long upload isn't mistaken for a stale one. */
  refresh(): void;
  /** Removes the lock if it is still ours. */
  release(): void;
}

/**
 * Takes `ledger.lock` next to the ledger (R28), so one process at a time runs
 * load → scan → upload → save. A lock under LOCK_STALE_MS old means another sync is running.
 */
function acquireLock(ledgerFile: string): LedgerLock {
  const path = join(dirname(ledgerFile), 'ledger.lock');
  mkdirSync(dirname(path), { recursive: true });
  let token = '';
  const write = (fd: number) => {
    token = JSON.stringify({ pid: process.pid, at: Date.now() });
    writeSync(fd, token);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (attempt > 0 || lockAge(path, Date.now()) < LOCK_STALE_MS) throw new LedgerBusyError();
      rmSync(path, { force: true }); // stale: take it over
      continue;
    }
    try {
      write(fd);
    } finally {
      closeSync(fd);
    }
    const ours = () => {
      try {
        return readFileSync(path, 'utf8') === token;
      } catch {
        return false;
      }
    };
    return {
      refresh() {
        if (!ours()) return;
        const fd = openSync(path, 'w', 0o600);
        try {
          write(fd);
        } finally {
          closeSync(fd);
        }
      },
      release() {
        if (ours()) rmSync(path, { force: true });
      },
    };
  }
  throw new LedgerBusyError();
}

/**
 * Reads new log lines into the ledger, then uploads every dirty file's complete bucket set.
 * - Holds the ledger lock throughout; throws LedgerBusyError if another sync holds it.
 * - Every dirty file is marked pending (and saved) before the first request, and stays dirty
 *   until its last segment is acknowledged (R27).
 * - The ledger is saved after the scan and after each acknowledged request, so a failed sync
 *   resumes where it stopped.
 * - `rescan` keeps the ledger's acknowledgements, seqs and tombstones but re-reads every file
 *   whole and re-uploads it, empty files included.
 */
export async function syncUsage(
  cfg: Config,
  opts: SyncOpts = {},
): Promise<{ uploaded: number; chunks: number; filesRead: number }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const chunkSize = opts.chunkSize ?? 500;
  const retries = opts.retries ?? 3;
  const path = opts.ledgerPath ?? defaultLedgerPath();
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`chunkSize must be a positive integer, got ${chunkSize}`);
  }

  const lock = acquireLock(path);
  try {
    const ledger = Ledger.load(path);
    if (opts.rescan) ledger.markAllForRescan();
    const { filesRead } = scanAll(ledger, scanOptions(cfg, opts));
    const dirty = ledger.dirtyFiles();
    ledger.markPending(dirty.map((f) => f.fileKey));
    ledger.save(path);
    lock.refresh();

    let uploaded = 0;
    let chunks = 0;
    for (const chunk of chunkFiles(dirty, chunkSize)) {
      const body = { files: chunk.map(toWire) };
      await postJson(new URL('/ingest/usage', cfg.serverUrl), body, cfg.token, fetchFn, retries);
      // A file cut short mid-way stays dirty, so the next sync resends it whole, starting with replace.
      ledger.markClean(chunk.filter((s) => s.last).map((s) => s.file.fileKey));
      ledger.save(path);
      lock.refresh();
      uploaded += chunk.reduce((n, s) => n + s.buckets.length, 0);
      chunks += 1;
    }
    saveLastSyncAt(path, Date.now());
    return { uploaded, chunks, filesRead };
  } finally {
    lock.release();
  }
}

/** Scans without uploading and saves the ledger, so it works offline. Takes the ledger lock. */
export function usageStatus(
  cfg: Config,
  opts: Pick<SyncOpts, 'ledgerPath' | 'scan'> = {},
): { files: number; buckets: number; dirtyFiles: number; lastSyncAt: number | null } {
  const path = opts.ledgerPath ?? defaultLedgerPath();
  const lock = acquireLock(path);
  try {
    const ledger = Ledger.load(path);
    scanAll(ledger, scanOptions(cfg, opts));
    ledger.save(path);
    return { ...ledger.stats(), lastSyncAt: lastSyncAt(path) };
  } finally {
    lock.release();
  }
}
