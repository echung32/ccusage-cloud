import { randomBytes } from 'node:crypto';
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/** Thrown when another process holds the ledger lock; the ledger was not touched. */
export class LedgerBusyError extends Error {
  constructor() {
    super('another sync is running');
  }
}

/** Thrown when this process no longer holds the lock (it was taken over as stale). Nothing was saved. */
export class LedgerLockLostError extends Error {
  constructor() {
    super('lost the ledger lock to another sync; stopping without saving');
  }
}

/** A lock not refreshed for this long is from a process that died without removing it. */
export const LOCK_STALE_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 5;

/** Test seams for interleaving contenders and failing the owner write. */
export interface LockHooks {
  /** Called after a lock was judged stale, just before it is renamed aside. */
  beforeTakeover?: () => void;
  /** Writes the owner record; defaults to `writeSync`. */
  write?: (fd: number, data: string) => void;
}

export interface LedgerLock {
  /** Whether the lock file still holds this process's token. */
  owned(): boolean;
  /** Throws LedgerLockLostError unless owned. Call before every upload and every save. */
  assertOwned(): void;
  /** Touches the lock's mtime so a long sync isn't judged stale. Never rewrites its content. */
  refresh(): void;
  /** Removes the lock if it is still ours. */
  release(): void;
}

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

/** Age by the newer of the recorded time and the mtime (a refresh touches the mtime). */
function lockAge(path: string, content: string, now: number): number {
  let at = Number.NEGATIVE_INFINITY;
  try {
    const recorded = (JSON.parse(content) as { at?: unknown }).at;
    if (typeof recorded === 'number' && Number.isFinite(recorded)) at = recorded;
  } catch {
    // Half-written or unreadable: the mtime decides.
  }
  try {
    at = Math.max(at, statSync(path).mtimeMs);
  } catch {
    // Gone; the caller retries the create.
  }
  return now - at;
}

/**
 * Moves a stale lock aside atomically (R29): only one contender's rename succeeds. If what was
 * moved is no longer the lock judged stale (a contender replaced it meanwhile), it is put back
 * unless yet another lock exists, in which case its owner finds out at its next ownership check.
 */
function takeOver(path: string, staleContent: string): void {
  const aside = `${path}.stale-${randomBytes(8).toString('hex')}`;
  try {
    renameSync(path, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // another contender moved it
    throw err;
  }
  if (readOrNull(aside) !== staleContent) {
    try {
      linkSync(aside, path);
    } catch {
      // A newer lock is in place.
    }
  }
  rmSync(aside, { force: true });
}

/**
 * Takes `ledger.lock` next to the ledger (R28, R29), so one process at a time runs
 * load → scan → upload → save. A lock refreshed within LOCK_STALE_MS means another sync is running.
 */
export function acquireLock(ledgerFile: string, hooks: LockHooks = {}): LedgerLock {
  const path = lockPathFor(ledgerFile);
  mkdirSync(dirname(path), { recursive: true });
  const token = JSON.stringify({ pid: process.pid, at: Date.now(), id: randomBytes(8).toString('hex') });
  const write = hooks.write ?? ((fd: number, data: string) => void writeSync(fd, data));

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const content = readOrNull(path);
      if (content === null) continue; // removed meanwhile: try again
      if (lockAge(path, content, Date.now()) < LOCK_STALE_MS) throw new LedgerBusyError();
      hooks.beforeTakeover?.();
      takeOver(path, content);
      continue;
    }
    try {
      write(fd, token);
    } catch (err) {
      closeSync(fd);
      rmSync(path, { force: true });
      throw err;
    }
    closeSync(fd);

    const owned = () => readOrNull(path) === token;
    return {
      owned,
      assertOwned() {
        if (!owned()) throw new LedgerLockLostError();
      },
      refresh() {
        if (!owned()) return;
        const now = new Date();
        try {
          utimesSync(path, now, now);
        } catch {
          // Best effort: the next ownership check decides.
        }
      },
      release() {
        if (owned()) rmSync(path, { force: true });
      },
    };
  }
  throw new LedgerBusyError();
}
