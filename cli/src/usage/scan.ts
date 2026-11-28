import { statSync } from 'node:fs';
import { parseClaudeLine } from './claude.js';
import { initialCodexState, parseCodexLine, type CodexState } from './codex.js';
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

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  redact: boolean;
  /** Omitted: use `zlib.zstdDecompressSync` when this Node has it. null: treat zstd as unsupported. */
  zstd?: ZstdFn | null;
  log?: (msg: string) => void;
}

export interface ScanResult {
  filesRead: number;
  filesSkipped: number;
  zstdSkipped: number;
}

interface Target {
  source: Source;
  fileId: string;
  path: string;
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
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
 * `archived_sessions/`, so the same rollout can show up at several paths. The `.zst` wins when
 * this Node can read it, the plain `.jsonl` otherwise, then the newest mtime.
 */
function codexTargets(paths: string[], zstdReadable: boolean): Target[] {
  const best = new Map<string, string>();
  const out: Target[] = [];
  const preferred = (path: string) => path.endsWith('.zst') === zstdReadable;
  for (const path of paths) {
    const id = codexRolloutId(path);
    if (id === null) {
      out.push({ source: 'codex', fileId: path, path });
      continue;
    }
    const fileId = `codex:${id}`;
    const current = best.get(fileId);
    if (
      current === undefined ||
      (preferred(path) && !preferred(current)) ||
      (preferred(path) === preferred(current) && mtimeMs(path) > mtimeMs(current))
    ) {
      best.set(fileId, path);
    }
  }
  for (const [fileId, path] of best) out.push({ source: 'codex', fileId, path });
  return out;
}

function scanFile(ledger: Ledger, target: Target, zstd: ZstdFn | null, opts: ScanOptions, result: ScanResult): void {
  const { source, fileId, path } = target;
  const entry = ledger.file(fileId);
  // A rollout at a new path (moved or compressed) is re-read whole and replaces its old buckets.
  const prev = entry && entry.path === path ? entry.cursor : null;
  let read: ReadResult = readNewLines(path, prev, zstd);
  // Without the parser state an append can't be parsed correctly, so start over.
  if (read.kind === 'append' && source === 'codex' && !entry?.codexState) {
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
    const state =
      read.kind === 'append' && entry?.codexState ? structuredClone(entry.codexState) : initialCodexState();
    records = read.lines.flatMap((line) => parseCodexLine(line, state));
    // A `.zst` is only ever read whole, so its state would never be used again.
    if (!path.endsWith('.zst')) codexState = state;
  } else {
    records = read.lines.flatMap((line) => parseClaudeLine(line));
    // A message streamed across two reads repeats its key; re-read the file so it merges in one read.
    if (read.kind === 'append' && records.some((r) => r.dedupeKey !== null && ledger.ownsKey(fileId, r.dedupeKey))) {
      read = readNewLines(path, null, zstd);
      // The outer loop logs and counts the skip.
      if (read.kind !== 'full') throw new Error(read.kind === 'skipped' ? (read.message ?? read.reason) : read.kind);
      records = read.lines.flatMap((line) => parseClaudeLine(line));
    }
  }

  if (read.kind === 'full') ledger.resetFile(fileId);
  ledger.addRecords(fileId, path, records, opts.redact);
  ledger.setCursor(fileId, path, read.cursor, codexState);
  result.filesRead++;
}

/**
 * Reads new lines from every Claude and Codex log into the ledger. A file that was read before and
 * no longer exists is frozen into its buckets (Claude Code deletes old transcripts; the server keeps
 * that usage), and clean buckets no live file contributes to are dropped.
 */
export function scanAll(ledger: Ledger, opts: ScanOptions): ScanResult {
  const result: ScanResult = { filesRead: 0, filesSkipped: 0, zstdSkipped: 0 };
  const zstd = opts.zstd === undefined ? defaultZstd() : opts.zstd;
  const targets: Target[] = [
    ...listLogFiles(claudeRoots(opts.env, opts.home), ['.jsonl']).map(
      (path): Target => ({ source: 'claude', fileId: path, path }),
    ),
    ...codexTargets(listLogFiles(codexRoots(opts.env, opts.home), ['.jsonl', '.jsonl.zst']), zstd !== null),
  ];
  for (const target of targets) {
    try {
      scanFile(ledger, target, zstd, opts, result);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Only a file whose last path is really gone is frozen: one outside today's roots (another
  // CLAUDE_CONFIG_DIR, say) keeps its entry, so it isn't counted again if it comes back.
  const present = new Set(targets.map((t) => t.fileId));
  for (const fileId of ledger.fileIds()) {
    if (present.has(fileId)) continue;
    const entry = ledger.file(fileId);
    if (entry && isGone(entry.path)) ledger.freezeFile(fileId);
  }
  ledger.prune();

  if (result.zstdSkipped > 0) {
    opts.log?.(
      `Skipped ${result.zstdSkipped} .zst file(s): Node ${process.version} has no zstd support; use Node 22.15 or newer.`,
    );
  }
  return result;
}
