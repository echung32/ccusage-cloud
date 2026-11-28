import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { configDir } from '../config.js';
import { redactPath } from '../redact.js';
import type { CodexState } from './codex.js';
import type { FileCursor } from './files.js';
import {
  billedOf,
  bucketKey,
  CHANNELS,
  emptyState,
  HASH_BYTES,
  parseBucketKey,
  readState,
  writeState,
  type FileBucket,
  type FileEntry,
  type LedgerState,
} from './ledger-store.js';
import { encodeProjectPath, legacyIdsFor } from './project.js';
import { ZERO_TOTALS, type Source, type UsageBucket, type UsageRecord } from './types.js';

export { bucketKey, type FileBucket, type FileEntry };

const DAY_MS = 24 * 60 * 60 * 1000;
/** A deleted owner's Claude keys stay owned this long, so surviving copies stay suppressed. */
export const TOMBSTONE_MS = 45 * DAY_MS;
/** An acknowledged file unmodified this long is compacted to its cursor and hashes. */
export const COLD_MS = 7 * DAY_MS;
/** Bucket hours are 'YYYY-MM-DDTHH', so a timestamp must fall in years 0000–9999. */
const MAX_BUCKET_MS = Date.UTC(10000, 0, 1);

export interface DirtyFile {
  fileKey: string;
  source: Source;
  /** The file's complete current bucket set; empty means "delete this file's rows". */
  buckets: UsageBucket[];
}

export interface ReadInput {
  source: Source;
  path: string;
  records: UsageRecord[];
  cursor: FileCursor;
  codexState?: CodexState;
}

export function ledgerPath(): string {
  return join(configDir(), 'ledger.json');
}

export function hourOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

/** The id the server stores a file's rows under. */
export function fileKeyOf(fileId: string): string {
  return createHash('sha256').update(fileId).digest('hex').slice(0, 16);
}

/** Order-independent hash of a complete bucket set. */
export function hashBuckets(buckets: Record<string, FileBucket>): string {
  const rows = Object.keys(buckets)
    .sort()
    .map((k) => [k, ...CHANNELS.map((c) => buckets[k]!.tokens[c]), buckets[k]!.requests]);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
}

const EMPTY_HASH = hashBuckets({});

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

function packHashes(hashes: string[]): string {
  return Buffer.from(hashes.join(''), 'hex').toString('base64');
}

function addBucket(into: Record<string, FileBucket>, key: string, b: FileBucket): void {
  const target = (into[key] ??= { tokens: { ...ZERO_TOTALS }, requests: 0 });
  for (const c of CHANNELS) target.tokens[c] += b.tokens[c];
  target.requests += b.requests;
}

/** The keys a redacted read would produce: the stored encoded project path, hashed. */
function redactKeys(buckets: Record<string, FileBucket>): Record<string, FileBucket> {
  const out: Record<string, FileBucket> = {};
  for (const [key, b] of Object.entries(buckets)) {
    const f = parseBucketKey(key);
    addBucket(out, bucketKey({ ...f, projectPath: f.projectPath && redactPath(f.projectPath) }), b);
  }
  return out;
}

export class Ledger {
  private state: LedgerState = emptyState();
  /** Claude dedupe key hash → owning file id, live or tombstoned. */
  private owners = new Map<string, string>();
  /** fileKey → file id, for live entries. */
  private byFileKey = new Map<string, string>();

  /** A missing ledger is empty; a malformed one is moved to `.bak` and replaced by an empty one. */
  static load(path: string): Ledger {
    const ledger = new Ledger();
    ledger.state = readState(path);
    for (const [id, entry] of Object.entries(ledger.state.files)) {
      ledger.claim(id, hashesOf(entry.ownedKeys));
      ledger.byFileKey.set(fileKeyOf(id), id);
    }
    for (const [id, t] of Object.entries(ledger.state.tombstones)) ledger.claim(id, hashesOf(t.ownedKeys));
    return ledger;
  }

