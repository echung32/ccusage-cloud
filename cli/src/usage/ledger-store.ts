import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isCodexState, type CodexState } from './codex.js';
import type { FileCursor } from './files.js';
import type { OpenCodeFork } from './opencode.js';
import { isObject } from './parse-helpers.js';
import { ALL_SOURCES, DEDUPED_SOURCES, ZERO_TOTALS, type Source, type TokenTotals, type UsageBucket } from './types.js';

export const CHANNELS = Object.keys(ZERO_TOTALS) as (keyof TokenTotals)[];
/** Channels that are billed separately; `reasoning` is already inside `output`. */
const BILLED: readonly (keyof TokenTotals)[] = ['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'];
export const HASH_BYTES = 8;
const LEDGER_VERSION = 1;
const SOURCES: readonly unknown[] = ALL_SOURCES;
const SPEEDS: readonly unknown[] = ['standard', 'fast', 'ultrafast'];
const HEX16 = /^[0-9a-f]{16}$/;
/** A cursor head is a 16-hex hash, or '' for a `.zst` or a file not yet read. */
const HEAD = /^(?:[0-9a-f]{16})?$/;

export type BucketFields = Pick<UsageBucket, 'source' | 'hour' | 'sessionId' | 'model' | 'speed' | 'projectPath'>;

export interface FileBucket {
  tokens: TokenTotals;
  requests: number;
}

export interface FileEntry {
  source: Source;
  /** The physical file last read; a Codex rollout seen elsewhere is re-read from scratch. */
  path: string;
  /** Order of first sight. Reads run in this order, so the earliest-seen file owns a key. */
  seq: number;
  cursor: FileCursor;
  /** This file's complete usage by bucket key; null once compacted (cold and acknowledged). */
  buckets: Record<string, FileBucket> | null;
  /** Billed tokens in `buckets`; kept when compacted, as the baseline for switching copies. */
  billed: number;
  /** Hash of the bucket set the server last acknowledged. */
  ackedHash: string;
  /** Claude dedupe keys this file owns: 8-byte sha256 prefixes, concatenated, base64. */
  ownedKeys: string;
  /** Parser state for resuming an append; absent for `.zst` files and compacted entries. */
  codexState?: CodexState;
  /** Set by a rebuild or at discovery; cleared only by a successful whole-file read. */
  needsFullRead: boolean;
  /** The copy of a Codex rollout kept after a rejected switch; read while it exists. */
  preferPath?: string;
  /**
   * An OpenCode fork's last resolved cutoff for its boundary, kept through compaction: once the
   * parent is deleted the boundary no longer resolves, and the fork keeps skipping its copies.
   */
  opencodeFork?: OpenCodeFork;
  /**
   * Set before an upload starts (or by `--rescan`) and cleared by the final acknowledgement, so a
   * file stays dirty even if it later hashes to its acknowledged set (R27).
   */
  pending?: true;
}

/** What a deleted file leaves behind for a while, so it can be revived if it comes back. */
export interface Tombstone {
  /** The deleted file's source; one saved before tombstones had it is Claude's. */
  source: Source;
  detectedAt: number;
  ownedKeys: string;
  ackedHash: string;
  seq: number;
}

/** A deleted file's retired dedupe keys (R46), packed like `ownedKeys`. */
export interface Retired {
  /** A deduped source; keys retired before they had one are Claude's. */
  source: Source;
  keys: string;
}

export interface LedgerState {
  /** The redaction mode the buckets were built under; null for a ledger never scanned. */
  redact: boolean | null;
  nextSeq: number;
  files: Record<string, FileEntry>;
  tombstones: Record<string, Tombstone>;
  /**
   * Dedupe keys of expired tombstones that a live file still held when they expired (R46), by the
   * deleted file's id. They suppress their copies for good, since the server keeps the deleted
   * file's rows. A complete re-derive of their source drops the keys no live file holds.
   */
  retired: Record<string, Retired>;
  /**
   * The deduped sources whose ownership must be re-derived (R47): a key was released or claimed
   * out of order, or a tombstone expired. A source is cleared only by a re-derive pass that read
   * every live file of that source.
   */
  rederive: Source[];
  /** The rev of the latest sync run; every later run's rev is greater. 0 before the first. */
  lastRev: number;
}

export function emptyState(): LedgerState {
  return { redact: null, nextSeq: 0, files: {}, tombstones: {}, retired: {}, rederive: [], lastRev: 0 };
}

export function bucketKey(b: BucketFields): string {
  return JSON.stringify([b.source, b.hour, b.sessionId, b.model, b.speed, b.projectPath]);
}

function invalid(): never {
  throw new Error('invalid ledger');
}

