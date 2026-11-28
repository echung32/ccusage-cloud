import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../config.js';
import { redactPath } from '../redact.js';
import { isCodexState, type CodexState } from './codex.js';
import type { FileCursor } from './files.js';
import { isObject } from './parse-helpers.js';
import { encodeProjectPath, legacyIdsFor } from './project.js';
import { ZERO_TOTALS, type Source, type TokenTotals, type UsageBucket, type UsageRecord } from './types.js';

const CHANNELS = Object.keys(ZERO_TOTALS) as (keyof TokenTotals)[];
/** Channels that are billed separately; `reasoning` is already inside `output`. */
const BILLED: readonly (keyof TokenTotals)[] = ['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'];
const LEDGER_VERSION = 1;
const HASH_BYTES = 8;
/** A deleted owner's Claude keys stay owned this long, so surviving copies stay suppressed. */
export const TOMBSTONE_MS = 45 * 24 * 60 * 60 * 1000;
const SOURCES: readonly unknown[] = ['claude', 'codex'];
const SPEEDS: readonly unknown[] = ['standard', 'fast', 'ultrafast'];

type BucketFields = Pick<UsageBucket, 'source' | 'hour' | 'sessionId' | 'model' | 'speed' | 'projectPath'>;

export interface FileBucket {
  tokens: TokenTotals;
  requests: number;
}

export interface FileEntry {
  source: Source;
  /** The physical file last read; a Codex rollout seen elsewhere is re-read from scratch. */
  path: string;
  cursor: FileCursor;
  /** Parser state for resuming an append; absent for `.zst` files, which are only ever read whole. */
  codexState?: CodexState;
  /** Claude dedupe keys this file owns: 8-byte sha256 prefixes, concatenated, base64. */
  ownedKeys: string;
  /** This file's complete usage, by bucket key. The server mirrors it per file. */
  buckets: Record<string, FileBucket>;
  /** The bucket set changed since the server last acknowledged this file. */
  dirty: boolean;
}

export interface DirtyFile {
  fileKey: string;
  source: Source;
  buckets: UsageBucket[];
}

/** A deleted file's owned keys, kept for TOMBSTONE_MS after the deletion was noticed. */
interface Tombstone {
  detectedAt: number;
  ownedKeys: string;
}

/** On disk: cursors and counts are arrays, and `path` is omitted when it equals the file id. */
interface DiskFile {
  source: Source;
  path?: string;
  cursor: [number, number, number, string];
  codexState?: CodexState;
  ownedKeys?: string;
  /** Token counts in CHANNELS order, then requests. */
  buckets: Record<string, number[]>;
  dirty?: 1;
}
interface DiskLedger {
  version: typeof LEDGER_VERSION;
  redact: boolean | null;
  files: Record<string, DiskFile>;
  tombstones: Record<string, [number, string]>;
}

export function ledgerPath(): string {
  return join(configDir(), 'ledger.json');
}

export function hourOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

export function bucketKey(b: BucketFields): string {
  return JSON.stringify([b.source, b.hour, b.sessionId, b.model, b.speed, b.projectPath]);
}

/** The id the server stores a file's rows under. */
export function fileKeyOf(fileId: string): string {
  return createHash('sha256').update(fileId).digest('hex').slice(0, 16);
}

function hashKey(dedupeKey: string): string {
  return createHash('sha256').update(dedupeKey).digest().subarray(0, HASH_BYTES).toString('hex');
}

function hashesOf(ownedKeys: string): string[] {
  const buf = Buffer.from(ownedKeys, 'base64');
  const out: string[] = [];
  for (let i = 0; i + HASH_BYTES <= buf.length; i += HASH_BYTES) {
    out.push(buf.subarray(i, i + HASH_BYTES).toString('hex'));
  }
  return out;
}

function packHashes(hashes: Iterable<string>): string {
  return Buffer.from([...hashes].join(''), 'hex').toString('base64');
}

function billedTotal(buckets: Record<string, FileBucket>): number {
  let total = 0;
  for (const b of Object.values(buckets)) for (const c of BILLED) total += b.tokens[c];
  return total;
}

function sameBuckets(a: Record<string, FileBucket>, b: Record<string, FileBucket>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => {
    const x = a[k]!;
    const y = b[k];
    return y !== undefined && x.requests === y.requests && CHANNELS.every((c) => x.tokens[c] === y.tokens[c]);
  });
}