  save(path: string): void {
    writeState(path, this.state);
  }

  /**
   * Sets the redaction mode for this scan. A change from the stored mode marks every entry for a
   * whole-file read, keeping entries, tombstones and baselines. Turning redaction on also re-keys
   * pending buckets at once, so a file that can't be re-read never uploads a plaintext project.
   * Returns whether the mode changed.
   */
  useRedactMode(redact: boolean): boolean {
    const previous = this.state.redact;
    this.state.redact = redact;
    if (previous === null || previous === redact) return false;
    for (const entry of Object.values(this.state.files)) {
      entry.needsFullRead = true;
      if (redact && entry.buckets) entry.buckets = redactKeys(entry.buckets);
    }
    return true;
  }

  file(fileId: string): FileEntry | undefined {
    return this.state.files[fileId];
  }

  fileIds(): string[] {
    return Object.keys(this.state.files);
  }

  /** First-sight order; files not yet in the ledger sort last. */
  seqOf(fileId: string): number {
    return this.state.files[fileId]?.seq ?? Number.POSITIVE_INFINITY;
  }

  /** Whether `fileId` already owns this Claude dedupe key from an earlier read. */
  ownsKey(fileId: string, dedupeKey: string): boolean {
    return this.owners.get(hashKey(dedupeKey)) === fileId;
  }

  markNeedsFullRead(fileId: string): void {
    const entry = this.state.files[fileId];
    if (entry) entry.needsFullRead = true;
  }

  /**
   * A whole-file read: replaces the file's buckets and owned keys and clears `needsFullRead`. With
   * `keepIfFewerTokens` (a switch to another copy of the same rollout), a result billing fewer
   * tokens than the stored baseline is rejected and the entry kept as is.
   * `released`: the file gave up keys it owned, so copies elsewhere may now count.
   */
  replaceFile(
    fileId: string,
    read: ReadInput,
    keepIfFewerTokens = false,
  ): { applied: boolean; released: boolean; malformed: number } {
    const entry = this.state.files[fileId];
    const { buckets, owned, malformed } = this.tally(fileId, read.records, {}, true);
    const billed = billedOf(buckets);
    if (keepIfFewerTokens && entry && billed < entry.billed) return { applied: false, released: false, malformed };
    const ownedNow = new Set(owned);
    const previous = entry ? hashesOf(entry.ownedKeys) : [];
    if (entry) this.release(fileId, entry.ownedKeys);
    const tombstone = this.state.tombstones[fileId];
    if (tombstone) {
      this.release(fileId, tombstone.ownedKeys);
      delete this.state.tombstones[fileId];
    }
    const next: FileEntry = {
      source: read.source,
      path: read.path,
      seq: entry?.seq ?? this.state.nextSeq++,
      cursor: read.cursor,
      buckets,
      billed,
      ackedHash: entry?.ackedHash ?? EMPTY_HASH,
      ownedKeys: packHashes(owned),
      needsFullRead: false,
    };
    if (read.codexState) next.codexState = read.codexState;
    if (!entry) this.byFileKey.set(fileKeyOf(fileId), fileId);
    this.state.files[fileId] = next;
    this.claim(fileId, owned);
    return { applied: true, released: previous.some((h) => !ownedNow.has(h)), malformed };
  }

  /** New lines appended to a live (not compacted) file already in the ledger. */
  appendFile(fileId: string, read: Omit<ReadInput, 'source' | 'path'>): { malformed: number } {
    const entry = this.state.files[fileId];
    if (!entry?.buckets) throw new Error(`appendFile: ${fileId} has no live entry`);
    const { buckets, owned, malformed } = this.tally(fileId, read.records, entry.buckets, false);
    entry.buckets = buckets;
    entry.billed = billedOf(buckets);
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
    return { malformed };
  }

