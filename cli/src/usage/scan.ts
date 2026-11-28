import { statSync, type Stats } from 'node:fs';
import { dirname } from 'node:path';
import { parseClaudeLine } from './claude.js';
import { initialCodexState, isCodexState, parseCodexLine, type CodexState } from './codex.js';
import {
  claudeRoots,
  codexRolloutId,
  codexRoots,
  defaultZstd,
  listLogFiles,
  readNewLines,
  type ReadResult,
  type ZstdFn,
} from './files.js';
import type { Ledger } from './ledger.js';
import type { Source, UsageRecord } from './types.js';

/** Follow-up passes for siblings flagged during a scan; anything still flagged waits for the next scan. */
const MAX_FOLLOW_UP_PASSES = 3;

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  redact: boolean;
  /** Omitted: use `zlib.zstdDecompressSync` when this Node has it. null: treat zstd as unsupported. */
  zstd?: ZstdFn | null;
  log?: (msg: string) => void;
  /** Clock for tombstone expiry and compaction, in ms. Defaults to Date.now(). */
  now?: number;
}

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
 * `archived_sessions/`, so the same rollout can show up at several paths. The newest mtime wins,
 * then the larger size. Without zstd support, a plain copy wins over any `.zst`.
 */
function codexTargets(paths: string[], zstdReadable: boolean): Target[] {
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
  return targets
    .map((target, index) => ({ target, index, seq: ledger.seqOf(target.fileId) }))
    .sort((a, b) => a.seq - b.seq || a.index - b.index)
    .map((x) => x.target);
}

/** When a Claude file gives up keys, copies in its siblings may now count: re-read them whole. */
function flagSiblings(ledger: Ledger, fileId: string, path: string): void {
  const dir = dirname(path);
  for (const id of ledger.fileIds()) {
    const entry = ledger.file(id)!;
    if (id !== fileId && entry.source === 'claude' && dirname(entry.path) === dir) ledger.markNeedsFullRead(id);
  }
}

function scanFile(ledger: Ledger, target: Target, zstd: ZstdFn | null, opts: ScanOptions, result: ScanResult): void {
  const { source, fileId, path } = target;
  const entry = ledger.file(fileId);
  // A rollout at a new path (moved, compressed or decompressed) is read whole.
  const switching = entry !== undefined && entry.path !== path;
  const prev = entry && !switching && !entry.needsFullRead ? entry.cursor : null;
  const stored = entry?.codexState;
  const resumable = isCodexState(stored) ? stored : null;
  let read: ReadResult = readNewLines(path, prev, zstd);
  // A compacted entry has no buckets to append to, and a Codex append needs usable parser state.
  if (read.kind === 'append' && (entry?.buckets === null || (source === 'codex' && resumable === null))) {
    read = readNewLines(path, null, zstd);
  }
  if (read.kind === 'unchanged') return;
  if (read.kind === 'skipped') {
    result.filesSkipped++;
    if (read.reason === 'zstd-unsupported') result.zstdSkipped++;
    else opts.log?.(`Skipped ${path}: ${read.message ?? 'read failed'}`);
    return;
  }

  let codexState: CodexState | undefined;
  let records: UsageRecord[];
  if (source === 'codex') {
    const state = read.kind === 'append' && resumable ? structuredClone(resumable) : initialCodexState();
    records = read.lines.flatMap((line) => parseCodexLine(line, state));
    // A `.zst` is only ever read whole, so its state would never be used again.
    if (!path.endsWith('.zst')) codexState = state;
  } else {
    records = read.lines.flatMap((line) => parseClaudeLine(line));
    // A message streamed across two reads repeats its key; re-read the file so it merges in one read.
    if (read.kind === 'append' && records.some((r) => r.dedupeKey !== null && ledger.ownsKey(fileId, r.dedupeKey))) {
      read = readNewLines(path, null, zstd);
      // The caller logs and counts the skip.
      if (read.kind !== 'full') throw new Error(read.kind === 'skipped' ? (read.message ?? read.reason) : read.kind);
      records = read.lines.flatMap((line) => parseClaudeLine(line));
    }
  }

  // A `.zst` cursor is compared by size and mtime only; its head is never read.
  const cursor = path.endsWith('.zst') ? { ...read.cursor, head: '' } : read.cursor;
  result.filesRead++;
  if (read.kind === 'append') {
    result.malformedRecords += ledger.appendFile(fileId, { records, cursor, codexState }).malformed;
    return;
  }
  // Another copy of a rollout that bills less is an older prefix: keep what we have.
  const applied = ledger.replaceFile(fileId, { source, path, records, cursor, codexState }, switching);
  result.malformedRecords += applied.malformed;
  if (applied.released && source === 'claude') flagSiblings(ledger, fileId, path);
}

/**
 * Reads new lines from every Claude and Codex log into the ledger, in first-sight order.
 * - Siblings flagged for a whole-file read during the scan are read in follow-up passes.
 * - A file that is gone and acknowledged is dropped; its owned keys are tombstoned for 45 days.
 * - Acknowledged files unchanged for 7 days are compacted.
 */
export function scanAll(ledger: Ledger, opts: ScanOptions): ScanResult {
  const result: ScanResult = { filesRead: 0, filesSkipped: 0, zstdSkipped: 0, malformedRecords: 0 };
  const now = opts.now ?? Date.now();
  const zstd = opts.zstd === undefined ? defaultZstd() : opts.zstd;
  if (ledger.useRedactMode(opts.redact)) opts.log?.('Redaction setting changed; re-reading all logs.');
  const targets: Target[] = [
    ...listLogFiles(claudeRoots(opts.env, opts.home), ['.jsonl']).map(
      (path): Target => ({ source: 'claude', fileId: path, path }),
    ),
    ...codexTargets(listLogFiles(codexRoots(opts.env, opts.home), ['.jsonl', '.jsonl.zst']), zstd !== null),
  ];
  const run = (target: Target): void => {
    try {
      scanFile(ledger, target, zstd, opts, result);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // A flagged file that can't be read whole stays flagged (persisted) and is retried next scan.
  const failed = new Set<string>();
  const runTracked = (target: Target): void => {
    run(target);
    if (ledger.file(target.fileId)?.needsFullRead) failed.add(target.fileId);
  };
  for (const target of bySeq(ledger, targets)) runTracked(target);
  for (let pass = 0; pass < MAX_FOLLOW_UP_PASSES; pass++) {
    const pending = targets.filter((t) => ledger.file(t.fileId)?.needsFullRead && !failed.has(t.fileId));
    if (pending.length === 0) break;
    for (const target of bySeq(ledger, pending)) runTracked(target);
  }

  // Only a file whose last path is really gone is dropped: one outside today's roots (another
  // CLAUDE_CONFIG_DIR, say) keeps its entry. One the server hasn't acknowledged waits for that.
  const present = new Set(targets.map((t) => t.fileId));
  for (const fileId of ledger.fileIds()) {
    if (present.has(fileId) || ledger.isDirty(fileId)) continue;
    if (isGone(ledger.file(fileId)!.path)) ledger.dropFile(fileId, now);
  }
  ledger.expireTombstones(now);
  ledger.compactCold(now);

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
