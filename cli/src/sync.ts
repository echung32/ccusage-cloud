import { randomInt } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config';
import { fileKeyOf, hashUploaded, Ledger, ledgerPath as defaultLedgerPath, type DirtyFile } from './usage/ledger';
import { scanAll, type ScanOptions } from './usage/scan';
import { ALL_SOURCES, type Source, type UsageBucket } from './usage/types';

export interface SyncOpts {
  fetchFn?: typeof fetch;
  ledgerPath?: string;
  /** Max buckets per segment and per request; a larger file is split into segments. */
  chunkSize?: number;
  retries?: number;
  /** Re-read every file whole and re-upload it as a complete set, empty files included (R27). */
  rescan?: boolean;
  /**
   * `--source` (R44): only these sources' files are read, and only their pending usage is sent,
   * including usage an earlier unrestricted scan left in the ledger. Default: all four.
   */
  sources?: readonly Source[];
  scan?: Partial<ScanOptions>;
  /** Clock for the run's rev, in ms; defaults to Date.now. */
  now?: () => number;
  /** An integer in 0..999 for the run's rev; defaults to crypto.randomInt(1000). */
  random?: () => number;
}

/** What `GET /ingest/state` says about one of this device's files (R31). */
interface ServerFile {
  fileKey: string;
  rev: number;
  hash: string;
  complete: boolean;
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function filesOf(text: string, endpoint: string, valid: (f: Record<string, unknown>) => boolean): unknown[] {
  const files = (parseBody(text) as { files?: unknown } | null)?.files;
  if (!Array.isArray(files) || !files.every((f) => typeof f === 'object' && f !== null && valid(f))) {
    throw new Error(`unexpected response from ${endpoint}: ${text.slice(0, 200)}`);
  }
  return files;
}

function parseState(text: string): ServerFile[] {
  return filesOf(
    text,
    '/ingest/state',
    (f) =>
      typeof f.fileKey === 'string' &&
      typeof f.hash === 'string' &&
      typeof f.complete === 'boolean' &&
      Number.isSafeInteger(f.rev) &&
      (f.rev as number) >= 0,
  ) as ServerFile[];
}

/** Which segments of a request the server accepted (R31); a rejected one means a newer rev exists. */
function parseIngestResponse(text: string): Array<{ fileKey: string; seg: number; accepted: boolean }> {
  return filesOf(
    text,
    '/ingest/usage',
    (f) => typeof f.fileKey === 'string' && Number.isSafeInteger(f.seg) && typeof f.accepted === 'boolean',
  ) as Array<{ fileKey: string; seg: number; accepted: boolean }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A request with retries: 4xx fails at once, 5xx and network errors back off and retry. */
async function send(
  url: URL,
  body: unknown,
  token: string,
  fetchFn: typeof fetch,
  retries: number,
): Promise<string> {
  const init: RequestInit =
    body === undefined
      ? { method: 'GET', headers: { authorization: `Bearer ${token}` } }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify(body),
        };
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let status = 0;
    try {
      const res = await fetchFn(url, init);
      if (res.ok) return await res.text();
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

/** The server's cap on buckets per `POST /ingest/usage`. */
export const MAX_REQUEST_BUCKETS = 500;

function assertChunkSize(chunkSize: number): void {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_REQUEST_BUCKETS) {
    throw new Error(`chunkSize must be an integer from 1 to ${MAX_REQUEST_BUCKETS}, got ${chunkSize}`);
  }
}

/** Segment `seg` of the `segs` a file's bucket set is split into; an empty file is one empty segment. */
export interface Segment {
  file: DirtyFile;
  seg: number;
  segs: number;
  buckets: UsageBucket[];
}

/**
 * The byte budget of one `POST /ingest/usage` body (R35), well under D1's 2 MB limit on the one
 * string the worker binds it as; the worker answers 413 above 1.5 MB.
 */
export const MAX_REQUEST_BYTES = 900_000;

/** `{"files":[` plus `]}`: a request's bytes outside its entries. */
const REQUEST_ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ files: [] }));

