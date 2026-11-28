import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../config.js';
import { redactPath } from '../redact.js';
import type { CodexState } from './codex.js';
import type { FileCursor } from './files.js';
import { isObject } from './parse-helpers.js';
import { encodeProjectPath, legacyIdsFor } from './project.js';
import { ZERO_TOTALS, type TokenTotals, type UsageBucket, type UsageRecord } from './types.js';

const CHANNELS = Object.keys(ZERO_TOTALS) as (keyof TokenTotals)[];
const LEDGER_VERSION = 1;
const HASH_BYTES = 8;

type Contribution = TokenTotals & { requests: number };
type BucketFields = Pick<UsageBucket, 'source' | 'hour' | 'sessionId' | 'model' | 'speed' | 'projectPath'>;

export interface FileEntry {
  /** The physical file last read; a Codex rollout seen elsewhere is re-read from scratch. */
  path: string;
  cursor: FileCursor;
  /** Parser state for resuming an append; absent for `.zst` files, which are only ever read whole. */
  codexState?: CodexState;
  /** Claude dedupe keys this file owns: 8-byte sha256 prefixes, concatenated, base64. */
  ownedKeys: string;
  /** What this file added to each bucket, so a reset can subtract exactly that. */
  contributions: Record<string, Contribution>;
}

interface Bucket extends UsageBucket {
  dirty: boolean;
  /** The part of the totals folded in from deleted files, which no live file accounts for. */
  frozen?: Contribution;
}

/**
 * On disk, token counts are arrays in CHANNELS order followed by `requests`, buckets are
 * `[tokens, requests, dirty, legacyIds, frozen?]` with their fields recovered from the key, and a
 * file's `path` is omitted when it equals its id.
 */
interface DiskFile {
  path?: string;
  cursor: FileCursor;
  codexState?: CodexState;
  ownedKeys?: string;
  contributions: Record<string, number[]>;
}
type DiskBucket = [number[], number, 0 | 1, string[]] | [number[], number, 0 | 1, string[], number[]];
interface DiskLedger {
  version: typeof LEDGER_VERSION;
  files: Record<string, DiskFile>;
  buckets: Record<string, DiskBucket>;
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

function addInto(target: TokenTotals, delta: TokenTotals, sign: 1 | -1 = 1): void {
  for (const c of CHANNELS) target[c] += sign * delta[c];
}

const zeroContribution = (): Contribution => ({ ...ZERO_TOTALS, requests: 0 });

function invalid(): never {
  throw new Error('invalid ledger');
}

function counts(value: unknown, length: number): number[] {
  if (!Array.isArray(value) || value.length !== length) invalid();
  if (!value.every((n) => typeof n === 'number' && Number.isFinite(n))) invalid();
  return value as number[];
}

function packTokens(t: TokenTotals): number[] {
  return CHANNELS.map((c) => t[c]);
}

function unpackTokens(value: unknown): TokenTotals {
  const a = counts(value, CHANNELS.length);
  return Object.fromEntries(CHANNELS.map((c, i) => [c, a[i]])) as unknown as TokenTotals;
}

function packContribution(c: Contribution): number[] {
  return [...packTokens(c), c.requests];
}

function unpackContribution(value: unknown): Contribution {
  const a = counts(value, CHANNELS.length + 1);
  return { ...unpackTokens(a.slice(0, CHANNELS.length)), requests: a[CHANNELS.length]! };
}

function fieldsOf(key: string): BucketFields {
  const f: unknown = JSON.parse(key);
  if (!Array.isArray(f) || f.length !== 6 || !f.every((s) => typeof s === 'string')) invalid();
  const [source, hour, sessionId, model, speed, projectPath] = f as string[];
  return { source, hour, sessionId, model, speed, projectPath } as BucketFields;
}

export class Ledger {
  private files: Record<string, FileEntry> = {};
  private buckets: Record<string, Bucket> = {};
  /** Claude dedupe key hash → the file that owns it, rebuilt from every file's `ownedKeys`. */
  private owners = new Map<string, string>();

