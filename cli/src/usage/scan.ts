import { statSync, type Stats } from 'node:fs';
import { dirname, sep } from 'node:path';
import { parseClaudeLine } from './claude.js';
import { initialCodexState, isCodexState, parseCodexLine, type CodexState } from './codex.js';
import {
  claudeRoots,
  codexRolloutId,
  codexRoots,
  defaultZstd,
  listLogFiles,
  readLines,
  type BeginRead,
  type FileCursor,
  type ReadResult,
  type ZstdFn,
} from './files.js';
import type { Ledger } from './ledger.js';
import type { Source, UsageRecord } from './types.js';

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  redact: boolean;
  /** Omitted: use `zlib.zstdDecompressSync` when this Node has it. null: treat zstd as unsupported. */
  zstd?: ZstdFn | null;
  log?: (msg: string) => void;
  /** Clock for tombstone expiry and compaction, in ms. Defaults to Date.now(). */
  now?: number;
  /**
   * Drop gone, acknowledged files (default true). `status` passes false: its acknowledgement
   * cache isn't checked against the server, so drops wait for a sync (R31).
   */
  dropGone?: boolean;
  /**
   * Compact cold, acknowledged files at the end (default true). Sync passes false and compacts
   * after reconciling with the server, so only server-confirmed files are compacted (R32).
   */
  compact?: boolean;
  /** Log a progress line each time this many more bytes have been read (default PROGRESS_BYTES). */
  progressBytes?: number;
}

/** A large first scan logs its progress every 256 MiB read. */
export const PROGRESS_BYTES = 256 * 1024 * 1024;

export interface ScanResult {
  filesRead: number;
  filesSkipped: number;
  zstdSkipped: number;
  /** Records skipped because their timestamp can't be bucketed. */
  malformedRecords: number;
}

interface Target {
  source: Source;
  fileId: string;
  path: string;
}

/** Logs how far a long scan has got. */
class Progress {
  private files = 0;
  private bytes = 0;
  private next: number;

  constructor(
    private readonly every: number,
    private readonly log: ((msg: string) => void) | undefined,
  ) {
    this.next = every;
  }

  add(bytes: number): void {
    this.files++;
    this.bytes += bytes;
    if (this.bytes < this.next) return;
    this.log?.(`Scanning usage logs: ${this.files} file(s), ${(this.bytes / 2 ** 20).toFixed(1)} MiB read so far.`);
    this.next = (Math.floor(this.bytes / this.every) + 1) * this.every;
  }
}

/** What every read in one scan shares. */
interface Pass {
  zstd: ZstdFn | null;
  opts: ScanOptions;
  result: ScanResult;
  progress: Progress;
}

