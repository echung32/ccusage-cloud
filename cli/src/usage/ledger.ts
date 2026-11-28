import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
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
  mergeRederiveGroup,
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
/** A deleted file's state (owned keys, acknowledged hash, seq) is kept this long. */
export const TOMBSTONE_MS = 45 * DAY_MS;
/** An acknowledged file unmodified this long is compacted to its cursor and hashes. */
export const COLD_MS = 7 * DAY_MS;
/**
 * The JS Date range, narrowed to four-digit years: bucket hours are 'YYYY-MM-DDTHH', which
 * toISOString only produces for years 0000–9999. Times before 1970 are fine.
 */
const MIN_BUCKET_MS = Date.parse('0000-01-01T00:00:00.000Z');
const MAX_BUCKET_MS = Date.parse('9999-12-31T23:59:59.999Z');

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

/**
 * The hash of a bucket set as uploaded (a DirtyFile's, so with redaction applied); the server
 * stores it, and it is what the ledger compares the server's state against (R31).
 */
export function hashUploaded(buckets: UsageBucket[]): string {
  const set: Record<string, FileBucket> = {};
  for (const b of buckets) addBucket(set, bucketKey(b), { tokens: b.tokens, requests: b.requests });
  return hashBuckets(set);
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

function packHashes(hashes: string[]): string {
  return Buffer.from(hashes.join(''), 'hex').toString('base64');
}

function addBucket(into: Record<string, FileBucket>, key: string, b: FileBucket): void {
  const target = (into[key] ??= { tokens: { ...ZERO_TOTALS }, requests: 0 });
  for (const c of CHANNELS) target.tokens[c] += b.tokens[c];
  target.requests += b.requests;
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
   * Sets the redaction mode for this scan. Buckets hold raw projects and redaction is applied to
   * what is uploaded and acknowledged, so a change needs no rebuild of live entries: they turn dirty
   * on their own. Compacted entries have no buckets to show, so they are flagged for a whole-file
   * read. Returns whether the mode changed.
   */
  useRedactMode(redact: boolean): boolean {
    const previous = this.state.redact;
    this.state.redact = redact;
    if (previous === null || previous === redact) return false;
    for (const entry of Object.values(this.state.files)) if (entry.buckets === null) entry.needsFullRead = true;
    return true;
  }

  file(fileId: string): FileEntry | undefined {
    return this.state.files[fileId];
  }

  fileIds(): string[] {
    return Object.keys(this.state.files);
  }

  seqOf(fileId: string): number {
    return this.state.files[fileId]?.seq ?? Number.POSITIVE_INFINITY;
  }

  /** Whether `fileId` already owns this Claude dedupe key from an earlier read. */
  ownsKey(fileId: string, dedupeKey: string): boolean {
    return this.owners.get(hashKey(dedupeKey)) === fileId;
  }

  /**
   * Registers a file at discovery, so its seq reflects first sight even if it can't be read yet.
   * The placeholder has no buckets (never dirty) and needs a whole-file read. A file that comes
   * back within the tombstone window revives its seq, acknowledged hash and owned keys.
   */
  discover(fileId: string, source: Source, path: string): void {
    if (this.state.files[fileId]) return;
    const tombstone = this.state.tombstones[fileId];
    delete this.state.tombstones[fileId];
    this.state.files[fileId] = {
      source,
      path,
      seq: tombstone?.seq ?? this.state.nextSeq++,
      cursor: { size: 0, mtimeMs: 0, offset: 0, head: '' },
      buckets: null,
      billed: 0,
      ackedHash: tombstone?.ackedHash ?? EMPTY_HASH,
      ownedKeys: tombstone?.ownedKeys ?? '',
      needsFullRead: true,
    };
    this.byFileKey.set(fileKeyOf(fileId), fileId);
  }

  markNeedsFullRead(fileId: string): void {
    const entry = this.state.files[fileId];
    if (entry) entry.needsFullRead = true;
  }

  /** Lets go of every key the file owns, ahead of a re-read that re-derives ownership. */
  releaseOwnership(fileId: string): void {
    const entry = this.state.files[fileId];
    if (entry) this.release(fileId, entry.ownedKeys);
  }

  /**
   * Live files seen later than `fileId` that own keys among these records: first-wins is out of
   * order. A tombstoned owner is never returned: within its window it stays the owner whatever its
   * seq, so its copies stay suppressed and there is nothing to re-derive.
   */
  laterOwners(fileId: string, records: UsageRecord[]): string[] {
    const seq = this.seqOf(fileId);
    const out = new Set<string>();
    for (const r of records) {
      if (r.source !== 'claude' || r.dedupeKey === null) continue;
      const owner = this.owners.get(hashKey(r.dedupeKey));
      if (owner === undefined || owner === fileId) continue;
      const live = this.state.files[owner];
      if (live !== undefined && live.seq > seq) out.add(owner);
    }
    return [...out];
  }

  /** Groups of directories with a pending ownership re-derive (R23, R25), persisted across scans. */
  rederiveGroups(): string[][] {
    return this.state.rederive.map((g) => [...g]);
  }

  /** Marks directories linked by one claim (or a single directory) as one re-derive group. */
  markRederive(dirs: string[]): void {
    this.state.rederive = mergeRederiveGroup(this.state.rederive, dirs);
  }

  /** After a re-derive pass: clears every group none of whose directories is `incomplete`. */
  settleRederive(incomplete: Set<string>): void {
    this.state.rederive = this.state.rederive.filter((g) => g.some((d) => incomplete.has(d)));
  }

  /**
   * A whole-file read: replaces the file's buckets and owned keys and clears `needsFullRead`.
   * - With `keepIfFewerTokens` (a switch to another copy of the same rollout), a result billing
   *   fewer tokens than the stored baseline is rejected, and the kept copy becomes `preferPath`.
   * - `released`: the file (or the tombstone it revived) gave up keys, so copies elsewhere may count.
   */
  replaceFile(
    fileId: string,
    read: ReadInput,
    keepIfFewerTokens = false,
  ): { applied: boolean; released: boolean; malformed: number } {
    const entry = this.state.files[fileId];
    const { buckets, owned, malformed } = this.tally(fileId, read.records, {}, true);
    const billed = billedOf(buckets);
    if (keepIfFewerTokens && entry && entry.path !== read.path && billed < entry.billed) {
      entry.preferPath = entry.path;
      return { applied: false, released: false, malformed };
    }
    const tombstone = this.state.tombstones[fileId];
    delete this.state.tombstones[fileId];
    const previousKeys = entry?.ownedKeys ?? tombstone?.ownedKeys ?? '';
    this.release(fileId, previousKeys);
    const ownedNow = new Set(owned);
    const next: FileEntry = {
      source: read.source,
      path: read.path,
      seq: entry?.seq ?? tombstone?.seq ?? this.state.nextSeq++,
      cursor: read.cursor,
      buckets,
      billed,
      ackedHash: entry?.ackedHash ?? tombstone?.ackedHash ?? EMPTY_HASH,
      ownedKeys: packHashes(owned),
      needsFullRead: false,
    };
    if (read.codexState) next.codexState = read.codexState;
    if (entry?.preferPath === read.path) next.preferPath = read.path;
    if (entry?.pending) next.pending = true;
    if (!entry) this.byFileKey.set(fileKeyOf(fileId), fileId);
    this.state.files[fileId] = next;
    this.claim(fileId, owned);
    return { applied: true, released: hashesOf(previousKeys).some((h) => !ownedNow.has(h)), malformed };
  }

  /** New lines appended to a live (read, not compacted) file. */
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
   * A file that is gone and acknowledged: the server keeps its rows, so the entry is dropped. For
   * TOMBSTONE_MS its owned keys stay owned (copies elsewhere stay suppressed) and its seq and
   * acknowledged hash can be revived if it comes back. Every dropped file is tombstoned, even an
   * empty one, so a restore keeps its discovery order.
   */
  dropFile(fileId: string, now: number): void {
    const entry = this.state.files[fileId];
    if (!entry) return;
    delete this.state.files[fileId];
    this.byFileKey.delete(fileKeyOf(fileId));
    this.state.tombstones[fileId] = {
      detectedAt: now,
      ownedKeys: entry.ownedKeys,
      ackedHash: entry.ackedHash,
      seq: entry.seq,
    };
  }

  /**
   * Drops tombstones older than TOMBSTONE_MS, releasing their keys. Each expired Claude tombstone
   * marks its directory for a re-derive, owned keys or not (R25). A Claude file id is its path;
   * a `codex:` id has no directory to re-derive.
   */
  expireTombstones(now: number): void {
    for (const [id, t] of Object.entries(this.state.tombstones)) {
      if (now - t.detectedAt < TOMBSTONE_MS) continue;
      this.release(id, t.ownedKeys);
      if (!id.startsWith('codex:')) this.markRederive([dirname(id)]);
      delete this.state.tombstones[id];
    }
  }

  /**
   * Whether the file must be uploaded: pending (even while compacted and not yet re-read, R29), or
   * its uploaded form differs from the acknowledged one.
   */
  isDirty(fileId: string): boolean {
    const entry = this.state.files[fileId];
    if (entry === undefined) return false;
    if (entry.pending) return true;
    return entry.buckets !== null && hashBuckets(this.view(entry.buckets)) !== entry.ackedHash;
  }

  /** Dirty with buckets to send; a pending compacted file waits for its re-read. */
  private uploadable(fileId: string): boolean {
    return this.state.files[fileId]!.buckets !== null && this.isDirty(fileId);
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
      .filter(([id]) => this.uploadable(id))
      .map(([id, e]) => ({
        fileKey: fileKeyOf(id),
        source: e.source,
        buckets: Object.entries(this.view(e.buckets!)).map(([key, b]) => {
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

  /** The rev of the latest sync run; 0 before the first. */
  lastRev(): number {
    return this.state.lastRev;
  }

  /**
   * Starts a sync run: its rev is `candidate`, or one past the last rev if that is lower, so revs
   * from one ledger only ever grow. The caller saves before sending anything.
   */
  nextRev(candidate: number): number {
    this.state.lastRev = Math.max(Math.trunc(candidate), this.state.lastRev + 1);
    return this.state.lastRev;
  }

  /**
   * During a sync, before and after the scan (R31): the server's state replaces the
   * acknowledgement cache, so whether a file is dirty is the server's call. A file is clean only if
   * the server has it complete under the hash of its current bucket set.
   * - A live entry takes the server's hash as acknowledged when complete, and is pending otherwise.
   * - A compacted entry can't be hashed, so unless the server holds it complete under its
   *   acknowledged hash it is re-read whole and pending.
   * Files the server has that the ledger doesn't know are left alone. A hash that isn't one this
   * CLI computes matches nothing.
   */
  applyServerState(server: ReadonlyMap<string, { hash: string; complete: boolean }>): void {
    for (const [id, entry] of Object.entries(this.state.files)) {
      const s = server.get(fileKeyOf(id));
      const confirmed = s?.complete === true && /^[0-9a-f]{16}$/.test(s.hash) ? s.hash : null;
      if (entry.buckets !== null && confirmed !== null) {
        entry.ackedHash = confirmed;
        delete entry.pending;
      } else if (entry.buckets === null && confirmed === entry.ackedHash) {
        delete entry.pending;
      } else {
        if (entry.buckets === null) entry.needsFullRead = true;
        entry.pending = true;
      }
    }
  }

  /** Before an upload's first request: the files stay dirty until markClean, whatever they hash to (R27). */
  markPending(fileKeys: string[]): void {
    for (const fileKey of fileKeys) {
      const id = this.byFileKey.get(fileKey);
      const entry = id === undefined ? undefined : this.state.files[id];
      if (entry) entry.pending = true;
    }
  }

  /** `--rescan` (R27): every entry is re-read whole and re-uploaded as a complete set, empty or not. */
  markAllForRescan(): void {
    for (const entry of Object.values(this.state.files)) {
      entry.needsFullRead = true;
      entry.pending = true;
    }
  }

  markClean(fileKeys: string[]): void {
    for (const fileKey of fileKeys) {
      const id = this.byFileKey.get(fileKey);
      const entry = id === undefined ? undefined : this.state.files[id];
      if (!entry?.buckets) continue;
      entry.ackedHash = hashBuckets(this.view(entry.buckets));
      delete entry.pending;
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

  /** Buckets as uploaded: with redaction on, each non-empty project is hashed. */
  private view(buckets: Record<string, FileBucket>): Record<string, FileBucket> {
    if (!this.state.redact) return buckets;
    const out: Record<string, FileBucket> = {};
    for (const [key, b] of Object.entries(buckets)) {
      const f = parseBucketKey(key);
      // An unknown project stays '' rather than becoming the hash of ''.
      addBucket(out, bucketKey({ ...f, projectPath: f.projectPath && redactPath(f.projectPath) }), b);
    }
    return out;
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
   * Adds records to a copy of `base`, keyed by the raw encoded project.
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
      if (!Number.isFinite(ts) || ts < MIN_BUCKET_MS || ts > MAX_BUCKET_MS) {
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
      const key = bucketKey({
        source: record.source,
        hour: hourOf(record.timestampMs),
        sessionId: record.sessionId,
        model: record.model,
        speed: record.speed,
        projectPath: encodeProjectPath(record.cwd),
      });
      addBucket(buckets, key, record);
    }
    return { buckets, owned: [...merged.keys()], malformed };
  }
}