export function parseBucketKey(key: string): BucketFields {
  const f: unknown = JSON.parse(key);
  if (!Array.isArray(f) || f.length !== 6 || !f.every((s) => typeof s === 'string')) invalid();
  const [source, hour, sessionId, model, speed, projectPath] = f as string[];
  if (!SOURCES.includes(source) || !SPEEDS.includes(speed)) invalid();
  return { source, hour, sessionId, model, speed, projectPath } as BucketFields;
}

export function billedOf(buckets: Record<string, FileBucket>): number {
  let total = 0;
  for (const b of Object.values(buckets)) for (const c of BILLED) total += b.tokens[c];
  return total;
}

function isCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function isOwnedKeys(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const buf = Buffer.from(value, 'base64');
  return buf.length % HASH_BYTES === 0 && buf.toString('base64') === value;
}

/*
 * On disk:
 * - `path` is 0 when it equals the file id, otherwise [index into `dirs`, basename].
 * - A live entry is an object; a compacted one is the tuple
 *   [source, path, seq, size, mtimeMs, offset, head, ackedHash, billed, ownedKeys, needsFullRead, preferPath|null],
 *   with a trailing 1 when pending. With an OpenCode fork cutoff it ends [pending 0|1, [boundary, cutoff]].
 * - A tombstone is [detectedAt, ownedKeys, ackedHash, seq], then its source unless Claude's.
 * - `retired` (omitted when empty) maps a deleted file's id to its retired keys (R46): the packed
 *   keys for Claude, else [source, keys].
 * - `rederive` (omitted when none) lists the deduped sources whose ownership re-derive is pending
 *   (R47). A ledger saved before per-source state has 1, which means Claude.
 * - `lastRev` (omitted when 0) is the rev of the latest sync run.
 * - Bucket counts are CHANNELS order, then requests.
 */
type DiskPath = 0 | [number, string];
interface DiskLive {
  source: Source;
  path: DiskPath;
  seq: number;
  cursor: [number, number, number, string];
  acked: string;
  buckets: Record<string, number[]>;
  ownedKeys?: string;
  codexState?: CodexState;
  needsFullRead?: 1;
  preferPath?: DiskPath;
  pending?: 1;
  opencodeFork?: DiskFork;
}
type DiskFork = [string, number];
type DiskCompactBase = [Source, DiskPath, number, number, number, number, string, string, number, string, 0 | 1, DiskPath | null];
type DiskCompact = DiskCompactBase | [...DiskCompactBase, 1] | [...DiskCompactBase, 0 | 1, DiskFork];
interface DiskLedger {
  version: typeof LEDGER_VERSION;
  redact: boolean | null;
  nextSeq: number;
  dirs: string[];
  files: Record<string, DiskLive | DiskCompact>;
  tombstones: Record<string, DiskTombstone>;
  retired?: Record<string, string | [Source, string]>;
  rederive?: Source[];
  lastRev?: number;
}
type DiskTombstone = [number, string, string, number] | [number, string, string, number, Source];

function toDisk(state: LedgerState): DiskLedger {
  const dirs: string[] = [];
  const dirIndex = new Map<string, number>();
  const diskPath = (id: string, path: string): DiskPath => {
    if (path === id) return 0;
    const dir = dirname(path);
    let i = dirIndex.get(dir);
    if (i === undefined) {
      i = dirs.push(dir) - 1;
      dirIndex.set(dir, i);
    }
    return [i, basename(path)];
  };
  const files: Record<string, DiskLive | DiskCompact> = {};
  for (const [id, f] of Object.entries(state.files)) {
    const path = diskPath(id, f.path);
    const { size, mtimeMs, offset, head } = f.cursor;
    if (f.buckets === null) {
      const prefer = f.preferPath === undefined ? null : diskPath(id, f.preferPath);
      const tuple: DiskCompactBase = [f.source, path, f.seq, size, mtimeMs, offset, head, f.ackedHash, f.billed, f.ownedKeys, f.needsFullRead ? 1 : 0, prefer];
      if (f.opencodeFork) files[id] = [...tuple, f.pending ? 1 : 0, [f.opencodeFork.boundary, f.opencodeFork.cutoff]];
      else files[id] = f.pending ? [...tuple, 1] : tuple;
      continue;
    }
    const live: DiskLive = {
      source: f.source,
      path,
      seq: f.seq,
      cursor: [size, mtimeMs, offset, head],
      acked: f.ackedHash,
      buckets: Object.fromEntries(
        Object.entries(f.buckets).map(([k, b]) => [k, [...CHANNELS.map((c) => b.tokens[c]), b.requests]]),
      ),
    };
    if (f.ownedKeys) live.ownedKeys = f.ownedKeys;
    if (f.codexState) live.codexState = f.codexState;
    if (f.needsFullRead) live.needsFullRead = 1;
    if (f.preferPath !== undefined) live.preferPath = diskPath(id, f.preferPath);
    if (f.pending) live.pending = 1;
    if (f.opencodeFork) live.opencodeFork = [f.opencodeFork.boundary, f.opencodeFork.cutoff];
    files[id] = live;
  }
  const tombstones: Record<string, DiskTombstone> = {};
  for (const [id, t] of Object.entries(state.tombstones)) {
    const base: DiskTombstone = [t.detectedAt, t.ownedKeys, t.ackedHash, t.seq];
    tombstones[id] = t.source === 'claude' ? base : [...base, t.source];
  }
  const disk: DiskLedger = { version: LEDGER_VERSION, redact: state.redact, nextSeq: state.nextSeq, dirs, files, tombstones };
  if (Object.keys(state.retired).length > 0) {
    disk.retired = Object.fromEntries(
      Object.entries(state.retired).map(([id, r]) => [id, r.source === 'claude' ? r.keys : [r.source, r.keys]]),
    );
  }
  if (state.rederive.length > 0) disk.rederive = [...state.rederive];
  if (state.lastRev > 0) disk.lastRev = state.lastRev;
  return disk;
}