/** A successful read, parsed but not yet applied to the ledger. */
interface Prepared {
  target: Target;
  kind: 'append' | 'full';
  records: UsageRecord[];
  cursor: FileCursor;
  codexState?: CodexState;
  /** The rollout was last read from another path. */
  switching: boolean;
}

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function isGone(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * One target per rollout id: Codex compresses rollouts in place and moves them to
 * `archived_sessions/`, so the same rollout can show up at several paths.
 * - The copy kept after a rejected switch (`preferPath`) wins while it exists and is readable.
 * - Otherwise the newest mtime wins, then the larger size. Without zstd, a plain copy beats any `.zst`.
 */
function codexTargets(ledger: Ledger, paths: string[], zstdReadable: boolean): Target[] {
  const candidates = new Map<string, string[]>();
  const out: Target[] = [];
  for (const path of paths) {
    const id = codexRolloutId(path);
    if (id === null) {
      out.push({ source: 'codex', fileId: path, path });
      continue;
    }
    const fileId = `codex:${id}`;
    const list = candidates.get(fileId);
    if (list) list.push(path);
    else candidates.set(fileId, [path]);
  }
  for (const [fileId, list] of candidates) {
    const prefer = ledger.file(fileId)?.preferPath;
    if (prefer !== undefined && list.includes(prefer) && (zstdReadable || !prefer.endsWith('.zst'))) {
      out.push({ source: 'codex', fileId, path: prefer });
      continue;
    }
    const plain = list.filter((p) => !p.endsWith('.zst'));
    const pool = zstdReadable || plain.length === 0 ? list : plain;
    const ranked = pool
      .map((path) => ({ path, st: statOrNull(path) }))
      .sort((a, b) => (b.st?.mtimeMs ?? 0) - (a.st?.mtimeMs ?? 0) || (b.st?.size ?? 0) - (a.st?.size ?? 0));
    out.push({ source: 'codex', fileId, path: ranked[0]!.path });
  }
  return out;
}

/** Earliest-seen first, so first-wins ownership is the same on every pass and every rebuild. */
function bySeq(ledger: Ledger, targets: Target[]): Target[] {
  return [...targets].sort((a, b) => ledger.seqOf(a.fileId) - ledger.seqOf(b.fileId));
}

function skip(read: ReadResult & { kind: 'skipped' }, path: string, opts: ScanOptions, result: ScanResult): void {
  result.filesSkipped++;
  if (read.reason === 'zstd-unsupported') result.zstdSkipped++;
  else opts.log?.(`Skipped ${path}: ${read.message ?? 'read failed'}`);
}

/** Reads and parses one file without touching the ledger. undefined: unchanged or skipped. */
function prepare(ledger: Ledger, target: Target, pass: Pass, forceFull: boolean): Prepared | undefined {
  const { source, fileId, path } = target;
  const { zstd, opts, result } = pass;
  const entry = ledger.file(fileId);
  // Another copy of a rollout (moved, compressed or decompressed) is read whole and compared.
  const switching = entry !== undefined && entry.path !== path;
  const prev = forceFull || switching || !entry || entry.needsFullRead ? null : entry.cursor;
  const stored = entry?.codexState;
  const resumable = isCodexState(stored) ? stored : null;
  // A compacted entry has no buckets to append to, and a Codex append needs usable parser state.
  const appendable = entry?.buckets != null && (source !== 'codex' || resumable !== null);

  // Lines are parsed as they are read, so only the records are held (I7).
  let records: UsageRecord[] = [];
  let codexState: CodexState | undefined;
  const begin: BeginRead = (kind) => {
    const out: UsageRecord[] = (records = []);
    if (source === 'codex') {
      const state = kind === 'append' ? structuredClone(resumable!) : initialCodexState();
      codexState = state;
      return (line) => {
        for (const r of parseCodexLine(line, state)) out.push(r);
      };
    }
    return (line) => {
      for (const r of parseClaudeLine(line)) out.push(r);
    };
  };
  let read: ReadResult = readLines(path, prev, begin, { zstd, appendable });
  if (read.kind === 'unchanged') return undefined;
  if (read.kind === 'skipped') {
    skip(read, path, opts, result);
    return undefined;
  }
  pass.progress.add(read.bytes);
  // A message streamed across two reads repeats its key; re-read the file so it merges in one read.
  if (
    source === 'claude' &&
    read.kind === 'append' &&
    records.some((r) => r.dedupeKey !== null && ledger.ownsKey(fileId, r.dedupeKey))
  ) {
    read = readLines(path, null, begin, { zstd });
    if (read.kind === 'skipped') {
      skip(read, path, opts, result);
      return undefined;
    }
    if (read.kind !== 'full') return undefined;
    pass.progress.add(read.bytes);
  }
  // A `.zst` is only ever read whole, so its state would never be used again.
  if (path.endsWith('.zst')) codexState = undefined;
  result.filesRead++;
  // A `.zst` cursor is compared by size and mtime only; its head is never read.
  const cursor = path.endsWith('.zst') ? { ...read.cursor, head: '' } : read.cursor;
  return { target, kind: read.kind, records, cursor, codexState, switching };
}

/**
 * Applies a prepared read. Returns the groups of Claude directories whose ownership must be
 * re-derived; directories in one group retry together until all of them are read in one pass.
 */
function apply(ledger: Ledger, p: Prepared, result: ScanResult): string[][] {
  const { source, fileId, path } = p.target;
  const groups: string[][] = [];
  if (source === 'claude') {
    // A file seen earlier than a key's current owner should own it: re-derive both directories.
    const later = ledger.laterOwners(fileId, p.records);
    if (later.length > 0) groups.push([dirname(path), ...later.map((id) => dirname(ledger.file(id)!.path))]);
  }
  if (p.kind === 'append') {
    result.malformedRecords += ledger.appendFile(fileId, p).malformed;
    return groups;
  }
  // Another copy of a rollout that bills less is an older prefix: keep what we have.
  const applied = ledger.replaceFile(fileId, { source, path, ...p }, p.switching);
  result.malformedRecords += applied.malformed;
  if (applied.released && source === 'claude') groups.push([dirname(path)]);
  return groups;
}

/**
 * Re-derives ownership in the Claude directories marked `needsRederive` (a key was released or
 * claimed out of order, now or in an earlier scan): every live (listed) file there is read whole,
 * then the readable ones let go of their keys and are applied in seq order.
 * - A file that can't be read keeps its flag, buckets and keys.
 * - A directory is incomplete if one of its files can't be read or its listing failed (it, or a
 *   directory above it, couldn't be read). An incomplete directory keeps its whole group marked,
 *   so every directory linked by the claim is re-derived again on the next scan.
 */
function rederive(ledger: Ledger, targets: Target[], listFailed: string[], pass: Pass): void {
  const { opts, result } = pass;
  const dirs = new Set(ledger.rederiveGroups().flat());
  if (dirs.size === 0) return;
  for (const id of ledger.fileIds()) {
    const entry = ledger.file(id)!;
    if (entry.source === 'claude' && dirs.has(dirname(entry.path))) ledger.markNeedsFullRead(id);
  }
  const inDirs = targets.filter((t) => t.source === 'claude' && dirs.has(dirname(t.path)));
  const prepared: Prepared[] = [];
  const incomplete = new Set(
    [...dirs].filter((dir) => listFailed.some((f) => dir === f || dir.startsWith(f.endsWith(sep) ? f : f + sep))),
  );
  for (const target of bySeq(ledger, inDirs)) {
    let p: Prepared | undefined;
    try {
      p = prepare(ledger, target, pass, true);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (p) prepared.push(p);
    else incomplete.add(dirname(target.path));
  }
  for (const p of prepared) ledger.releaseOwnership(p.target.fileId);
  for (const p of prepared) {
    const { source, fileId, path } = p.target;
    result.malformedRecords += ledger.replaceFile(fileId, { source, path, ...p }).malformed;
  }
  ledger.settleRederive(incomplete);
}

/**
 * Reads new lines from every Claude and Codex log into the ledger, in first-sight order.
 * - Every listed file gets its seq at discovery, in sorted order, whether or not it can be read.
 * - Claude directories where ownership changed (including by a tombstone expiring) are re-derived
 *   in one pass after the main pass; one that couldn't be read completely is re-derived next scan.
 * - A file that is gone and acknowledged is dropped and tombstoned for 45 days.
 * - Acknowledged files unchanged for 7 days are compacted.
 * - `dropGone: false` and `compact: false` turn those two off.
 */
export function scanAll(ledger: Ledger, opts: ScanOptions): ScanResult {
  const result: ScanResult = { filesRead: 0, filesSkipped: 0, zstdSkipped: 0, malformedRecords: 0 };
  const now = opts.now ?? Date.now();
  const zstd = opts.zstd === undefined ? defaultZstd() : opts.zstd;
  const pass: Pass = { zstd, opts, result, progress: new Progress(opts.progressBytes ?? PROGRESS_BYTES, opts.log) };
  if (ledger.useRedactMode(opts.redact)) opts.log?.('Redaction setting changed; re-uploading usage.');
  // First, so a directory whose keys it releases is re-derived in this scan.
  ledger.expireTombstones(now);
  const listFailed: string[] = [];
  const targets: Target[] = [
    ...listLogFiles(claudeRoots(opts.env, opts.home), ['.jsonl'], listFailed).map(
      (path): Target => ({ source: 'claude', fileId: path, path }),
    ),
    ...codexTargets(ledger, listLogFiles(codexRoots(opts.env, opts.home), ['.jsonl', '.jsonl.zst']), zstd !== null),
  ];
  for (const t of [...targets].sort((a, b) => (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0))) {
    ledger.discover(t.fileId, t.source, t.path);
  }

  for (const target of bySeq(ledger, targets)) {
    try {
      const p = prepare(ledger, target, pass, false);
      if (p) for (const group of apply(ledger, p, result)) ledger.markRederive(group);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  rederive(ledger, targets, listFailed, pass);

  // Only a file whose last path is really gone is dropped: one outside today's roots (another
  // CLAUDE_CONFIG_DIR, say) keeps its entry. One the server hasn't acknowledged waits for that,
  // unless it is compacted: a pending compacted file (--rescan) has no buckets left to send.
  if (opts.dropGone !== false) {
    const present = new Set(targets.map((t) => t.fileId));
    for (const fileId of ledger.fileIds()) {
      if (present.has(fileId) || (ledger.isDirty(fileId) && ledger.file(fileId)!.buckets !== null)) continue;
      if (isGone(ledger.file(fileId)!.path)) ledger.dropFile(fileId, now);
    }
  }
  if (opts.compact !== false) ledger.compactCold(now);

  if (result.zstdSkipped > 0) {
    opts.log?.(
      `Skipped ${result.zstdSkipped} .zst file(s): Node ${process.version} has no zstd support; use Node 22.15 or newer.`,
    );
  }
  if (result.malformedRecords > 0) {
    opts.log?.(`Skipped ${result.malformedRecords} usage record(s) with an out-of-range timestamp.`);
  }
  return result;
}
