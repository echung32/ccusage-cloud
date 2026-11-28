import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import * as zlib from 'node:zlib';

const HEAD_BYTES = 64;
const UUID_TAIL = /(?:^|-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function claudeRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  const bases = configured
    ? configured
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : [join(home, '.claude'), join(home, '.config', 'claude')];
  return bases.map((b) => join(b, 'projects'));
}

export function codexRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const base = env.CODEX_HOME ?? join(home, '.codex');
  return [join(base, 'sessions'), join(base, 'archived_sessions')];
}

export function piRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const configured = env.PI_CODING_AGENT_DIR;
  // Trim only to detect a blank value; a real path keeps its exact spelling.
  const base = configured && configured.trim() !== '' ? configured : join(home, '.pi', 'agent');
  return [join(base, 'sessions')];
}

/**
 * OpenCode's database: in the first non-blank `OPENCODE_DATA_DIR` entry, else
 * `$XDG_DATA_HOME/opencode` when that is absolute, else `~/.local/share/opencode`. The file is
 * `opencode.db`, else the first `opencode-*.db` in sorted order, counting regular files only (a
 * directory of either name is passed over); null when there is none or the directory is missing. Throws when the directory exists but can't be listed.
 */
export function opencodeDbPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const configured = env.OPENCODE_DATA_DIR?.split(',')
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  const xdg = env.XDG_DATA_HOME;
  const dir = configured ?? (xdg && isAbsolute(xdg) ? join(xdg, 'opencode') : join(home, '.local', 'share', 'opencode'));
  const main = join(dir, 'opencode.db');
  if (isRegularFile(main)) return main;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    // A missing directory holds no database; any other error (e.g. EACCES) reaches the caller.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  const other = names
    .filter((n) => n.startsWith('opencode-') && n.endsWith('.db'))
    .sort()
    .map((n) => join(dir, n))
    .find(isRegularFile);
  return other ?? null;
}

/** Whether `path` is a regular file (or a link to one). */
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

interface Walk {
  exts: string[];
  out: string[];
  failed: string[] | undefined;
  skipDirs: readonly string[];
}

function walk(dir: string, w: Walk): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // A missing directory has nothing in it; any other error means its contents are unknown.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') w.failed?.push(dir);
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!w.skipDirs.includes(entry.name)) walk(full, w);
    } else if (entry.isFile() && w.exts.some((e) => entry.name.endsWith(e))) w.out.push(full);
  }
}

/**
 * Lists matching files under `roots`. Directories that exist but can't be listed go to `failed`.
 * A directory named in `skipDirs` is never entered, so it can't fail either; nor is a root with
 * such a directory anywhere in its path.
 */
export function listLogFiles(roots: string[], exts: string[], failed?: string[], skipDirs: readonly string[] = []): string[] {
  const w: Walk = { exts, out: [], failed, skipDirs };
  for (const root of roots) {
    if (root.split(/[\\/]/).some((segment) => skipDirs.includes(segment))) continue;
    walk(root, w);
  }
  return w.out.sort();
}

export function codexRolloutId(path: string): string | null {
  const stem = basename(path).replace(/\.jsonl(\.zst)?$/, '');
  return UUID_TAIL.exec(stem)?.[1] ?? null;
}

export interface FileCursor {
  size: number;
  mtimeMs: number;
  offset: number;
  /** First 16 hex characters of sha256 over the file's first min(64, size) bytes. */
  head: string;
}

/** A read's outcome. Its lines went to the handler `begin` returned; none are kept here. */
export type ReadResult =
  | { kind: 'append' | 'full'; cursor: FileCursor; /** Bytes read from disk. */ bytes: number }
  | { kind: 'unchanged' }
  | { kind: 'skipped'; reason: 'zstd-unsupported' | 'error'; message?: string };

/** readNewLines' result: a read's outcome with its lines collected. */
export type LinesResult =
  | { kind: 'append' | 'full'; lines: string[]; cursor: FileCursor }
  | Exclude<ReadResult, { kind: 'append' | 'full' }>;

export type ZstdFn = (b: Buffer) => Buffer;

/** This Node's `zlib.zstdDecompressSync`, or null before 22.15. */
export const defaultZstd = (): ZstdFn | null =>
  (zlib as unknown as { zstdDecompressSync?: ZstdFn }).zstdDecompressSync ?? null;

/**
 * Bytes read from disk (or, for a `.zst`, decompressed bytes split) at a time. Each line is
 * decoded on its own, so no string is ever longer than one line, whatever the file's size (I7).
 */
export const READ_CHUNK_BYTES = 4 * 1024 * 1024;

export interface ReadOpts {
  /** Omitted: this Node's zstd. null: a `.zst` is skipped as unsupported. */
  zstd?: ZstdFn | null;
  chunkBytes?: number;
  /** false: a read that would be an append reads the whole file instead (default true). */
  appendable?: boolean;
}