/** What a run's request bodies carry besides the buckets: its rev, and each file's hash. */
export interface WireContext {
  rev: number;
  hashOf: (file: DirtyFile) => string;
}

/** The widest rev and hash, for packing without a run's actual values. */
const WIDEST_WIRE: WireContext = { rev: Number.MAX_SAFE_INTEGER, hashOf: () => 'f'.repeat(64) };

/** An upper bound on an entry's bytes outside its buckets: its actual rev and hash, widest seg and segs. */
function entryHeaderBytes(file: DirtyFile, wire: WireContext): number {
  const widest = Number.MAX_SAFE_INTEGER;
  return Buffer.byteLength(JSON.stringify(toWire({ file, seg: widest, segs: widest, buckets: [] }, wire.rev, wire.hashOf(file))));
}

const bucketBytes = (b: UsageBucket) => Buffer.byteLength(JSON.stringify(wireBucket(b)));

/** The exact bytes of a request holding only this segment. */
const loneRequestBytes = (segment: Segment, wire: WireContext) =>
  Buffer.byteLength(JSON.stringify({ files: [toWire(segment, wire.rev, wire.hashOf(segment.file))] }));

/** A segment with an upper bound on its serialized entry's bytes. */
interface Sized {
  segment: Segment;
  bytes: number;
}

/**
 * Splits a file, in order, into segments of at most `chunkSize` buckets whose entry fits a request
 * of `maxBytes` alone; a bucket is never split. An empty file is one empty segment.
 *
 * Sizes are upper-bound estimates. A bucket the estimate puts over the budget on its own becomes a
 * segment by itself, and it's rejected only if the exact request holding it is over the budget.
 */
function segmentsOf(file: DirtyFile, chunkSize: number, maxBytes: number, wire: WireContext): Sized[] {
  const header = entryHeaderBytes(file, wire);
  const parts: Array<{ buckets: UsageBucket[]; bytes: number; lone?: true }> = [];
  let current = { buckets: [] as UsageBucket[], bytes: header };
  for (const b of file.buckets) {
    const size = bucketBytes(b);
    if (REQUEST_ENVELOPE_BYTES + header + size > maxBytes) {
      if (current.buckets.length > 0) parts.push(current);
      parts.push({ buckets: [b], bytes: header + size, lone: true });
      current = { buckets: [], bytes: header };
      continue;
    }
    const grown = current.bytes + size + (current.buckets.length > 0 ? 1 : 0);
    if (current.buckets.length > 0 && (current.buckets.length === chunkSize || REQUEST_ENVELOPE_BYTES + grown > maxBytes)) {
      parts.push(current);
      current = { buckets: [b], bytes: header + size };
    } else {
      current.buckets.push(b);
      current.bytes = grown;
    }
  }
  if (current.buckets.length > 0 || parts.length === 0) parts.push(current);
  return parts.map((p, seg) => {
    const segment = { file, seg, segs: parts.length, buckets: p.buckets };
    if (p.lone) {
      const exact = loneRequestBytes(segment, wire);
      if (exact > maxBytes) {
        throw new Error(
          `a usage bucket of file ${file.fileKey} needs a ${exact}-byte request, over the ${maxBytes}-byte request budget`,
        );
      }
    }
    // A lone segment's estimate is over the budget, so packing gives it a request of its own.
    return { segment, bytes: p.bytes };
  });
}

export interface ChunkOpts {
  /** The byte budget per request body; defaults to MAX_REQUEST_BYTES. */
  maxBytes?: number;
  /** The run's rev and hashes, for exact sizes; defaults to the widest possible. */
  wire?: WireContext;
}