function invalid(): never {
  throw new Error('invalid ledger');
}

function isCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function fieldsOf(key: string): BucketFields {
  const f: unknown = JSON.parse(key);
  if (!Array.isArray(f) || f.length !== 6 || !f.every((s) => typeof s === 'string')) invalid();
  const [source, hour, sessionId, model, speed, projectPath] = f as string[];
  if (!SOURCES.includes(source) || !SPEEDS.includes(speed)) invalid();
  return { source, hour, sessionId, model, speed, projectPath } as BucketFields;
}

function isOwnedKeys(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const buf = Buffer.from(value, 'base64');
  return buf.length % HASH_BYTES === 0 && buf.toString('base64') === value;
}

function fileFromDisk(id: string, f: unknown): FileEntry {
  if (!isObject(f) || !SOURCES.includes(f['source']) || !isObject(f['buckets'])) invalid();
  const source = f['source'] as Source;
  const cursor = f['cursor'];
  if (!Array.isArray(cursor) || cursor.length !== 4) invalid();
  const [size, mtimeMs, offset, head] = cursor as unknown[];
  if (!isCount(size) || typeof mtimeMs !== 'number' || !isCount(offset) || typeof head !== 'string') invalid();
  if (offset > size) invalid();
  const path = f['path'] ?? id;
  if (typeof path !== 'string') invalid();
  const ownedKeys = f['ownedKeys'] ?? '';
  if (!isOwnedKeys(ownedKeys)) invalid();
  if (ownedKeys && source !== 'claude') invalid();
  const dirty = f['dirty'];
  if (dirty !== undefined && dirty !== 1) invalid();
  const buckets: Record<string, FileBucket> = {};
  for (const [key, counts] of Object.entries(f['buckets'])) {
    if (fieldsOf(key).source !== source) invalid();
    if (!Array.isArray(counts) || counts.length !== CHANNELS.length + 1 || !counts.every(isCount)) invalid();
    buckets[key] = {
      tokens: Object.fromEntries(CHANNELS.map((c, i) => [c, counts[i]])) as unknown as TokenTotals,
      requests: counts[CHANNELS.length] as number,
    };
  }
  const entry: FileEntry = { source, path, cursor: { size, mtimeMs, offset, head }, ownedKeys, buckets, dirty: dirty === 1 };
  if (f['codexState'] !== undefined) {
    if (source !== 'codex' || !isCodexState(f['codexState'])) invalid();
    entry.codexState = f['codexState'];
  }
  return entry;
}

export class Ledger {
  private files: Record<string, FileEntry> = {};
  private tombstones: Record<string, Tombstone> = {};
  /** The redaction mode the buckets were built under; null for a ledger never scanned. */
  private redactMode: boolean | null = null;
  /** Claude dedupe key hash → owning file id, live or tombstoned. */
  private owners = new Map<string, string>();

