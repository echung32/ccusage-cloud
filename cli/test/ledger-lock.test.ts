import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireLock,
  LedgerBusyError,
  LedgerLockLostError,
  LOCK_STALE_MS,
  lockPathFor,
  type LedgerLock,
} from '../src/ledger-lock';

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

/** A lock left by a process that died long ago: both its record and its mtime are old. */
function staleLock(): void {
  const at = Date.now() - LOCK_STALE_MS - 60_000;
  writeFileSync(lock, JSON.stringify({ pid: 999_999, at }));
  utimesSync(lock, new Date(at), new Date(at));
}
const leftovers = () => readdirSync(dir).filter((f) => f.includes('.stale-'));

describe('acquireLock', () => {
  it('refuses a fresh lock and takes over a stale one', () => {
    writeFileSync(lock, JSON.stringify({ pid: 999_999, at: Date.now() }));
    expect(() => acquireLock(ledger)).toThrow(LedgerBusyError);
    staleLock();
    const l = acquireLock(ledger);
    expect(l.owned()).toBe(true);
    expect(leftovers()).toEqual([]);
    l.release();
    expect(existsSync(lock)).toBe(false);
  });

  it('two contenders racing for a stale lock: the later rename puts the winner back (R29)', () => {
    staleLock();
    let b: LedgerLock | undefined;
    // A judged the lock stale; before A renames it, B judges it stale too, takes it over and creates its own.
    expect(() => acquireLock(ledger, { beforeTakeover: () => (b ??= acquireLock(ledger)) })).toThrow(LedgerBusyError);
    expect(b!.owned()).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('two contenders racing for a stale lock: the loser of the rename re-checks (R29)', () => {
    staleLock();
    // B's rename wins first (moving the stale lock aside), so A's rename finds nothing and A creates.
    const a = acquireLock(ledger, { beforeTakeover: () => renameSync(lock, join(dir, 'moved-by-b')) });
    expect(a.owned()).toBe(true);
    // B then tries to create and finds A's fresh lock.
    expect(() => acquireLock(ledger)).toThrow(LedgerBusyError);
    expect(a.owned()).toBe(true);
  });

  it('removes the lock file when writing the owner record fails (R29)', () => {
    const write = () => {
      throw new Error('disk full');
    };
    expect(() => acquireLock(ledger, { write })).toThrow(/disk full/);
    expect(existsSync(lock)).toBe(false);
    expect(acquireLock(ledger).owned()).toBe(true);
  });

  it('detects a lost lock and never removes the new owner', () => {
    const l = acquireLock(ledger);
    expect(() => l.assertOwned()).not.toThrow();
    writeFileSync(lock, JSON.stringify({ pid: 1, at: Date.now() }));
    expect(() => l.assertOwned()).toThrow(LedgerLockLostError);
    l.refresh();
    l.release();
    expect(existsSync(lock)).toBe(true);
  });

  it('refresh keeps a long-held lock from being judged stale', () => {
    const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(old);
    const l = acquireLock(ledger); // records an old time
    vi.useRealTimers();
    utimesSync(lock, old, old);
    l.refresh();
    expect(() => acquireLock(ledger)).toThrow(LedgerBusyError);
    expect(l.owned()).toBe(true);
  });
});
