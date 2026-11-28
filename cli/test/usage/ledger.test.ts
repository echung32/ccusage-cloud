import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const AT = '2026-07-24T10:00:00Z';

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

  it('claude dedupe keeps the max within one read', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [
      rec({ at: AT, dedupeKey: 'm1:r1', tokens: { output: 10, input: 3 } }),
      rec({ at: AT, dedupeKey: 'm1:r1', tokens: { output: 15 } }),
    ], false);
    const [b] = l.dirtyBuckets();
    expect(b!.tokens).toEqual({ ...ZERO_TOTALS, output: 15, input: 3 });
    expect(b!.requests).toBe(1);
    expect(l.ownsKey('A', 'm1:r1')).toBe(true);
  });

  it('claude dedupe across files: the first file wins', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: AT, dedupeKey: 'm1:r1', tokens: { output: 10 } })], false);
    l.markClean(l.dirtyBuckets().map(bucketKey));
    l.addRecords('B', '/p/b.jsonl', [
      rec({ at: AT, sessionId: 's2', dedupeKey: 'm1:r1', tokens: { output: 15 } }),
    ], false);
    expect(l.stats()).toEqual({ files: 1, buckets: 1, dirty: 0 });
    expect(l.ownsKey('B', 'm1:r1')).toBe(false);
  });

  it('codex keys are not deduped', () => {
    const l = new Ledger();
    const codex = { at: AT, source: 'codex', dedupeKey: 'resp-1', tokens: { output: 5 } } as const;
    l.addRecords('A', '/c/a.jsonl', [rec(codex)], false);
    l.addRecords('B', '/c/b.jsonl', [rec(codex)], false);
    expect(l.dirtyBuckets()[0]!.tokens.output).toBe(10);
    expect(l.file('A')!.ownedKeys).toBe('');
  });

  it('resetFile subtracts and releases owned keys', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: AT, dedupeKey: 'k', tokens: { input: 5, output: 7 } })], false);
    l.setCursor('A', '/p/a.jsonl', CURSOR);
    l.markClean(l.dirtyBuckets().map(bucketKey));
    expect(l.stats().dirty).toBe(0);
    l.resetFile('A');
    const [b] = l.dirtyBuckets();
    expect(b!.tokens).toEqual(ZERO_TOTALS);
    expect(b!.requests).toBe(0);
    expect(l.file('A')).toBeUndefined();
    l.addRecords('B', '/p/b.jsonl', [rec({ at: AT, dedupeKey: 'k', tokens: { output: 3 } })], false);
    expect(l.dirtyBuckets()[0]!.tokens.output).toBe(3);
  });

  it('freezeFile keeps totals, leaves buckets clean and releases keys', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: AT, dedupeKey: 'ka', tokens: { output: 7 } })], false);
    l.addRecords('B', '/p/b.jsonl', [rec({ at: AT, dedupeKey: 'kb', tokens: { output: 2 } })], false);
    l.markClean(l.dirtyBuckets().map(bucketKey));
    l.freezeFile('A');
    expect(l.file('A')).toBeUndefined();
    expect(l.ownsKey('A', 'ka')).toBe(false);
    expect(l.stats()).toEqual({ files: 1, buckets: 1, dirty: 0 });
    // B still contributes, so prune keeps the bucket; a later append includes the frozen part.
    expect(l.prune()).toBe(0);
    l.addRecords('B', '/p/b.jsonl', [rec({ at: AT, dedupeKey: 'kb2', tokens: { output: 1 } })], false);
    expect(l.dirtyBuckets()[0]!.tokens.output).toBe(10);
    // Resetting B takes back only B's part.
    l.resetFile('B');
    expect(l.dirtyBuckets()[0]!.tokens.output).toBe(7);
  });

  it('prune drops clean buckets without live contributions, and keeps dirty ones', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: AT, tokens: { output: 7 } })], false);
    l.freezeFile('A');
    expect(l.prune()).toBe(0); // still dirty: not uploaded yet
    expect(l.dirtyBuckets()[0]!.tokens.output).toBe(7);
    l.markClean(l.dirtyBuckets().map(bucketKey));
    expect(l.prune()).toBe(1);
    expect(l.stats()).toEqual({ files: 0, buckets: 0, dirty: 0 });
  });

  it('redacts the encoded project path and keeps unknown projects empty', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: AT }), rec({ at: AT, cwd: '' })], true);
    const paths = l.dirtyBuckets().map((b) => b.projectPath).sort();
    expect(paths).toEqual(['', redactPath('-Users-x-repo')].sort());
    expect(redactPath('-Users-x-repo')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('persist round-trip', () => {
    const l = new Ledger();
    l.addRecords('A', '/p/a.jsonl', [rec({ at: AT, dedupeKey: 'k', tokens: { input: 5 } })], false);
    l.setCursor('A', '/p/a.jsonl', CURSOR);
    l.addRecords('codex:u', '/c/r.jsonl', [rec({ at: AT, source: 'codex', tokens: { output: 2 } })], false);
    l.setCursor('codex:u', '/c/r.jsonl', CURSOR, { sessionId: 'u' } as never);
    l.addRecords('D', '/p/d.jsonl', [rec({ at: AT, tokens: { input: 1 } })], false);
    l.markClean(l.dirtyBuckets().filter((b) => b.source === 'codex').map(bucketKey));
    l.freezeFile('D'); // leaves a frozen part in A's bucket
    const path = join(dir, 'nested', 'ledger.json');
    l.save(path);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const back = Ledger.load(path);
    expect(back.dirtyBuckets()).toEqual(l.dirtyBuckets());
    expect(back.stats()).toEqual(l.stats());
    expect(back.file('A')).toEqual(l.file('A'));
    expect(back.file('codex:u')).toEqual(l.file('codex:u'));
    const again = join(dir, 'again.json');
    back.save(again);
    expect(readFileSync(again, 'utf8')).toBe(readFileSync(path, 'utf8'));
    // Owned keys survive: the duplicate adds nothing.
    back.addRecords('B', '/p/b.jsonl', [rec({ at: AT, dedupeKey: 'k', tokens: { input: 5 } })], false);
    expect(back.dirtyBuckets().find((b) => b.source === 'claude')!.tokens.input).toBe(6);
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
    const key = bucketKey({ source: 'claude', hour: 'h', sessionId: 's', model: 'm', speed: 'standard', projectPath: '' });
    writeFileSync(path, JSON.stringify({ version: 1, files: {}, buckets: { [key]: [[1], 0, 0, []] } }));
    expect(Ledger.load(path).stats()).toEqual({ files: 0, buckets: 0, dirty: 0 });
    expect(existsSync(`${path}.bak`)).toBe(true);
  });
});