  /** A missing file is an empty ledger; a corrupt one is moved to `.bak` and replaced by an empty one. */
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
    const { files, buckets } = value;
    if (!isObject(files) || !isObject(buckets)) invalid();
    const ledger = new Ledger();
    for (const [id, f] of Object.entries(files)) {
      if (!isObject(f) || !isObject(f['cursor']) || !isObject(f['contributions'])) invalid();
      const ownedKeys = typeof f['ownedKeys'] === 'string' ? f['ownedKeys'] : '';
      const entry: FileEntry = {
        path: typeof f['path'] === 'string' ? f['path'] : id,
        cursor: f['cursor'] as unknown as FileCursor,
        ownedKeys,
        contributions: Object.fromEntries(
          Object.entries(f['contributions']).map(([k, c]) => [k, unpackContribution(c)]),
        ),
      };
      if (isObject(f['codexState'])) entry.codexState = f['codexState'] as unknown as CodexState;
      ledger.files[id] = entry;
      for (const hash of hashesOf(ownedKeys)) if (!ledger.owners.has(hash)) ledger.owners.set(hash, id);
    }
    for (const [key, b] of Object.entries(buckets)) {
      if (!Array.isArray(b) || (b.length !== 4 && b.length !== 5)) invalid();
      const [tokens, requests, dirty, legacyIds, frozen] = b as unknown[];
      if (typeof requests !== 'number' || !Array.isArray(legacyIds)) invalid();
      const bucket: Bucket = {
        ...fieldsOf(key),
        tokens: unpackTokens(tokens),
        requests,
        legacyIds: legacyIds.filter((s): s is string => typeof s === 'string'),
        dirty: dirty === 1,
      };
      if (frozen !== undefined) bucket.frozen = unpackContribution(frozen);
      ledger.buckets[key] = bucket;
    }
    return ledger;
  }