function cursorFrom(size: unknown, mtimeMs: unknown, offset: unknown, head: unknown): FileCursor {
  if (!isCount(size) || !Number.isFinite(mtimeMs) || !isCount(offset) || typeof head !== 'string' || !HEAD.test(head)) invalid();
  if (offset > size) invalid();
  return { size, mtimeMs: mtimeMs as number, offset, head };
}

function bucketsFrom(value: unknown, source: Source): Record<string, FileBucket> {
  if (!isObject(value) || Array.isArray(value)) invalid();
  const buckets: Record<string, FileBucket> = {};
  for (const [key, counts] of Object.entries(value)) {
    if (parseBucketKey(key).source !== source) invalid();
    if (!Array.isArray(counts) || counts.length !== CHANNELS.length + 1 || !counts.every(isCount)) invalid();
    buckets[key] = {
      tokens: Object.fromEntries(CHANNELS.map((c, i) => [c, counts[i]])) as unknown as TokenTotals,
      requests: counts[CHANNELS.length] as number,
    };
  }
  return buckets;
}

function forkFrom(value: unknown): OpenCodeFork {
  if (!Array.isArray(value) || value.length !== 2) invalid();
  const [boundary, cutoff] = value as unknown[];
  if (typeof boundary !== 'string' || !Number.isSafeInteger(cutoff)) invalid();
  return { boundary, cutoff: cutoff as number };
}

function fileFromDisk(id: string, f: unknown, dirs: string[]): FileEntry {
  const pathFrom = (p: unknown): string => {
    if (p === 0) return id;
    if (!Array.isArray(p) || p.length !== 2 || typeof p[1] !== 'string') invalid();
    const dir = dirs[p[0] as number];
    if (dir === undefined) invalid();
    return join(dir, p[1]);
  };
  let entry: FileEntry;
  if (Array.isArray(f)) {
    const forked = f.length === 14 && (f[12] === 0 || f[12] === 1);
    if (f.length !== 12 && !(f.length === 13 && f[12] === 1) && !forked) invalid();
    const [source, path, seq, size, mtimeMs, offset, head, acked, billed, ownedKeys, full, prefer, pending, fork] = f as unknown[];
    if (!SOURCES.includes(source) || !isCount(seq) || !isCount(billed) || (full !== 0 && full !== 1)) invalid();
    if (typeof acked !== 'string' || !HEX16.test(acked) || !isOwnedKeys(ownedKeys)) invalid();
    entry = {
      source: source as Source,
      path: pathFrom(path),
      seq,
      cursor: cursorFrom(size, mtimeMs, offset, head),
      buckets: null,
      billed,
      ackedHash: acked,
      ownedKeys,
      needsFullRead: full === 1,
    };
    if (prefer !== null) entry.preferPath = pathFrom(prefer);
    if (pending === 1) entry.pending = true;
    if (forked) entry.opencodeFork = forkFrom(fork);
  } else {
    if (!isObject(f) || !SOURCES.includes(f['source']) || !isCount(f['seq'])) invalid();
    const source = f['source'] as Source;
    const cursor = f['cursor'];
    if (!Array.isArray(cursor) || cursor.length !== 4) invalid();
    const acked = f['acked'];
    if (typeof acked !== 'string' || !HEX16.test(acked)) invalid();
    const ownedKeys = f['ownedKeys'] ?? '';
    if (!isOwnedKeys(ownedKeys)) invalid();
    const full = f['needsFullRead'];
    if (full !== undefined && full !== 1) invalid();
    if (f['pending'] !== undefined && f['pending'] !== 1) invalid();
    const buckets = bucketsFrom(f['buckets'], source);
    entry = {
      source,
      path: pathFrom(f['path']),
      seq: f['seq'],
      cursor: cursorFrom(...(cursor as [unknown, unknown, unknown, unknown])),
      buckets,
      billed: billedOf(buckets),
      ackedHash: acked,
      ownedKeys,
      needsFullRead: full === 1,
    };
    if (f['preferPath'] !== undefined) entry.preferPath = pathFrom(f['preferPath']);
    if (f['pending'] === 1) entry.pending = true;
    if (f['codexState'] !== undefined) {
      if (source !== 'codex' || !isCodexState(f['codexState'])) invalid();
      entry.codexState = f['codexState'];
    }
    if (f['opencodeFork'] !== undefined) entry.opencodeFork = forkFrom(f['opencodeFork']);
  }
  if (entry.ownedKeys && !DEDUPED_SOURCES.has(entry.source)) invalid();
  if (entry.preferPath !== undefined && entry.source !== 'codex') invalid();
  if (entry.opencodeFork !== undefined && entry.source !== 'opencode') invalid();
  return entry;
}