  /**
   * A file that is gone and acknowledged: the server keeps its rows, so the entry is dropped. Its
   * owned keys stay owned for TOMBSTONE_MS, so copies in surviving files stay suppressed.
   */
  dropFile(fileId: string, now: number): void {
    const entry = this.state.files[fileId];
    if (!entry) return;
    delete this.state.files[fileId];
    this.byFileKey.delete(fileKeyOf(fileId));
    if (entry.ownedKeys) this.state.tombstones[fileId] = { detectedAt: now, ownedKeys: entry.ownedKeys };
  }

  expireTombstones(now: number): void {
    for (const [id, t] of Object.entries(this.state.tombstones)) {
      if (now - t.detectedAt < TOMBSTONE_MS) continue;
      this.release(id, t.ownedKeys);
      delete this.state.tombstones[id];
    }
  }

  /** Whether the file's current bucket set differs from the one the server acknowledged. */
  isDirty(fileId: string): boolean {
    const entry = this.state.files[fileId];
    return entry?.buckets != null && hashBuckets(entry.buckets) !== entry.ackedHash;
  }

  /** Compacts acknowledged files whose contents haven't changed for COLD_MS. Returns how many. */
  compactCold(now: number): number {
    let compacted = 0;
    for (const [id, entry] of Object.entries(this.state.files)) {
      if (entry.buckets === null || entry.needsFullRead || this.isDirty(id)) continue;
      if (now - entry.cursor.mtimeMs < COLD_MS) continue;
      entry.buckets = null;
      delete entry.codexState;
      compacted++;
    }
    return compacted;
  }

  dirtyFiles(): DirtyFile[] {
    return Object.entries(this.state.files)
      .filter(([id]) => this.isDirty(id))
      .map(([id, e]) => ({
        fileKey: fileKeyOf(id),
        source: e.source,
        buckets: Object.entries(e.buckets!).map(([key, b]) => {
          const fields = parseBucketKey(key);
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
    for (const fileKey of fileKeys) {
      const id = this.byFileKey.get(fileKey);
      const entry = id === undefined ? undefined : this.state.files[id];
      if (entry?.buckets) entry.ackedHash = hashBuckets(entry.buckets);
    }
  }

  stats(): { files: number; buckets: number; dirtyFiles: number } {
    const ids = Object.keys(this.state.files);
    return {
      files: ids.length,
      buckets: ids.reduce((n, id) => n + Object.keys(this.state.files[id]!.buckets ?? {}).length, 0),
      dirtyFiles: ids.filter((id) => this.isDirty(id)).length,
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
   * Adds records to a copy of `base`.
   * - A record whose time can't be bucketed is skipped and counted as malformed.
   * - Claude records sharing a dedupe key within this read are merged by the max of each channel
   *   (streamed blocks of one message).
   * - A key owned by another file, live or tombstoned, is skipped entirely. With `selfFree`, keys
   *   this file owns count as free, since a whole-file read re-derives them.
   */
  private tally(
    fileId: string,
    records: UsageRecord[],
    base: Record<string, FileBucket>,
    selfFree: boolean,
  ): { buckets: Record<string, FileBucket>; owned: string[]; malformed: number } {
    let malformed = 0;
    const merged = new Map<string, UsageRecord>();
    const toCredit: UsageRecord[] = [];
    for (const record of records) {
      const ts = record.timestampMs;
      if (!Number.isFinite(ts) || ts < 0 || ts >= MAX_BUCKET_MS) {
        malformed++;
        continue;
      }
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
    for (const [k, b] of Object.entries(base)) addBucket(buckets, k, b);
    for (const record of toCredit) {
      const encoded = encodeProjectPath(record.cwd);
      const key = bucketKey({
        source: record.source,
        hour: hourOf(record.timestampMs),
        sessionId: record.sessionId,
        model: record.model,
        speed: record.speed,
        // An unknown project stays '' rather than becoming the hash of ''.
        projectPath: this.state.redact && encoded ? redactPath(encoded) : encoded,
      });
      addBucket(buckets, key, record);
    }
    return { buckets, owned: [...merged.keys()], malformed };
  }
}
