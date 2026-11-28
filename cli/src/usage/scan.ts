import { statSync } from 'node:fs';
import { parseClaudeLine } from './claude.js';
import { initialCodexState, parseCodexLine, type CodexState } from './codex.js';
import { claudeRoots, codexRolloutId, codexRoots, listLogFiles, readNewLines } from './files.js';
import type { Ledger } from './ledger.js';
import type { Source, UsageRecord } from './types.js';

export interface ScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  redact: boolean;
  /** Omitted: use `zlib.zstdDecompressSync` when this Node has it. null: treat zstd as unsupported. */
  zstd?: ((b: Buffer) => Buffer) | null;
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

/**
 * One target per rollout id: Codex compresses rollouts in place and moves them to
 * `archived_sessions/`, so the same rollout can show up at several paths. The `.zst` wins,
 * then the newest mtime.
 */
function codexTargets(paths: string[]): Target[] {
  const best = new Map<string, string>();
  const out: Target[] = [];
  for (const path of paths) {
    const id = codexRolloutId(path);
    if (id === null) {
      out.push({ source: 'codex', fileId: path, path });
      continue;
    }
    const fileId = `codex:${id}`;
    const current = best.get(fileId);
    if (current === undefined) {
      best.set(fileId, path);
      continue;
    }
    const zst = path.endsWith('.zst');
    const currentZst = current.endsWith('.zst');
    if ((zst && !currentZst) || (zst === currentZst && mtimeMs(path) > mtimeMs(current))) {
      best.set(fileId, path);
    }
  }
  for (const [fileId, path] of best) out.push({ source: 'codex', fileId, path });
  return out;
}

function scanFile(ledger: Ledger, target: Target, opts: ScanOptions, result: ScanResult): void {
  const { source, fileId, path } = target;
  const entry = ledger.file(fileId);
  // A rollout at a new path (moved or compressed) is re-read whole and replaces its old buckets.
  const prev = entry && entry.path === path ? entry.cursor : null;
  let read = readNewLines(path, prev, opts.zstd);
  // Without the parser state an append can't be parsed correctly, so start over.
  if (read.kind === 'append' && source === 'codex' && !entry?.codexState) {
    read = readNewLines(path, null, opts.zstd);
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
    codexState = state;
  } else {
    records = read.lines.flatMap((line) => parseClaudeLine(line));
  }

  if (read.kind === 'full') ledger.resetFile(fileId);
  ledger.addRecords(fileId, path, records, opts.redact);
  ledger.setCursor(fileId, path, read.cursor, codexState);
  result.filesRead++;
}

/**
 * Reads new lines from every Claude and Codex log into the ledger. Files that disappeared keep
 * their entries and buckets: Claude Code deletes old transcripts, and the server keeps that usage.
 */
export function scanAll(ledger: Ledger, opts: ScanOptions): ScanResult {
  const result: ScanResult = { filesRead: 0, filesSkipped: 0, zstdSkipped: 0 };
  const targets: Target[] = [
    ...listLogFiles(claudeRoots(opts.env, opts.home), ['.jsonl']).map(
      (path): Target => ({ source: 'claude', fileId: path, path }),
    ),
    ...codexTargets(listLogFiles(codexRoots(opts.env, opts.home), ['.jsonl', '.jsonl.zst'])),
  ];
  for (const target of targets) {
    try {
      scanFile(ledger, target, opts, result);
    } catch (err) {
      result.filesSkipped++;
      opts.log?.(`Skipped ${target.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (result.zstdSkipped > 0) {
    opts.log?.(
      `Skipped ${result.zstdSkipped} .zst file(s): Node ${process.version} has no zstd support; use Node 22.15 or newer.`,
    );
  }
  return result;
}