/** Called once a read's kind is known, before any line; returns the handler for its lines. */
export type BeginRead = (kind: 'append' | 'full') => (line: string) => void;

function headHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

function readRange(fd: number, start: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const n = readSync(fd, buf, filled, length - filled, start + filled);
    if (n === 0) break;
    filled += n;
  }
  return filled === length ? buf : buf.subarray(0, filled);
}

/**
 * Splits pushed bytes into complete lines (CR stripped) and decodes each line by itself. A line
 * split across chunks is held as bytes until its newline arrives. A final line with no newline is
 * never emitted; `consumed` counts the bytes of the lines that were.
 */
class LineSplitter {
  private parts: Buffer[] = [];
  private pushed = 0;
  consumed = 0;

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Buffer): void {
    let start = 0;
    for (let nl = chunk.indexOf(0x0a); nl >= 0; nl = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, nl);
      const bytes = this.parts.length > 0 ? Buffer.concat([...this.parts, piece]) : piece;
      this.parts = [];
      const line = bytes.toString('utf8');
      this.onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      this.consumed = this.pushed + nl + 1;
      start = nl + 1;
    }
    // A copy: the caller reuses the chunk's memory for its next read.
    if (start < chunk.length) this.parts.push(Buffer.from(chunk.subarray(start)));
    this.pushed += chunk.length;
  }
}

function readLinesUnsafe(path: string, prev: FileCursor | null, begin: BeginRead, opts: ReadOpts): ReadResult {
  const zstd = opts.zstd === undefined ? defaultZstd() : opts.zstd;
  const chunkBytes = opts.chunkBytes ?? READ_CHUNK_BYTES;
  if (path.endsWith('.zst')) {
    const st = statSync(path);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return { kind: 'unchanged' };
    if (!zstd) return { kind: 'skipped', reason: 'zstd-unsupported' };
    const fd = openSync(path, 'r');
    try {
      const compressed = readRange(fd, 0, st.size);
      const data = zstd(compressed);
      const splitter = new LineSplitter(begin('full'));
      for (let i = 0; i < data.length; i += chunkBytes) splitter.push(data.subarray(i, i + chunkBytes));
      return {
        kind: 'full',
        cursor: {
          size: st.size,
          mtimeMs: st.mtimeMs,
          offset: st.size,
          head: headHash(compressed.subarray(0, HEAD_BYTES)),
        },
        bytes: compressed.length,
      };
    } finally {
      closeSync(fd);
    }
  }

  const fd = openSync(path, 'r');
  try {
    const st = fstatSync(fd);
    const head = readRange(fd, 0, Math.min(HEAD_BYTES, st.size));
    let sameHead = false;
    if (prev) {
      // The previous head covered min(64, previous size) bytes; compare that same prefix.
      const prevLength = Math.min(HEAD_BYTES, prev.size);
      sameHead = head.length >= prevLength && headHash(head.subarray(0, prevLength)) === prev.head;
      if (sameHead && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return { kind: 'unchanged' };
    }
    // Only growth is an append: a file that changed without growing (an in-place correction past
    // the head, or a truncation) is read whole.
    const append = opts.appendable !== false && prev !== null && sameHead && st.size > prev.size;
    const kind = append ? 'append' : 'full';
    const start = append ? prev.offset : 0;
    const splitter = new LineSplitter(begin(kind));
    const buf = Buffer.allocUnsafe(Math.max(1, Math.min(chunkBytes, st.size - start)));
    let pos = start;
    while (pos < st.size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (n === 0) break;
      splitter.push(buf.subarray(0, n));
      pos += n;
    }
    return {
      kind,
      cursor: { size: st.size, mtimeMs: st.mtimeMs, offset: start + splitter.consumed, head: headHash(head) },
      bytes: pos - start,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the lines added since `prev` (every line when `prev` is null or the file was replaced),
 * handing each complete line to the handler `begin` returns. An error, the handler's included,
 * skips the file instead of throwing.
 */
export function readLines(path: string, prev: FileCursor | null, begin: BeginRead, opts: ReadOpts = {}): ReadResult {
  try {
    return readLinesUnsafe(path, prev, begin, opts);
  } catch (err) {
    return { kind: 'skipped', reason: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}

/** readLines with the lines collected into an array, for small files. */
export function readNewLines(path: string, prev: FileCursor | null, zstd: ZstdFn | null = defaultZstd()): LinesResult {
  const lines: string[] = [];
  const r = readLines(path, prev, () => (line) => lines.push(line), { zstd });
  if (r.kind === 'unchanged' || r.kind === 'skipped') return r;
  return { kind: r.kind, lines, cursor: r.cursor };
}