function fromDisk(value: unknown): LedgerState {
  if (!isObject(value) || value['version'] !== LEDGER_VERSION) invalid();
  const { redact, nextSeq, dirs, files, tombstones, retired = {}, rederive, lastRev = 0 } = value;
  if (!isCount(lastRev)) invalid();
  if (redact !== null && typeof redact !== 'boolean') invalid();
  if (!isCount(nextSeq) || !Array.isArray(dirs) || !dirs.every((d) => typeof d === 'string')) invalid();
  if (!isObject(files) || Array.isArray(files) || !isObject(tombstones) || Array.isArray(tombstones)) invalid();
  if (!isObject(retired) || Array.isArray(retired)) invalid();
  const pending = rederive === undefined ? [] : rederive === 1 ? ['claude'] : rederive;
  if (!Array.isArray(pending) || (rederive !== undefined && pending.length === 0)) invalid();
  if (new Set(pending).size !== pending.length || !pending.every((s) => DEDUPED_SOURCES.has(s as Source))) invalid();
  // Entries, tombstones and retired keys only ever exist after a scan has set the mode.
  const anyState = [files, tombstones, retired].some((o) => Object.keys(o).length > 0);
  if (redact === null && anyState) invalid();
  const state: LedgerState = {
    redact,
    nextSeq,
    files: {},
    tombstones: {},
    retired: {},
    rederive: pending as Source[],
    lastRev,
  };
  for (const [id, f] of Object.entries(files)) {
    const entry = fileFromDisk(id, f, dirs as string[]);
    if (entry.seq >= nextSeq) invalid();
    state.files[id] = entry;
  }
  for (const [id, t] of Object.entries(tombstones)) {
    if (state.files[id] || !Array.isArray(t) || (t.length !== 4 && t.length !== 5)) invalid();
    const [detectedAt, ownedKeys, acked, seq, source = 'claude'] = t as unknown[];
    if (!Number.isFinite(detectedAt) || !isOwnedKeys(ownedKeys) || !SOURCES.includes(source)) invalid();
    if (typeof acked !== 'string' || !HEX16.test(acked) || !isCount(seq) || seq >= nextSeq) invalid();
    if (ownedKeys && !DEDUPED_SOURCES.has(source as Source)) invalid();
    state.tombstones[id] = { source: source as Source, detectedAt: detectedAt as number, ownedKeys, ackedHash: acked, seq };
  }
  for (const [id, value] of Object.entries(retired)) {
    const [source, keys] = typeof value === 'string' ? ['claude', value] : Array.isArray(value) && value.length === 2 ? value : invalid();
    if (!DEDUPED_SOURCES.has(source as Source)) invalid();
    // A file that comes back takes its retired keys, so an id is never both live (or tombstoned) and retired.
    if (state.files[id] || state.tombstones[id] || !isOwnedKeys(keys) || keys === '') invalid();
    state.retired[id] = { source: source as Source, keys };
  }
  return state;
}

/**
 * A missing file is an empty ledger. Anything malformed is moved to `.bak` and replaced by an
 * empty ledger: a full rebuild, which is safe because the server mirrors each file.
 */
export function readState(path: string): LedgerState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
    throw err;
  }
  try {
    return fromDisk(JSON.parse(text));
  } catch {
    const backup = `${path}.bak`;
    renameSync(path, backup);
    console.warn(`Usage ledger ${path} is unreadable; moved it to ${backup} and starting a full rescan.`);
    return emptyState();
  }
}

/** Writes a temp file and renames it over `path`, which is atomic on every platform. */
export function writeState(path: string, state: LedgerState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(toDisk(state)), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
