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

type Contribution = TokenTotals & { requests: number };
type BucketFields = Pick<UsageBucket, 'source' | 'hour' | 'sessionId' | 'model' | 'speed' | 'projectPath'>;

export interface FileEntry {
  /** The physical file last read; a Codex rollout seen elsewhere is re-read from scratch. */
  path: string;
  cursor: FileCursor;
  codexState?: CodexState;
  /** What this file added to each bucket, so a reset can subtract exactly that. */
  contributions: Record<string, Contribution>;
}

interface StoredBucket extends UsageBucket {
  dirty: boolean;
}

/** The first file to report a dedupe key owns it; later copies only top up its bucket. */
interface SeenEntry {
  fileId: string;
  bucketKey: string;
  tokens: TokenTotals;
}

interface LedgerData {
  version: typeof LEDGER_VERSION;
  files: Record<string, FileEntry>;
  buckets: Record<string, StoredBucket>;
  /** Keyed by the first 16 hex characters of sha256(dedupeKey). */
  seen: Record<string, SeenEntry>;
}

const EMPTY_CURSOR: FileCursor = { size: 0, mtimeMs: 0, offset: 0, head: '' };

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
  return createHash('sha256').update(dedupeKey).digest('hex').slice(0, 16);
}

function addInto(target: TokenTotals, delta: TokenTotals, sign: 1 | -1 = 1): void {
  for (const c of CHANNELS) target[c] += sign * delta[c];
}

function emptyData(): LedgerData {
  return { version: LEDGER_VERSION, files: {}, buckets: {}, seen: {} };
}

/**
 * On disk, `seen` is nested by owner file and bucket so that those long strings are stored once:
 * fileId → bucketKey → key hash → token counts in CHANNELS order. Flat entries would repeat them
 * for every request and make up most of the file.
 */
type StoredSeen = Record<string, Record<string, Record<string, number[]>>>;

function packSeen(seen: Record<string, SeenEntry>): StoredSeen {
  const out: StoredSeen = {};
  for (const [hash, entry] of Object.entries(seen)) {
    ((out[entry.fileId] ??= {})[entry.bucketKey] ??= {})[hash] = CHANNELS.map((c) => entry.tokens[c]);
  }
  return out;
}

function unpackSeen(stored: unknown): Record<string, SeenEntry> | null {
  if (!isObject(stored)) return null;
  const seen: Record<string, SeenEntry> = {};
  for (const [fileId, byBucket] of Object.entries(stored)) {
    if (!isObject(byBucket)) return null;
    for (const [key, byHash] of Object.entries(byBucket)) {
      if (!isObject(byHash)) return null;
      for (const [hash, counts] of Object.entries(byHash)) {
        if (!Array.isArray(counts) || counts.length !== CHANNELS.length) return null;
        if (!counts.every((n) => typeof n === 'number')) return null;
        const tokens = Object.fromEntries(CHANNELS.map((c, i) => [c, counts[i]])) as unknown as TokenTotals;
        seen[hash] = { fileId, bucketKey: key, tokens };
      }
    }
  }
  return seen;
}

function parseLedger(value: unknown): LedgerData | null {
  if (!isObject(value) || value['version'] !== LEDGER_VERSION) return null;
  const { files, buckets } = value;
  if (!isObject(files) || !isObject(buckets)) return null;
  const seen = unpackSeen(value['seen']);
  if (seen === null) return null;
  return {
    version: LEDGER_VERSION,
    files: files as Record<string, FileEntry>,
    buckets: buckets as Record<string, StoredBucket>,
    seen,
  };
}

export class Ledger {
  private data: LedgerData = emptyData();