  /**
   * A missing file is an empty ledger. Anything malformed or inconsistent is moved to `.bak` and
   * replaced by an empty ledger: a full rebuild, which is safe because the server mirrors per file.
   */
  static load(path: string): Ledger {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Ledger();
      throw err;
    }
    try {
      return Ledger.fromDisk(JSON.parse(text));
    } catch {
      const backup = `${path}.bak`;
      renameSync(path, backup);
      console.warn(`Usage ledger ${path} is unreadable; moved it to ${backup} and starting a full rescan.`);
      return new Ledger();
    }
  }

  private static fromDisk(value: unknown): Ledger {
    if (!isObject(value) || value['version'] !== LEDGER_VERSION) invalid();
    const { redact, files, tombstones } = value;
    if (redact !== null && typeof redact !== 'boolean') invalid();
    if (!isObject(files) || !isObject(tombstones)) invalid();
    const ledger = new Ledger();
    ledger.redactMode = redact;
    for (const [id, f] of Object.entries(files)) {
      const entry = fileFromDisk(id, f);
      ledger.files[id] = entry;
      ledger.claim(id, hashesOf(entry.ownedKeys));
    }
    for (const [id, t] of Object.entries(tombstones)) {
      if (ledger.files[id] || !Array.isArray(t) || t.length !== 2) invalid();
      const [detectedAt, ownedKeys] = t as unknown[];
      if (typeof detectedAt !== 'number' || !isOwnedKeys(ownedKeys)) invalid();
      ledger.tombstones[id] = { detectedAt, ownedKeys };
      ledger.claim(id, hashesOf(ownedKeys));
    }
    return ledger;
  }

  private toDisk(): DiskLedger {
    const files: Record<string, DiskFile> = {};
    for (const [id, f] of Object.entries(this.files)) {
      const disk: DiskFile = {
        source: f.source,
        cursor: [f.cursor.size, f.cursor.mtimeMs, f.cursor.offset, f.cursor.head],
        buckets: Object.fromEntries(
          Object.entries(f.buckets).map(([k, b]) => [k, [...CHANNELS.map((c) => b.tokens[c]), b.requests]]),
        ),
      };
      if (f.path !== id) disk.path = f.path;
      if (f.codexState) disk.codexState = f.codexState;
      if (f.ownedKeys) disk.ownedKeys = f.ownedKeys;
      if (f.dirty) disk.dirty = 1;
      files[id] = disk;
    }
    const tombstones: Record<string, [number, string]> = {};
    for (const [id, t] of Object.entries(this.tombstones)) tombstones[id] = [t.detectedAt, t.ownedKeys];
    return { version: LEDGER_VERSION, redact: this.redactMode, files, tombstones };
  }

  /** Writes a temp file and renames it over `path`, which is atomic on every platform. */
  save(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(this.toDisk()), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  /**
   * Sets the redaction mode for this scan. A change from the stored mode discards every live
   * entry, so each file is rebuilt and re-uploaded under the new mode. Returns whether it did.
   */
  useRedactMode(redact: boolean): boolean {
    const rebuild = this.redactMode !== null && this.redactMode !== redact;
    if (rebuild) {
      for (const [id, entry] of Object.entries(this.files)) this.release(id, entry.ownedKeys);
      this.files = {};
    }
    this.redactMode = redact;
    return rebuild;
  }

  file(fileId: string): FileEntry | undefined {
    return this.files[fileId];
  }

  fileIds(): string[] {
    return Object.keys(this.files);
  }

  /** Whether `fileId` already owns this Claude dedupe key from an earlier read. */
  ownsKey(fileId: string, dedupeKey: string): boolean {
    return this.owners.get(hashKey(dedupeKey)) === fileId;
  }

  /**
   * A whole-file read: replaces the file's buckets and owned keys. With `keepIfFewerTokens` (a
   * switch to another copy of the same rollout), a result billing fewer tokens than the stored one
   * is rejected and the entry kept as is. Returns whether it was applied.
   */
  replaceFile(
    fileId: string,
    read: { source: Source; path: string; records: UsageRecord[]; cursor: FileCursor; codexState?: CodexState },
    keepIfFewerTokens = false,
  ): boolean {
    const entry = this.files[fileId];
    const { buckets, owned } = this.tally(fileId, read.records, {}, true);
    if (keepIfFewerTokens && entry && billedTotal(buckets) < billedTotal(entry.buckets)) return false;
    if (entry) this.release(fileId, entry.ownedKeys);
    const tombstone = this.tombstones[fileId];
    if (tombstone) {
      this.release(fileId, tombstone.ownedKeys);
      delete this.tombstones[fileId];
    }
    const next: FileEntry = {
      source: read.source,
      path: read.path,
      cursor: read.cursor,
      ownedKeys: packHashes(owned),
      buckets,
      dirty: (entry?.dirty ?? false) || !sameBuckets(entry?.buckets ?? {}, buckets),
    };
    if (read.codexState) next.codexState = read.codexState;
    this.files[fileId] = next;
    this.claim(fileId, owned);
    return true;
  }

  /** New lines appended to a file already in the ledger. */
  appendFile(
    fileId: string,
    read: { records: UsageRecord[]; cursor: FileCursor; codexState?: CodexState },
  ): void {
    const entry = this.files[fileId];
    if (!entry) throw new Error(`appendFile: ${fileId} is not in the ledger`);
    const { buckets, owned } = this.tally(fileId, read.records, entry.buckets, false);
    if (!sameBuckets(entry.buckets, buckets)) entry.dirty = true;
    entry.buckets = buckets;
    entry.cursor = read.cursor;
    if (read.codexState) entry.codexState = read.codexState;
    else delete entry.codexState;
    if (owned.length > 0) {
      entry.ownedKeys = Buffer.concat([
        Buffer.from(entry.ownedKeys, 'base64'),
        Buffer.from(owned.join(''), 'hex'),
      ]).toString('base64');
      this.claim(fileId, owned);
    }
  }

  /**
   * A file that is gone: the server keeps its rows, so the entry is dropped. Its owned keys stay
   * owned for TOMBSTONE_MS, so copies in surviving files stay suppressed.
   */
  dropFile(fileId: string, now: number): void {
    const entry = this.files[fileId];
    if (!entry) return;
    delete this.files[fileId];
    if (entry.ownedKeys) this.tombstones[fileId] = { detectedAt: now, ownedKeys: entry.ownedKeys };
  }

  expireTombstones(now: number): void {
    for (const [id, t] of Object.entries(this.tombstones)) {
      if (now - t.detectedAt < TOMBSTONE_MS) continue;
      this.release(id, t.ownedKeys);
      delete this.tombstones[id];
    }
  }

  dirtyFiles(): DirtyFile[] {
    return Object.entries(this.files)
      .filter(([, e]) => e.dirty)
      .map(([id, e]) => ({
        fileKey: fileKeyOf(id),
        source: e.source,
        buckets: Object.entries(e.buckets).map(([key, b]) => {
          const fields = fieldsOf(key);
          return {
            ...fields,
            tokens: { ...b.tokens },
            requests: b.requests,
            legacyIds: legacyIdsFor(fields.source, fields.sessionId, e.path),
          };
        }),
      }));
  }

  markClean(fileKeys: string[]): void {
    const keys = new Set(fileKeys);
    for (const [id, entry] of Object.entries(this.files)) {
      if (entry.dirty && keys.has(fileKeyOf(id))) entry.dirty = false;
    }
  }

  stats(): { files: number; buckets: number; dirtyFiles: number } {
    const entries = Object.values(this.files);
    return {
      files: entries.length,
      buckets: entries.reduce((n, e) => n + Object.keys(e.buckets).length, 0),
      dirtyFiles: entries.filter((e) => e.dirty).length,
    };
  }

  private claim(fileId: string, hashes: Iterable<string>): void {
    for (const hash of hashes) if (!this.owners.has(hash)) this.owners.set(hash, fileId);
  }

  private release(fileId: string, ownedKeys: string): void {
    for (const hash of hashesOf(ownedKeys)) {
      if (this.owners.get(hash) === fileId) this.owners.delete(hash);
    }
  }

  /**
   * Adds records to a copy of `base`. Claude records sharing a dedupe key within this read are
   * merged by the max of each channel (streamed blocks of one message); a key owned by another
   * file, live or tombstoned, is skipped entirely. `selfFree`: keys this file owns count as free
   * (a whole-file read re-derives them).
   */
  private tally(
    fileId: string,
    records: UsageRecord[],
    base: Record<string, FileBucket>,
    selfFree: boolean,
  ): { buckets: Record<string, FileBucket>; owned: string[] } {
    const merged = new Map<string, UsageRecord>();
    const toCredit: UsageRecord[] = [];
    for (const record of records) {
      if (record.source !== 'claude' || record.dedupeKey === null) {
        toCredit.push(record);
        continue;
      }
      const hash = hashKey(record.dedupeKey);
      const owner = this.owners.get(hash);
      if (owner !== undefined && !(selfFree && owner === fileId)) continue;
      const first = merged.get(hash);
      if (first) {
        for (const c of CHANNELS) first.tokens[c] = Math.max(first.tokens[c], record.tokens[c]);
        continue;
      }
      const copy = { ...record, tokens: { ...record.tokens } };
      merged.set(hash, copy);
      toCredit.push(copy);
    }
    const buckets: Record<string, FileBucket> = {};
    for (const [k, b] of Object.entries(base)) buckets[k] = { tokens: { ...b.tokens }, requests: b.requests };
    for (const record of toCredit) {
      const encoded = encodeProjectPath(record.cwd);
      const key = bucketKey({
        source: record.source,
        hour: hourOf(record.timestampMs),
        sessionId: record.sessionId,
        model: record.model,
        speed: record.speed,
        // An unknown project stays '' rather than becoming the hash of ''.
        projectPath: this.redactMode && encoded ? redactPath(encoded) : encoded,
      });
      const bucket = (buckets[key] ??= { tokens: { ...ZERO_TOTALS }, requests: 0 });
      for (const c of CHANNELS) bucket.tokens[c] += record.tokens[c];
      bucket.requests += record.requests;
    }
    return { buckets, owned: [...merged.keys()] };
  }
}
