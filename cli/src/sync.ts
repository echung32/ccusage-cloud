import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config';
import { Ledger, ledgerPath as defaultLedgerPath, type DirtyFile } from './usage/ledger';
import { scanAll, type ScanOptions } from './usage/scan';

export interface SyncOpts {
  fetchFn?: typeof fetch;
  ledgerPath?: string;
  /** Max buckets per request; a file is never split, and one larger than this goes alone. */
  chunkSize?: number;
  retries?: number;
  /** Discard the ledger and rebuild it from the logs, re-uploading every file. */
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

/**
 * Packs whole files into requests of at most `chunkSize` buckets. A file larger than that goes
 * alone; an empty file (a deletion of its rows) counts as one.
 */
export function chunkFiles(files: DirtyFile[], chunkSize: number): DirtyFile[][] {
  const chunks: DirtyFile[][] = [];
  let current: DirtyFile[] = [];
  let size = 0;
  for (const file of files) {
    const n = Math.max(1, file.buckets.length);
    if (current.length > 0 && size + n > chunkSize) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += n;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The `POST /ingest/usage` form of a file: token channels flattened onto each bucket. */
function toWire(file: DirtyFile) {
  return {
    fileKey: file.fileKey,
    source: file.source,
    buckets: file.buckets.map((b) => ({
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

/**
 * Reads new log lines into the ledger, then uploads every dirty file's complete bucket set.
 * The ledger is saved after the scan and after each acknowledged request, so a failed sync
 * resumes where it stopped.
 */
export async function syncUsage(
  cfg: Config,
  opts: SyncOpts = {},
): Promise<{ uploaded: number; chunks: number; filesRead: number }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const chunkSize = opts.chunkSize ?? 500;
  const retries = opts.retries ?? 3;
  const path = opts.ledgerPath ?? defaultLedgerPath();

  if (opts.rescan) rmSync(path, { force: true });
  const ledger = Ledger.load(path);
  const { filesRead } = scanAll(ledger, scanOptions(cfg, opts));
  ledger.save(path);

  let uploaded = 0;
  let chunks = 0;
  for (const chunk of chunkFiles(ledger.dirtyFiles(), chunkSize)) {
    const body = { files: chunk.map(toWire) };
    await postJson(new URL('/ingest/usage', cfg.serverUrl), body, cfg.token, fetchFn, retries);
    ledger.markClean(chunk.map((f) => f.fileKey));
    ledger.save(path);
    uploaded += chunk.reduce((n, f) => n + f.buckets.length, 0);
    chunks += 1;
  }
  saveLastSyncAt(path, Date.now());
  return { uploaded, chunks, filesRead };
}

/** Scans without uploading and saves the ledger, so it works offline. */
export function usageStatus(
  cfg: Config,
  opts: Pick<SyncOpts, 'ledgerPath' | 'scan'> = {},
): { files: number; buckets: number; dirtyFiles: number; lastSyncAt: number | null } {
  const path = opts.ledgerPath ?? defaultLedgerPath();
  const ledger = Ledger.load(path);
  scanAll(ledger, scanOptions(cfg, opts));
  ledger.save(path);
  return { ...ledger.stats(), lastSyncAt: lastSyncAt(path) };
}
