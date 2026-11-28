import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redactPath } from '../../src/redact.js';
import type { FileCursor } from '../../src/usage/files.js';
import { bucketKey, hourOf, Ledger } from '../../src/usage/ledger.js';
import { encodeProjectPath, legacyIdsFor } from '../../src/usage/project.js';
import { ZERO_TOTALS, type TokenTotals, type UsageRecord } from '../../src/usage/types.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-ledger-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const CURSOR: FileCursor = { size: 1, mtimeMs: 1, offset: 1, head: '' };

function rec(over: Omit<Partial<UsageRecord>, 'tokens'> & { at: string; tokens?: Partial<TokenTotals> }): UsageRecord {
  const { at, tokens, ...rest } = over;
  return {
    source: 'claude',
    timestampMs: Date.parse(at),
    sessionId: 's1',
    model: 'claude-x',
    speed: 'standard',
    cwd: '/Users/x/repo',
    requests: 1,
    dedupeKey: null,
    ...rest,
    tokens: { ...ZERO_TOTALS, ...tokens },
  };
}

describe('project', () => {
  it('encodeProjectPath', () => {
    expect(encodeProjectPath('/Users/x/repo')).toBe('-Users-x-repo');
    expect(encodeProjectPath('C:\\x\\repo')).toBe('C--x-repo');
    expect(encodeProjectPath('')).toBe('');
  });
  it('legacyIdsFor codex', () => {
    expect(
      legacyIdsFor('codex', 'u', '/c/sessions/2026/07/24/rollout-2026-07-24T10-00-00-u.jsonl'),
    ).toEqual(['rollout-2026-07-24T10-00-00-u', '2026/07/24/rollout-2026-07-24T10-00-00-u']);
    expect(legacyIdsFor('codex', 'u', join('a', 'rollout-2026-07-24T10-00-00-u.jsonl.zst'))).toEqual([
      'rollout-2026-07-24T10-00-00-u',
      '2026/07/24/rollout-2026-07-24T10-00-00-u',
    ]);
  });
  it('legacyIdsFor claude', () => {
    expect(legacyIdsFor('claude', 'sess-1', '/p/sess-1.jsonl')).toEqual(['sess-1']);
  });
});

