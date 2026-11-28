import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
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

function walk(dir: string, exts: string[], out: string[], failed: string[] | undefined): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    // A missing directory has nothing in it; any other error means its contents are unknown.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failed?.push(dir);
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out, failed);
    else if (entry.isFile() && exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
}

/** Lists matching files under `roots`. Directories that exist but can't be listed go to `failed`. */
export function listLogFiles(roots: string[], exts: string[], failed?: string[]): string[] {
  const out: string[] = [];
  for (const root of roots) walk(root, exts, out, failed);
  return out.sort();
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

export type ReadResult =
  | { kind: 'append'; lines: string[]; cursor: FileCursor }
  | { kind: 'full'; lines: string[]; cursor: FileCursor }
  | { kind: 'unchanged' }
  | { kind: 'skipped'; reason: 'zstd-unsupported' | 'error'; message?: string };

export type ZstdFn = (b: Buffer) => Buffer;

/** This Node's `zlib.zstdDecompressSync`, or null before 22.15. */
export const defaultZstd = (): ZstdFn | null =>
  (zlib as unknown as { zstdDecompressSync?: ZstdFn }).zstdDecompressSync ?? null;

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

/** Complete lines of `buf` (CR stripped) and the byte count they consume. */
function splitComplete(buf: Buffer): { lines: string[]; consumed: number } {
  const end = buf.lastIndexOf(0x0a);
  if (end < 0) return { lines: [], consumed: 0 };
  const lines = buf
    .subarray(0, end)
    .toString('utf8')
    .split('\n')
    .map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  return { lines, consumed: end + 1 };
}

function readNewLinesUnsafe(path: string, prev: FileCursor | null, zstd: ZstdFn | null): ReadResult {
  if (path.endsWith('.zst')) {
    const st = statSync(path);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return { kind: 'unchanged' };
    if (!zstd) return { kind: 'skipped', reason: 'zstd-unsupported' };
    const fd = openSync(path, 'r');
    try {
      const compressed = readRange(fd, 0, st.size);
      const { lines } = splitComplete(zstd(compressed));
      return {
        kind: 'full',
        lines,
        cursor: {
          size: st.size,
          mtimeMs: st.mtimeMs,
          offset: st.size,
          head: headHash(compressed.subarray(0, HEAD_BYTES)),
        },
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
    const append = prev !== null && sameHead && st.size > prev.size;
    const start = append ? prev.offset : 0;
    const { lines, consumed } = splitComplete(readRange(fd, start, st.size - start));
    return {
      kind: append ? 'append' : 'full',
      lines,
      cursor: {
        size: st.size,
        mtimeMs: st.mtimeMs,
        offset: start + consumed,
        head: headHash(head),
      },
    };
  } finally {
    closeSync(fd);
  }
}

export function readNewLines(
  path: string,
  prev: FileCursor | null,
  zstd: ZstdFn | null = defaultZstd(),
): ReadResult {
  try {
    return readNewLinesUnsafe(path, prev, zstd);
  } catch (err) {
    return { kind: 'skipped', reason: 'error', message: err instanceof Error ? err.message : String(err) };
  }
}
