import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCK_STALE_MS, lockPathFor, tryLock } from '../src/ledger-lock';

let dir: string;
let ledger: string;
let lock: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ccc-lock-'));
  ledger = join(dir, 'ledger.json');
  lock = lockPathFor(ledger);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const other = (at: number) => {
  writeFileSync(lock, JSON.stringify({ pid: 999_999, at }));
  utimesSync(lock, new Date(at), new Date(at));
};

describe('tryLock (best effort, R30)', () => {
  it('takes a free lock and removes it on release', () => {
    const release = tryLock(ledger)!;
    expect(release).toBeTypeOf('function');
    expect(JSON.parse(readFileSync(lock, 'utf8')).pid).toBe(process.pid);
    expect(tryLock(ledger)).toBeNull();
    release();
    expect(existsSync(lock)).toBe(false);
  });

  it('skips while a fresh lock is held', () => {
    other(Date.now() - 60_000);
    expect(tryLock(ledger)).toBeNull();
    expect(existsSync(lock)).toBe(true);
  });

  it('takes over a stale lock', () => {
    other(Date.now() - LOCK_STALE_MS - 60_000);
    const release = tryLock(ledger);
    expect(release).not.toBeNull();
    expect(JSON.parse(readFileSync(lock, 'utf8')).pid).toBe(process.pid);
    release!();
    expect(existsSync(lock)).toBe(false);
  });

  it('release leaves a lock that is no longer ours', () => {
    const release = tryLock(ledger)!;
    other(Date.now());
    release();
    expect(existsSync(lock)).toBe(true);
  });
});