describe('Ledger', () => {
  it('hourOf and bucketKey', () => {
    expect(hourOf(Date.parse('2026-07-24T10:59:59.999Z'))).toBe('2026-07-24T10');
    const b = { source: 'claude', hour: 'h', sessionId: 's', model: 'm', speed: 'fast', projectPath: 'p' } as const;
    expect(bucketKey(b)).toBe(bucketKey({ ...b }));
    expect(bucketKey(b)).not.toBe(bucketKey({ ...b, speed: 'standard' }));
  });

  it('buckets by hour/model/speed', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/s1.jsonl', [
      rec({ at: '2026-07-24T10:05:00Z', tokens: { input: 1, output: 2 } }),
      rec({ at: '2026-07-24T10:55:00Z', tokens: { input: 10, output: 20 } }),
      rec({ at: '2026-07-24T11:00:00Z', tokens: { input: 100 } }),
    ], false);
    const buckets = l.dirtyBuckets().sort((a, b) => a.hour.localeCompare(b.hour));
    expect(buckets).toEqual([
      {
        source: 'claude',
        hour: '2026-07-24T10',
        sessionId: 's1',
        model: 'claude-x',
        speed: 'standard',
        projectPath: '-Users-x-repo',
        tokens: { ...ZERO_TOTALS, input: 11, output: 22 },
        requests: 2,
        legacyIds: ['s1'],
      },
      expect.objectContaining({ hour: '2026-07-24T11', tokens: { ...ZERO_TOTALS, input: 100 }, requests: 1 }),
    ]);
    // Different speed or model splits the bucket.
    l.addRecords('A', '/p/s1.jsonl', [
      rec({ at: '2026-07-24T10:10:00Z', speed: 'fast', tokens: { input: 1 } }),
      rec({ at: '2026-07-24T10:10:00Z', model: 'other', tokens: { input: 1 } }),
    ], false);
    expect(l.stats().buckets).toBe(4);
  });

  it('claude dedupe keeps max', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: '2026-07-24T10:00:00Z', dedupeKey: 'm1:r1', tokens: { output: 10 } })], false);
    l.addRecords('B', '/p/b.jsonl', [
      rec({ at: '2026-07-24T10:00:00Z', sessionId: 's2', dedupeKey: 'm1:r1', tokens: { output: 15, input: 3 } }),
    ], false);
    const buckets = l.dirtyBuckets();
    expect(buckets).toHaveLength(1);
    expect(buckets[0]!.sessionId).toBe('s1'); // original owner's bucket
    expect(buckets[0]!.tokens).toEqual({ ...ZERO_TOTALS, output: 15, input: 3 });
    expect(buckets[0]!.requests).toBe(1);
    expect(l.file('A')!.contributions[bucketKey(buckets[0]!)]).toEqual({ ...ZERO_TOTALS, output: 15, input: 3, requests: 1 });
    expect(l.file('B')).toBeUndefined();
  });

  it('a smaller duplicate adds nothing and leaves the bucket clean', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: '2026-07-24T10:00:00Z', dedupeKey: 'k', tokens: { output: 10 } })], false);
    l.markClean(l.dirtyBuckets().map(bucketKey));
    l.addRecords('B', '/p/b.jsonl', [rec({ at: '2026-07-24T10:00:00Z', dedupeKey: 'k', tokens: { output: 4 } })], false);
    expect(l.stats().dirty).toBe(0);
  });

  it('resetFile subtracts', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: '2026-07-24T10:00:00Z', dedupeKey: 'k', tokens: { input: 5, output: 7 } })], false);
    l.setCursor('A', '/p/a.jsonl', CURSOR);
    l.markClean(l.dirtyBuckets().map(bucketKey));
    expect(l.stats().dirty).toBe(0);
    l.resetFile('A');
    const [b] = l.dirtyBuckets();
    expect(b!.tokens).toEqual(ZERO_TOTALS);
    expect(b!.requests).toBe(0);
    expect(l.file('A')).toBeUndefined();
    // The owner's seen entries were dropped, so the same key counts in full again.
    l.addRecords('B', '/p/b.jsonl', [rec({ at: '2026-07-24T10:00:00Z', dedupeKey: 'k', tokens: { output: 3 } })], false);
    expect(l.dirtyBuckets()[0]!.tokens.output).toBe(3);
  });

  it('redacts the encoded project path and keeps unknown projects empty', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [
      rec({ at: '2026-07-24T10:00:00Z' }),
      rec({ at: '2026-07-24T10:00:00Z', cwd: '' }),
    ], true);
    const paths = l.dirtyBuckets().map((b) => b.projectPath).sort();
    expect(paths).toEqual(['', redactPath('-Users-x-repo')].sort());
    expect(redactPath('-Users-x-repo')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('persist round-trip', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: '2026-07-24T10:00:00Z', dedupeKey: 'k', tokens: { input: 5 } })], false);
    l.setCursor('A', '/p/a.jsonl', CURSOR);
    const path = join(dir, 'nested', 'ledger.json');
    l.save(path);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const back = Ledger.load(path);
    expect(back.dirtyBuckets()).toEqual(l.dirtyBuckets());
    expect(back.stats()).toEqual(l.stats());
    expect(back.file('A')).toEqual(l.file('A'));
    // Seen entries survive: the duplicate adds nothing.
    back.addRecords('B', '/p/b.jsonl', [rec({ at: '2026-07-24T10:00:00Z', dedupeKey: 'k', tokens: { input: 5 } })], false);
    expect(back.dirtyBuckets()[0]!.tokens.input).toBe(5);
  });

  it('missing ledger loads empty', () => {
    expect(Ledger.load(join(dir, 'none.json')).stats()).toEqual({ files: 0, buckets: 0, dirty: 0 });
  });

  it('corrupt ledger', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(dir, 'ledger.json');
    writeFileSync(path, '{oops');
    const l = Ledger.load(path);
    expect(l.stats()).toEqual({ files: 0, buckets: 0, dirty: 0 });
    expect(existsSync(`${path}.bak`)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('valid JSON of the wrong shape is corrupt too', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(dir, 'ledger.json');
    writeFileSync(path, JSON.stringify({ version: 1, files: {}, buckets: {}, seen: { f: { b: { h: [1] } } } }));
    expect(Ledger.load(path).stats()).toEqual({ files: 0, buckets: 0, dirty: 0 });
    expect(existsSync(`${path}.bak`)).toBe(true);
  });
});