/**
 * Splits files into segments and packs them, in order, into requests of at most `chunkSize`
 * buckets (an empty segment counts as one) and at most `maxBytes` of JSON body (R35).
 *
 * A request never holds two segments of one file (R34): a segment that isn't its file's last is
 * full by count or by bytes, so the next segment of that file can't join its request.
 */
export function chunkFiles(files: DirtyFile[], chunkSize: number, opts: ChunkOpts = {}): Segment[][] {
  assertChunkSize(chunkSize);
  const maxBytes = opts.maxBytes ?? MAX_REQUEST_BYTES;
  const wire = opts.wire ?? WIDEST_WIRE;
  const chunks: Segment[][] = [];
  let current: Segment[] = [];
  let size = 0;
  let bytes = REQUEST_ENVELOPE_BYTES;
  for (const { segment, bytes: entryBytes } of files.flatMap((f) => segmentsOf(f, chunkSize, maxBytes, wire))) {
    const n = Math.max(1, segment.buckets.length);
    if (current.length > 0 && (size + n > chunkSize || bytes + 1 + entryBytes > maxBytes)) {
      chunks.push(current);
      current = [];
      size = 0;
      bytes = REQUEST_ENVELOPE_BYTES;
    }
    if (current.some((s) => s.file.fileKey === segment.file.fileKey)) {
      throw new Error(`internal error: two segments of file ${segment.file.fileKey} in one request (R34)`);
    }
    bytes += (current.length > 0 ? 1 : 0) + entryBytes;
    current.push(segment);
    size += n;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The `POST /ingest/usage` form of a segment: token channels flattened onto each bucket. */
export function toWire(segment: Segment, rev: number, hash: string) {
  return {
    fileKey: segment.file.fileKey,
    source: segment.file.source,
    rev,
    hash,
    seg: segment.seg,
    segs: segment.segs,
    buckets: segment.buckets.map(wireBucket),
  };
}

function wireBucket(b: UsageBucket) {
  return {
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

function scanOptions(cfg: Config, opts: Pick<SyncOpts, 'scan' | 'sources'>): ScanOptions {
  const scan: ScanOptions = { redact: cfg.redactProjects ?? false, log: (m) => console.warn(m), ...opts.scan };
  if (opts.sources) scan.sources = opts.sources;
  return scan;
}

/**
 * Uploads every file the server doesn't hold complete under the hash of its current bucket set
 * (R31).
 * 1. `GET /ingest/state` gives the server's view, which replaces the ledger's acknowledgement
 *    cache before and after the scan. A stale save by an overlapping run therefore costs at most a
 *    re-upload.
 * 2. The run's rev: now×1000 plus a random 0..999, above both the ledger's last rev and every
 *    server rev. Past Number.MAX_SAFE_INTEGER the sync fails before scanning or sending anything.
 * 3. The scan reads new log lines. A deleted file is dropped from the ledger only once the server
 *    confirms it, and a cold file is compacted only once this run's server state confirms it.
 * 4. Each file goes up as segments `{ rev, hash, seg, segs }`, after the ledger (with the rev) is
 *    saved. A rejected segment means the server has the file at a newer rev, or at this rev with
 *    another set (R32): its remaining segments are skipped, which is not an error, and the file stays
 *    dirty for the next sync. A fully accepted file is marked clean in the cache, and the ledger is
 *    saved after each request.
 * - `rescan` re-reads every file whole and re-uploads all of them, empty files included.
 * - `sources` limits the scan and the uploads to those sources (R44).
 */
export async function syncUsage(
  cfg: Config,
  opts: SyncOpts = {},
): Promise<{ uploaded: number; chunks: number; filesRead: number; rejected: number }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const chunkSize = opts.chunkSize ?? 500;
  const retries = opts.retries ?? 3;
  const path = opts.ledgerPath ?? defaultLedgerPath();
  const now = opts.now ?? Date.now;
  const random = opts.random ?? (() => randomInt(1000));
  assertChunkSize(chunkSize);

  const ledger = Ledger.load(path);
  const server = parseState(await send(new URL('/ingest/state', cfg.serverUrl), undefined, cfg.token, fetchFn, retries));
  const serverFiles = new Map(server.map((f) => [f.fileKey, f]));
  const maxServerRev = server.reduce((max, f) => Math.max(max, f.rev), 0);
  const candidate = Math.max(Math.trunc(now()) * 1000 + random(), maxServerRev + 1, ledger.lastRev() + 1);
  if (!(candidate <= Number.MAX_SAFE_INTEGER)) {
    throw new Error(`the next rev (${candidate}) exceeds Number.MAX_SAFE_INTEGER; the server's revs are out of range`);
  }
  const rev = ledger.nextRev(candidate);

  // Before the scan, so its drops and compacted re-reads follow the server...
  ledger.applyServerState(serverFiles);
  if (opts.rescan) ledger.markAllForRescan();
  const scan = scanOptions(cfg, opts);
  const { filesRead } = scanAll(ledger, { ...scan, compact: false });
  // ...and after it, so files it saw first (a rebuilt ledger, a revived tombstone) do too (R32).
  ledger.applyServerState(serverFiles);
  if (opts.rescan) ledger.markPending(ledger.fileIds().map(fileKeyOf));
  // Only now: a file is compacted only once this run's server state confirms it (R32).
  ledger.compactCold(scan.now ?? Date.now());
  const sources = new Set<Source>(opts.sources ?? ALL_SOURCES);
  const dirty = ledger.dirtyFiles().filter((f) => sources.has(f.source));
  ledger.markPending(dirty.map((f) => f.fileKey));
  ledger.save(path);

  const hashes = new Map(dirty.map((f) => [f.fileKey, hashUploaded(f.buckets)]));
  const rejected = new Set<string>();
  let uploaded = 0;
  let chunks = 0;
  const wire: WireContext = { rev, hashOf: (f) => hashes.get(f.fileKey)! };
  for (const chunk of chunkFiles(dirty, chunkSize, { wire })) {
    const segments = chunk.filter((s) => !rejected.has(s.file.fileKey));
    if (segments.length === 0) continue;
    const body = { files: segments.map((s) => toWire(s, rev, hashes.get(s.file.fileKey)!)) };
    const text = await send(new URL('/ingest/usage', cfg.serverUrl), body, cfg.token, fetchFn, retries);
    const accepted = new Set(
      parseIngestResponse(text)
        .filter((f) => f.accepted)
        .map((f) => `${f.fileKey}:${f.seg}`),
    );
    const clean: string[] = [];
    for (const s of segments) {
      const key = s.file.fileKey;
      if (rejected.has(key)) continue;
      if (!accepted.has(`${key}:${s.seg}`)) {
        rejected.add(key);
        continue;
      }
      uploaded += s.buckets.length;
      if (s.seg === s.segs - 1) clean.push(key);
    }
    ledger.markClean(clean);
    ledger.save(path);
    chunks += 1;
  }
  saveLastSyncAt(path, Date.now());
  return { uploaded, chunks, filesRead, rejected: rejected.size };
}

/**
 * Scans without uploading and saves the ledger, so it works offline. Pending comes from the local
 * acknowledgement cache, and gone files are kept until a sync confirms them with the server.
 */
export function usageStatus(
  cfg: Config,
  opts: Pick<SyncOpts, 'ledgerPath' | 'scan' | 'sources'> = {},
): { files: number; buckets: number; dirtyFiles: number; lastSyncAt: number | null } {
  const path = opts.ledgerPath ?? defaultLedgerPath();
  const ledger = Ledger.load(path);
  scanAll(ledger, { ...scanOptions(cfg, opts), dropGone: false, compact: false });
  ledger.save(path);
  return { ...ledger.stats(), lastSyncAt: lastSyncAt(path) };
}