  private toDisk(): DiskLedger {
    const files: Record<string, DiskFile> = {};
    for (const [id, f] of Object.entries(this.files)) {
      const disk: DiskFile = {
        cursor: f.cursor,
        contributions: Object.fromEntries(
          Object.entries(f.contributions).map(([k, c]) => [k, packContribution(c)]),
        ),
      };
      if (f.path !== id) disk.path = f.path;
      if (f.codexState) disk.codexState = f.codexState;
      if (f.ownedKeys) disk.ownedKeys = f.ownedKeys;
      files[id] = disk;
    }
    const buckets: Record<string, DiskBucket> = {};
    for (const [key, b] of Object.entries(this.buckets)) {
      const base: DiskBucket = [packTokens(b.tokens), b.requests, b.dirty ? 1 : 0, b.legacyIds];
      buckets[key] = b.frozen ? [...base, packContribution(b.frozen)] : base;
    }
    return { version: LEDGER_VERSION, files, buckets };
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

  /** Takes back everything the file contributed and releases the dedupe keys it owned. */
  resetFile(fileId: string): void {
    const entry = this.files[fileId];
    if (!entry) return;
    for (const [key, contribution] of Object.entries(entry.contributions)) {
      const bucket = this.buckets[key];
      if (!bucket) continue;
      addInto(bucket.tokens, contribution, -1);
      bucket.requests -= contribution.requests;
      bucket.dirty = true;
    }
    this.removeEntry(fileId, entry);
  }

  /**
   * For a file that is gone: its contributions become part of each bucket's frozen base, so the
   * totals stay as they are and nothing is marked dirty. A deleted file can't be resumed or
   * forked, so its dedupe keys are released.
   */
  freezeFile(fileId: string): void {
    const entry = this.files[fileId];
    if (!entry) return;
    for (const [key, contribution] of Object.entries(entry.contributions)) {
      const bucket = this.buckets[key];
      if (!bucket) continue;
      const frozen = (bucket.frozen ??= zeroContribution());
      addInto(frozen, contribution);
      frozen.requests += contribution.requests;
    }
    this.removeEntry(fileId, entry);
  }

  /** Drops clean buckets that no live file contributes to: they can't change, and the server has them. */
  prune(): number {
    const live = new Set<string>();
    for (const entry of Object.values(this.files)) for (const key in entry.contributions) live.add(key);
    let dropped = 0;
    for (const [key, bucket] of Object.entries(this.buckets)) {
      if (bucket.dirty || live.has(key)) continue;
      delete this.buckets[key];
      dropped++;
    }
    return dropped;
  }

  /**
   * Claude records sharing a dedupe key within this read are merged by the maximum of each
   * channel (streamed blocks of one message). A key that an earlier read already owns is skipped
   * entirely: the first file wins.
   */
  addRecords(fileId: string, filePath: string, records: UsageRecord[], redact: boolean): void {
    const merged = new Map<string, UsageRecord>();
    const toCredit: UsageRecord[] = [];
    for (const record of records) {
      if (record.source !== 'claude' || record.dedupeKey === null) {
        toCredit.push(record);
        continue;
      }
      const hash = hashKey(record.dedupeKey);
      if (this.owners.has(hash)) continue;
      const first = merged.get(hash);
      if (first) {
        for (const c of CHANNELS) first.tokens[c] = Math.max(first.tokens[c], record.tokens[c]);
        continue;
      }
      const copy = { ...record, tokens: { ...record.tokens } };
      merged.set(hash, copy);
      toCredit.push(copy);
    }
    for (const record of toCredit) this.credit(fileId, filePath, record, redact);
    if (merged.size === 0) return;
    const entry = this.entry(fileId, filePath);
    for (const hash of merged.keys()) this.owners.set(hash, fileId);
    entry.ownedKeys = Buffer.concat([
      Buffer.from(entry.ownedKeys, 'base64'),
      Buffer.from([...merged.keys()].join(''), 'hex'),
    ]).toString('base64');
  }

  setCursor(fileId: string, path: string, cursor: FileCursor, codexState?: CodexState): void {
    const entry = this.entry(fileId, path);
    entry.path = path;
    entry.cursor = cursor;
    if (codexState) entry.codexState = codexState;
    else delete entry.codexState;
  }

  dirtyBuckets(): UsageBucket[] {
    return Object.values(this.buckets)
      .filter((b) => b.dirty)
      .map(({ dirty: _dirty, frozen: _frozen, ...b }) => ({
        ...b,
        tokens: { ...b.tokens },
        legacyIds: [...b.legacyIds],
      }));
  }

  markClean(keys: string[]): void {
    for (const key of keys) {
      const bucket = this.buckets[key];
      if (bucket) bucket.dirty = false;
    }
  }

  stats(): { files: number; buckets: number; dirty: number } {
    const buckets = Object.values(this.buckets);
    return {
      files: Object.keys(this.files).length,
      buckets: buckets.length,
      dirty: buckets.filter((b) => b.dirty).length,
    };
  }

  private entry(fileId: string, path: string): FileEntry {
    return (this.files[fileId] ??= {
      path,
      cursor: { size: 0, mtimeMs: 0, offset: 0, head: '' },
      ownedKeys: '',
      contributions: {},
    });
  }

  private removeEntry(fileId: string, entry: FileEntry): void {
    for (const hash of hashesOf(entry.ownedKeys)) {
      if (this.owners.get(hash) === fileId) this.owners.delete(hash);
    }
    delete this.files[fileId];
  }

  private credit(fileId: string, filePath: string, record: UsageRecord, redact: boolean): void {
    const encoded = encodeProjectPath(record.cwd);
    const fields: BucketFields = {
      source: record.source,
      hour: hourOf(record.timestampMs),
      sessionId: record.sessionId,
      model: record.model,
      speed: record.speed,
      // An unknown project stays '' rather than becoming the hash of ''.
      projectPath: redact && encoded ? redactPath(encoded) : encoded,
    };
    const key = bucketKey(fields);
    const bucket = (this.buckets[key] ??= {
      ...fields,
      tokens: { ...ZERO_TOTALS },
      requests: 0,
      legacyIds: [],
      dirty: true,
    });
    addInto(bucket.tokens, record.tokens);
    bucket.requests += record.requests;
    bucket.dirty = true;
    for (const id of legacyIdsFor(record.source, record.sessionId, filePath)) {
      if (!bucket.legacyIds.includes(id)) bucket.legacyIds.push(id);
    }
    const contributions = this.entry(fileId, filePath).contributions;
    const contribution = (contributions[key] ??= zeroContribution());
    addInto(contribution, record.tokens);
    contribution.requests += record.requests;
  }
}
