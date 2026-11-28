import { statSync, type Stats } from 'node:fs';
import { parseClaudeLine } from './claude.js';
import { initialCodexState, isCodexState, parseCodexLine, type CodexState } from './codex.js';
import {
  claudeRoots,
  codexRolloutId,
  codexRoots,
  defaultZstd,
  listLogFiles,
  opencodeDbPath,
  piRoots,
  readLines,
  type BeginRead,
  type FileCursor,
  type ReadResult,
  type ZstdFn,
} from './files.js';
import type { Ledger } from './ledger.js';
import {
  loadSqlite,
  openOpenCodeDb,
  type OpenCodeDb,
  type OpenCodeFork,
  type OpenCodeSession,
  type SqliteModule,
} from './opencode.js';
import { createPiParser, piSessionId } from './pi.js';
import { ALL_SOURCES, DEDUPED_SOURCES, type Source, type UsageRecord } from './types.js';

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  redact: boolean;
  /** The sources to read (`--source`, R44); the other sources' logs are not even listed. Default: all. */
  sources?: readonly Source[];
  /** Omitted: use `zlib.zstdDecompressSync` when this Node has it. null: treat zstd as unsupported. */
  zstd?: ZstdFn | null;
  /** Omitted: `loadSqlite()`. null: treat node:sqlite as unavailable, so OpenCode is skipped. */
  sqlite?: SqliteModule | null;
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
  /** An OpenCode fork's cutoff, kept for when its boundary stops resolving. */
  opencodeFork?: OpenCodeFork;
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
  // A Pi file is always read whole, so its parser sees the header that sets the cwd.
  const appendable =
    entry?.buckets != null && source !== 'pi' && (source !== 'codex' || resumable !== null);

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
    if (source === 'pi') {
      const parse = createPiParser(piSessionId(path));
      return (line) => {
        for (const r of parse(line)) out.push(r);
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
    records.some((r) => r.dedupeKey !== null && ledger.ownsKey(fileId, r.dedupeKey, r.source))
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

/** Applies a prepared read. Returns whether deduped ownership must now be re-derived (R47). */
function apply(ledger: Ledger, p: Prepared, result: ScanResult): boolean {
  const { source, fileId, path } = p.target;
  const deduped = DEDUPED_SOURCES.has(source);
  // A file seen earlier than a key's current owner should own it.
  let rederive = deduped && ledger.laterOwners(fileId, p.records).length > 0;
  if (p.kind === 'append') {
    result.malformedRecords += ledger.appendFile(fileId, p).malformed;
    return rederive;
  }
  // Another copy of a rollout that bills less is an older prefix: keep what we have.
  const applied = ledger.replaceFile(fileId, { source, path, ...p }, p.switching);
  result.malformedRecords += applied.malformed;
  if (applied.released && deduped) rederive = true;
  return rederive;
}

/**
 * Re-derives the ownership of every file of one deduped source when it is pending (R47): a key of
 * that source was released or claimed out of order, or a tombstone of it expired, in this scan or
 * an earlier one. Sources hash their keys in disjoint domains, so each is re-derived alone. Every
 * file of the source is read whole: each listed one, and each other live entry at its last path
 * (one under a root this scan leaves out). The readable ones let go of their keys and are applied
 * in seq order, so first-wins holds.
 * - A file that can't be read keeps its flag, buckets and keys, and the pass is incomplete; so is
 *   one where a directory of the source couldn't be listed (`listFailed`). An incomplete pass
 *   repeats on the next scan that reads the source.
 * - An entry whose file is gone is not read: the server keeps its rows, so it keeps its keys.
 * - A complete pass also drops the source's retired keys no live file holds (R46).
 */
function rederive(ledger: Ledger, source: Source, targets: Target[], listFailed: string[], pass: Pass): void {
  if (!ledger.rederivePending(source)) return;
  const { opts, result } = pass;
  const all = targets.filter((t) => t.source === source);
  const listed = new Set(all.map((t) => t.fileId));
  for (const id of ledger.fileIds()) {
    const entry = ledger.file(id)!;
    if (entry.source === source && !listed.has(id) && !isGone(entry.path)) {
      all.push({ source, fileId: id, path: entry.path });
    }
  }
  for (const t of all) ledger.markNeedsFullRead(t.fileId);
  let complete = listFailed.length === 0;
  const prepared: Prepared[] = [];
  for (const target of bySeq(ledger, all)) {
    let p: Prepared | undefined;
    try {
      p = prepare(ledger, target, pass, true);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (p) prepared.push(p);
    else complete = false;
  }
  ledger.beginRederive();
  for (const p of prepared) ledger.releaseOwnership(p.target.fileId);
  for (const p of prepared) {
    const { source, fileId, path } = p.target;
    result.malformedRecords += ledger.replaceFile(fileId, { source, path, ...p }).malformed;
  }
  ledger.settleRederive(complete, source);
}

/** This scan's read of OpenCode's database. */
interface OpenCodePass {
  path: string;
  db: OpenCodeDb;
  sessions: OpenCodeSession[];
  /** Every changed session was read, so a session missing from `sessions` is gone. */
  ok: boolean;
}

/** Each OpenCode session is one ledger entry; its path is the database's. */
const OPENCODE_PREFIX = 'opencode:';
const openCodeFileId = (sessionId: string) => `${OPENCODE_PREFIX}${sessionId}`;

/** The fork cutoffs the ledger keeps for this database's sessions, by session id. */
function knownForks(ledger: Ledger, path: string): Map<string, OpenCodeFork> {
  const known = new Map<string, OpenCodeFork>();
  for (const id of ledger.fileIds()) {
    const entry = ledger.file(id)!;
    if (entry.source !== 'opencode' || entry.path !== path || !entry.opencodeFork) continue;
    if (id.startsWith(OPENCODE_PREFIX)) known.set(id.slice(OPENCODE_PREFIX.length), entry.opencodeFork);
  }
  return known;
}

function skipOpenCode(err: unknown, pass: Pass): void {
  pass.result.filesSkipped++;
  pass.opts.log?.(`Skipped OpenCode usage: ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * Opens OpenCode's database and lists its sessions; the caller closes it. null when there is no
 * database, or when it can't be found, opened or listed (logged once).
 */
function openOpenCode(ledger: Ledger, pass: Pass): OpenCodePass | null {
  const { opts } = pass;
  let db: OpenCodeDb | undefined;
  try {
    const path = opencodeDbPath(opts.env, opts.home);
    if (path === null) return null;
    const sqlite = opts.sqlite === undefined ? loadSqlite() : opts.sqlite;
    if (sqlite === null) throw new Error(`Node ${process.version} has no node:sqlite; use Node 22.15 or newer`);
    db = openOpenCodeDb(path, sqlite);
    return { path, db, sessions: db.sessions(knownForks(ledger, path)), ok: true };
  } catch (err) {
    db?.close();
    skipOpenCode(err, pass);
    return null;
  }
}

const sameSignature = (a: FileCursor, b: FileCursor) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.head === b.head;

/**
 * Reads every session that is new, tombstoned, needs a full read or changed its signature,
 * without touching the ledger. A failed read is logged once, clears `oc.ok` and stages nothing,
 * so the scan neither discovers, reads nor drops any OpenCode session.
 */
function stageOpenCode(ledger: Ledger, oc: OpenCodePass, pass: Pass): Prepared[] {
  const staged: Prepared[] = [];
  for (const session of oc.sessions) {
    const fileId = openCodeFileId(session.id);
    const entry = ledger.file(fileId);
    if (entry && !entry.needsFullRead && sameSignature(entry.cursor, session.signature)) continue;
    try {
      const records = oc.db.records(session.id, session.cutoff);
      const target: Target = { source: 'opencode', fileId, path: oc.path };
      const p: Prepared = { target, kind: 'full', records, cursor: session.signature, switching: false };
      if (session.fork) p.opencodeFork = session.fork;
      staged.push(p);
    } catch (err) {
      oc.ok = false;
      skipOpenCode(err, pass);
      return [];
    }
  }
  return staged;
}

/** Pi's `subagent-artifacts/` directories are never entered (a non-goal of the spec). */
const PI_SKIP_DIRS = ['subagent-artifacts'];

/**
 * A Pi file's ledger id. It is source-qualified because Codex keys a rollout without a uuid by its
 * bare path, and CODEX_HOME and PI_CODING_AGENT_DIR may name the same directory.
 */
export const piFileId = (path: string) => `pi:${path}`;

/**
 * Reads new lines from every Claude and Codex log into the ledger, in first-sight order, each
 * changed Pi file whole, and each changed OpenCode session from OpenCode's database (one entry per
 * session, read whole).
 * - Every listed file gets its seq at discovery, in sorted order, whether or not it can be read.
 *   OpenCode sessions get theirs only after every changed session was read successfully.
 * - A database that can't be found, opened or read is logged once; no OpenCode entry changes.
 * - When a deduped source's ownership changed (a key released or claimed out of order, or a
 *   tombstone expiring), every file of that source is re-derived in one pass after the main pass;
 *   a pass that couldn't read them all repeats on the next scan that reads the source. Each source
 *   (Claude, Pi) has its own pending state, so `sources` settles only the ones it reads.
 * - A file that is gone and acknowledged is dropped and tombstoned for 45 days; so is an OpenCode
 *   session missing from the database at its entry's path, when this scan read that database.
 * - Acknowledged files unchanged for 7 days are compacted.
 * - `dropGone: false` and `compact: false` turn those two off.
 * - `sources` limits all of it, except compaction, to the given sources' files.
 */
export function scanAll(ledger: Ledger, opts: ScanOptions): ScanResult {
  const result: ScanResult = { filesRead: 0, filesSkipped: 0, zstdSkipped: 0, malformedRecords: 0 };
  const now = opts.now ?? Date.now();
  const zstd = opts.zstd === undefined ? defaultZstd() : opts.zstd;
  const pass: Pass = { zstd, opts, result, progress: new Progress(opts.progressBytes ?? PROGRESS_BYTES, opts.log) };
  if (ledger.useRedactMode(opts.redact)) opts.log?.('Redaction setting changed; re-uploading usage.');
  // First, so the keys it retires are settled by this scan's re-derive.
  ledger.expireTombstones(now);
  const sources = new Set<Source>(opts.sources ?? ALL_SOURCES);
  // Directories that couldn't be listed, by source: each keeps only its own re-derive incomplete.
  const listFailed: Partial<Record<Source, string[]>> = {};
  const failed = (source: Source) => (listFailed[source] ??= []);
  const targets: Target[] = [
    ...(sources.has('claude')
      ? listLogFiles(claudeRoots(opts.env, opts.home), ['.jsonl'], failed('claude')).map(
          (path): Target => ({ source: 'claude', fileId: path, path }),
        )
      : []),
    ...(sources.has('codex')
      ? codexTargets(ledger, listLogFiles(codexRoots(opts.env, opts.home), ['.jsonl', '.jsonl.zst']), zstd !== null)
      : []),
    ...(sources.has('pi')
      ? listLogFiles(piRoots(opts.env, opts.home), ['.jsonl'], failed('pi'), PI_SKIP_DIRS).map(
          (path): Target => ({ source: 'pi', fileId: piFileId(path), path }),
        )
      : []),
  ];
  // OpenCode never goes through readLines: its changed sessions are read from the database first,
  // all from one snapshot (C1), and its sessions are discovered only if every read succeeded.
  const oc = sources.has('opencode') ? openOpenCode(ledger, pass) : null;
  let staged: Prepared[] = [];
  try {
    if (oc) staged = stageOpenCode(ledger, oc, pass);
  } finally {
    oc?.db.close();
  }
  const openCodeTargets: Target[] = oc?.ok
    ? oc.sessions.map((s) => ({ source: 'opencode', fileId: openCodeFileId(s.id), path: oc.path }))
    : [];
  const all = [...targets, ...openCodeTargets];
  for (const t of all.sort((a, b) => (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0))) {
    ledger.discover(t.fileId, t.source, t.path);
  }
  for (const p of staged) {
    result.filesRead++;
    // OpenCode records aren't deduped, so applying one never calls for a re-derive.
    apply(ledger, p, result);
  }

  for (const target of bySeq(ledger, targets)) {
    try {
      const p = prepare(ledger, target, pass, false);
      if (p && apply(ledger, p, result)) ledger.markRederive(target.source);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Each deduped source this scan reads settles its own pending re-derive; the others wait.
  for (const source of DEDUPED_SOURCES) {
    if (sources.has(source)) rederive(ledger, source, targets, listFailed[source] ?? [], pass);
  }

  // Only a file whose last path is really gone is dropped: one outside today's roots (another
  // CLAUDE_CONFIG_DIR, say) keeps its entry. One the server hasn't acknowledged waits for that,
  // unless it is compacted: a pending compacted file (--rescan) has no buckets left to send.
  // An OpenCode session is gone only when this scan read the database at its entry's path and it
  // isn't there; one recorded from another database (another OPENCODE_DATA_DIR) keeps its entry.
  if (opts.dropGone !== false) {
    const present = new Set([...targets, ...openCodeTargets].map((t) => t.fileId));
    for (const fileId of ledger.fileIds()) {
      const entry = ledger.file(fileId)!;
      if (!sources.has(entry.source)) continue;
      if (present.has(fileId) || (ledger.isDirty(fileId) && entry.buckets !== null)) continue;
      const gone = entry.source === 'opencode' ? oc?.ok === true && entry.path === oc.path : isGone(entry.path);
      if (gone) ledger.dropFile(fileId, now);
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
