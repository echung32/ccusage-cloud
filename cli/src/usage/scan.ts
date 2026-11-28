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

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  redact: boolean;
  /** Omitted: use `zlib.zstdDecompressSync` when this Node has it. null: treat zstd as unsupported. */
  zstd?: ZstdFn | null;
  log?: (msg: string) => void;
  /** Clock for tombstone expiry, in ms. Defaults to Date.now(). */
  now?: number;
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

/** Reads one file into the ledger. Returns true when a Claude file was rewritten in place. */
function scanFile(
  ledger: Ledger,
  target: Target,
  zstd: ZstdFn | null,
  opts: ScanOptions,
  result: ScanResult,
  forceFull: boolean,
): boolean {
  const { source, fileId, path } = target;
  const entry = ledger.file(fileId);
  // A rollout at a new path (moved, compressed or decompressed) is read whole.
  const switching = entry !== undefined && entry.path !== path;
  const prev = entry && !switching && !forceFull ? entry.cursor : null;
  const stored = entry?.codexState;
  const resumable = isCodexState(stored) ? stored : null;
  let read: ReadResult = readNewLines(path, prev, zstd);
  // An append can't be parsed without usable parser state, so start over.
  if (read.kind === 'append' && source === 'codex' && resumable === null) read = readNewLines(path, null, zstd);
  if (read.kind === 'unchanged') return false;
  if (read.kind === 'skipped') {
    result.filesSkipped++;
    if (read.reason === 'zstd-unsupported') result.zstdSkipped++;
    else opts.log?.(`Skipped ${path}: ${read.message ?? 'read failed'}`);
    return false;
  }
  // A whole read despite a cursor for this path: the head changed or the file shrank.
  const rewritten = source === 'claude' && read.kind === 'full' && prev !== null;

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
      // The outer loop logs and counts the skip.
      if (read.kind !== 'full') throw new Error(read.kind === 'skipped' ? (read.message ?? read.reason) : read.kind);
      records = read.lines.flatMap((line) => parseClaudeLine(line));
    }
  }

  result.filesRead++;
  if (read.kind === 'append') {
    ledger.appendFile(fileId, { records, cursor: read.cursor, codexState });
  } else {
    // Another copy of a rollout that bills less is an older prefix: keep what we have.
    ledger.replaceFile(fileId, { source, path, records, cursor: read.cursor, codexState }, switching);
  }
  return rewritten;
}

/**
 * Reads new lines from every Claude and Codex log into the ledger.
 * - A Claude file rewritten in place may have released keys whose copies sit in its siblings, so
 *   every Claude file in its directory is then re-read whole, under the new ownership.
 * - A file that was read before and is gone is dropped once the server has its latest rows; its
 *   owned keys are tombstoned for 45 days.
 */
export function scanAll(ledger: Ledger, opts: ScanOptions): ScanResult {
  const result: ScanResult = { filesRead: 0, filesSkipped: 0, zstdSkipped: 0 };
  const now = opts.now ?? Date.now();
  const zstd = opts.zstd === undefined ? defaultZstd() : opts.zstd;
  if (ledger.useRedactMode(opts.redact)) opts.log?.('Redaction setting changed; rebuilding usage from all logs.');
  const claude = listLogFiles(claudeRoots(opts.env, opts.home), ['.jsonl']).map(
    (path): Target => ({ source: 'claude', fileId: path, path }),
  );
  const targets: Target[] = [
    ...claude,
    ...codexTargets(listLogFiles(codexRoots(opts.env, opts.home), ['.jsonl', '.jsonl.zst']), zstd !== null),
  ];
  const run = (target: Target, forceFull: boolean): boolean => {
    try {
      return scanFile(ledger, target, zstd, opts, result, forceFull);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  };

  const rewrittenDirs = new Set<string>();
  for (const target of targets) {
    if (run(target, false)) rewrittenDirs.add(dirname(target.path));
  }
  if (rewrittenDirs.size > 0) {
    for (const target of claude) if (rewrittenDirs.has(dirname(target.path))) run(target, true);
  }

  // Only a file whose last path is really gone is dropped: one outside today's roots (another
  // CLAUDE_CONFIG_DIR, say) keeps its entry. A dirty one waits until it has been uploaded.
  const present = new Set(targets.map((t) => t.fileId));
  for (const fileId of ledger.fileIds()) {
    const entry = ledger.file(fileId)!;
    if (!present.has(fileId) && !entry.dirty && isGone(entry.path)) ledger.dropFile(fileId, now);
  }
  ledger.expireTombstones(now);

  if (result.zstdSkipped > 0) {
    opts.log?.(
      `Skipped ${result.zstdSkipped} .zst file(s): Node ${process.version} has no zstd support; use Node 22.15 or newer.`,
    );
  }
  return result;
}
