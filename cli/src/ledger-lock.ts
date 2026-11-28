import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * A best-effort lock so overlapping syncs usually don't duplicate work. Correctness doesn't
 * depend on it: each sync re-derives what to upload from the server's state (R31).
 */

/** A lock older than this is from a process that died without removing it. */
export const LOCK_STALE_MS = 30 * 60 * 1000;

export function lockPathFor(ledgerFile: string): string {
  return join(dirname(ledgerFile), 'ledger.lock');
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Age from the recorded time, or from the mtime if the record can't be read. */
function isStale(path: string, now: number): boolean {
  try {
    const at = (JSON.parse(readFileSync(path, 'utf8')) as { at?: unknown }).at;
    if (typeof at === 'number' && Number.isFinite(at)) return now - at >= LOCK_STALE_MS;
  } catch {
    // Half-written or unreadable: the mtime decides.
  }
  try {
    return now - statSync(path).mtimeMs >= LOCK_STALE_MS;
  } catch {
    return true; // gone
  }
}

/** Creates the lock; false if it already exists. */
function create(path: string, token: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeFileSync(fd, token);
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Takes `ledger.lock` next to the ledger. Returns a release function, or null when another sync
 * holds a lock under LOCK_STALE_MS old. A stale lock is removed and the create retried once.
 */
export function tryLock(ledgerFile: string): (() => void) | null {
  const path = lockPathFor(ledgerFile);
  mkdirSync(dirname(path), { recursive: true });
  const token = JSON.stringify({ pid: process.pid, at: Date.now(), id: randomBytes(8).toString('hex') });
  if (!create(path, token)) {
    if (!isStale(path, Date.now())) return null;
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
    if (!create(path, token)) return null;
  }
  return () => {
    try {
      if (readOrNull(path) === token) unlinkSync(path);
    } catch {
      // Best effort.
    }
  };
}