  /** A missing file is an empty ledger; a corrupt one is moved to `.bak` and replaced by an empty one. */
  static load(path: string): Ledger {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Ledger();
      throw err;
    }
    let data: LedgerData | null;
    try {
      data = parseLedger(JSON.parse(text));
    } catch {
      data = null;
    }
    if (data) {
      const ledger = new Ledger();
      ledger.data = data;
      return ledger;
    }
    const backup = `${path}.bak`;
    renameSync(path, backup);
    console.warn(`Usage ledger ${path} is unreadable; moved it to ${backup} and starting a full rescan.`);
    return new Ledger();
  }

  /** Writes a temp file and renames it over `path`, which is atomic on every platform. */
  save(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ ...this.data, seen: packSeen(this.data.seen) }), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  file(fileId: string): FileEntry | undefined {
    return this.data.files[fileId];
  }

  /** Takes back everything the file contributed and forgets the dedupe keys it owned. */
  resetFile(fileId: string): void {
    const entry = this.data.files[fileId];
    if (!entry) return;
    for (const [key, contribution] of Object.entries(entry.contributions)) {
      const bucket = this.data.buckets[key];
      if (!bucket) continue;
      addInto(bucket.tokens, contribution, -1);
      bucket.requests -= contribution.requests;
      bucket.dirty = true;
    }
    for (const [hash, seen] of Object.entries(this.data.seen)) {
      if (seen.fileId === fileId) delete this.data.seen[hash];
    }
    delete this.data.files[fileId];
  }

  addRecords(fileId: string, filePath: string, records: UsageRecord[], redact: boolean): void {
    for (const record of records) {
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
      if (record.dedupeKey !== null) {
        const hash = hashKey(record.dedupeKey);
        const seen = this.data.seen[hash];
        if (seen) {
          this.topUp(seen, record.tokens);
          continue;
        }
        this.data.seen[hash] = { fileId, bucketKey: key, tokens: { ...record.tokens } };
      }
      this.credit(fileId, filePath, key, fields, record);
    }
  }

  setCursor(fileId: string, path: string, cursor: FileCursor, codexState?: CodexState): void {
    const entry = this.entry(fileId, path);
    entry.path = path;
    entry.cursor = cursor;
    if (codexState) entry.codexState = codexState;
    else delete entry.codexState;
  }

  dirtyBuckets(): UsageBucket[] {
    return Object.values(this.data.buckets)
      .filter((b) => b.dirty)
      .map(({ dirty: _dirty, ...b }) => ({ ...b, tokens: { ...b.tokens }, legacyIds: [...b.legacyIds] }));
  }

  markClean(keys: string[]): void {
    for (const key of keys) {
      const bucket = this.data.buckets[key];
      if (bucket) bucket.dirty = false;
    }
  }

  stats(): { files: number; buckets: number; dirty: number } {
    const buckets = Object.values(this.data.buckets);
    return {
      files: Object.keys(this.data.files).length,
      buckets: buckets.length,
      dirty: buckets.filter((b) => b.dirty).length,
    };
  }

  private entry(fileId: string, path: string): FileEntry {
    return (this.data.files[fileId] ??= { path, cursor: { ...EMPTY_CURSOR }, contributions: {} });
  }

  private credit(fileId: string, filePath: string, key: string, fields: BucketFields, record: UsageRecord): void {
    const bucket = (this.data.buckets[key] ??= {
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
    const contribution = (contributions[key] ??= { ...ZERO_TOTALS, requests: 0 });
    addInto(contribution, record.tokens);
    contribution.requests += record.requests;
  }

  /** A duplicate adds only what it has beyond the stored tokens, to the owner's bucket and contribution. */
  private topUp(seen: SeenEntry, tokens: TokenTotals): void {
    const excess = { ...ZERO_TOTALS };
    let any = false;
    for (const c of CHANNELS) {
      excess[c] = Math.max(0, tokens[c] - seen.tokens[c]);
      if (excess[c] > 0) any = true;
    }
    if (!any) return;
    addInto(seen.tokens, excess);
    const bucket = this.data.buckets[seen.bucketKey];
    if (bucket) {
      addInto(bucket.tokens, excess);
      bucket.dirty = true;
    }
    const contribution = this.data.files[seen.fileId]?.contributions[seen.bucketKey];
    if (contribution) addInto(contribution, excess);
  }
}
