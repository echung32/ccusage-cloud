import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redactPath } from '../../src/redact.js';
import { initialCodexState } from '../../src/usage/codex.js';
import type { FileCursor } from '../../src/usage/files.js';
import { bucketKey, fileKeyOf, hourOf, Ledger, TOMBSTONE_MS } from '../../src/usage/ledger.js';
import { encodeProjectPath, legacyIdsFor } from '../../src/usage/project.js';
import { ZERO_TOTALS, type Source, type TokenTotals, type UsageRecord } from '../../src/usage/types.js';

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

function rec(over: Omit<Partial<UsageRecord>, 'tokens'> & { at?: string; tokens?: Partial<TokenTotals> }): UsageRecord {
  const { at = AT, tokens, ...rest } = over;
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

function put(l: Ledger, fileId: string, records: UsageRecord[], source: Source = 'claude', path = `/p/${fileId}.jsonl`) {
  return l.replaceFile(fileId, { source, path, records, cursor: CURSOR });
}

/** Sums one channel over every live file's buckets. */
const sum = (l: Ledger, c: keyof TokenTotals = 'output') =>
  l.fileIds().reduce((n, id) => n + Object.values(l.file(id)!.buckets).reduce((m, b) => m + b.tokens[c], 0), 0);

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
    expect(legacyIdsFor('claude', '', '/p/x.jsonl')).toEqual([]);
  });
});

describe('Ledger', () => {
  it('hourOf, bucketKey and fileKeyOf', () => {
    expect(hourOf(Date.parse('2026-07-24T10:59:59.999Z'))).toBe('2026-07-24T10');
    const b = { source: 'claude', hour: 'h', sessionId: 's', model: 'm', speed: 'fast', projectPath: 'p' } as const;
    expect(bucketKey(b)).toBe(bucketKey({ ...b }));
    expect(bucketKey(b)).not.toBe(bucketKey({ ...b, speed: 'standard' }));
    expect(fileKeyOf('/p/a.jsonl')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('buckets by hour/model/speed, per file', () => {
    const l = new Ledger();
    put(l, 'A', [
      rec({ at: '2026-07-24T10:05:00Z', tokens: { input: 1, output: 2 } }),
      rec({ at: '2026-07-24T10:55:00Z', tokens: { input: 10, output: 20 } }),
      rec({ at: '2026-07-24T11:00:00Z', tokens: { input: 100 } }),
      rec({ at: '2026-07-24T10:10:00Z', speed: 'fast', tokens: { input: 1 } }),
      rec({ at: '2026-07-24T10:10:00Z', model: 'other', tokens: { input: 1 } }),
    ]);
    const [file] = l.dirtyFiles();
    expect(file!.fileKey).toBe(fileKeyOf('A'));
    expect(file!.source).toBe('claude');
    expect(file!.buckets).toHaveLength(4);
    expect(file!.buckets).toContainEqual({
      source: 'claude',
      hour: '2026-07-24T10',
      sessionId: 's1',
      model: 'claude-x',
      speed: 'standard',
      projectPath: '-Users-x-repo',
      tokens: { ...ZERO_TOTALS, input: 11, output: 22 },
      requests: 2,
      legacyIds: ['s1'],
    });
    expect(l.stats()).toEqual({ files: 1, buckets: 4, dirtyFiles: 1 });
  });

  it('the same bucket key in two files is two separate bucket sets', () => {
    const l = new Ledger();
    put(l, 'A', [rec({ tokens: { output: 3 } })]);
    put(l, 'B', [rec({ tokens: { output: 4 } })]);
    expect(l.dirtyFiles().map((f) => f.buckets[0]!.tokens.output).sort()).toEqual([3, 4]);
  });

  it('claude dedupe keeps the max within one read', () => {
    const l = new Ledger();
    put(l, 'A', [
      rec({ dedupeKey: 'm1:r1', tokens: { output: 10, input: 3 } }),
      rec({ dedupeKey: 'm1:r1', tokens: { output: 15 } }),
    ]);
    const [b] = l.dirtyFiles()[0]!.buckets;
    expect(b!.tokens).toEqual({ ...ZERO_TOTALS, output: 15, input: 3 });
    expect(b!.requests).toBe(1);
    expect(l.ownsKey('A', 'm1:r1')).toBe(true);
  });

  it('claude dedupe across files: the first file wins', () => {
    const l = new Ledger();
    put(l, 'A', [rec({ dedupeKey: 'm1:r1', tokens: { output: 10 } })]);
    put(l, 'B', [rec({ dedupeKey: 'm1:r1', tokens: { output: 15 } }), rec({ dedupeKey: 'm2', tokens: { output: 2 } })]);
    expect(sum(l)).toBe(12);
    expect(l.ownsKey('B', 'm1:r1')).toBe(false);
    // A whole-file read re-derives the file's own keys.
    put(l, 'A', [rec({ dedupeKey: 'm1:r1', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(12);
  });

  it('codex keys are not deduped', () => {
    const l = new Ledger();
    const codex = rec({ source: 'codex', dedupeKey: 'resp-1', tokens: { output: 5 } });
    put(l, 'A', [codex], 'codex');
    put(l, 'B', [codex], 'codex');
    expect(sum(l)).toBe(10);
    expect(l.file('A')!.ownedKeys).toBe('');
  });

  it('a file is dirty only when its bucket set changes, and then reports all of it', () => {
    const l = new Ledger();
    put(l, 'empty', []);
    expect(l.stats().dirtyFiles).toBe(0); // nothing to mirror
    put(l, 'A', [rec({ at: '2026-07-24T10:00:00Z', tokens: { output: 1 } })]);
    l.markClean([fileKeyOf('A')]);
    put(l, 'A', [rec({ at: '2026-07-24T10:00:00Z', tokens: { output: 1 } })]);
    expect(l.stats().dirtyFiles).toBe(0);
    l.appendFile('A', { records: [], cursor: { ...CURSOR, size: 2, offset: 2 } });
    expect(l.stats().dirtyFiles).toBe(0);
    expect(l.file('A')!.cursor.offset).toBe(2);
    l.appendFile('A', { records: [rec({ at: '2026-07-24T11:00:00Z', tokens: { output: 2 } })], cursor: CURSOR });
    const [file] = l.dirtyFiles();
    expect(file!.buckets.map((b) => [b.hour, b.tokens.output])).toEqual([
      ['2026-07-24T10', 1],
      ['2026-07-24T11', 2],
    ]);
  });

  it('keepIfFewerTokens rejects a copy that bills less', () => {
    const l = new Ledger();
    put(l, 'codex:u', [rec({ source: 'codex', tokens: { output: 10 } })], 'codex', '/c/a.jsonl');
    l.markClean([fileKeyOf('codex:u')]);
    const smaller = { source: 'codex' as const, path: '/c/a.jsonl.zst', records: [rec({ source: 'codex', tokens: { output: 4 } })], cursor: CURSOR };
    expect(l.replaceFile('codex:u', smaller, true)).toBe(false);
    expect(l.file('codex:u')!.path).toBe('/c/a.jsonl');
    expect(l.stats().dirtyFiles).toBe(0);
    expect(l.replaceFile('codex:u', { ...smaller, records: [rec({ source: 'codex', tokens: { output: 10 } })] }, true)).toBe(true);
    expect(l.file('codex:u')!.path).toBe('/c/a.jsonl.zst');
    expect(l.stats().dirtyFiles).toBe(0); // same buckets
  });

  it('a dropped owner keeps its keys for 45 days', () => {
    const l = new Ledger();
    const now = Date.parse('2026-11-01T00:00:00Z');
    put(l, 'A', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    l.dropFile('A', now);
    expect(l.file('A')).toBeUndefined();
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(0);
    l.expireTombstones(now + TOMBSTONE_MS - 1);
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(0);
    l.expireTombstones(now + TOMBSTONE_MS);
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(10);
  });

  it('redacts the encoded project path and keeps unknown projects empty', () => {
    const l = new Ledger();
    l.useRedactMode(true);
    put(l, 'A', [rec({}), rec({ cwd: '' })]);
    const paths = l.dirtyFiles()[0]!.buckets.map((b) => b.projectPath).sort();
    expect(paths).toEqual(['', redactPath('-Users-x-repo')].sort());
  });

  it('a changed redaction mode drops every live entry', () => {
    const l = new Ledger();
    expect(l.useRedactMode(false)).toBe(false);
    put(l, 'A', [rec({ dedupeKey: 'k', tokens: { output: 1 } })]);
    expect(l.useRedactMode(false)).toBe(false);
    expect(l.useRedactMode(true)).toBe(true);
    expect(l.stats()).toEqual({ files: 0, buckets: 0, dirtyFiles: 0 });
    expect(l.ownsKey('A', 'k')).toBe(false);
  });

  it('persist round-trip', () => {
    const l = new Ledger();
    l.useRedactMode(false);
    put(l, 'A', [rec({ dedupeKey: 'k', tokens: { input: 5 } })]);
    l.replaceFile('codex:u', {
      source: 'codex',
      path: '/c/r.jsonl',
      records: [rec({ source: 'codex', tokens: { output: 2 } })],
      cursor: CURSOR,
      codexState: { ...initialCodexState(), sessionId: 'u' },
    });
    l.markClean([fileKeyOf('codex:u')]);
    put(l, 'D', [rec({ dedupeKey: 'kd', tokens: { input: 1 } })]);
    l.dropFile('D', 123);
    const path = join(dir, 'nested', 'ledger.json');
    l.save(path);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const back = Ledger.load(path);
    expect(back.dirtyFiles()).toEqual(l.dirtyFiles());
    expect(back.stats()).toEqual(l.stats());
    expect(back.file('A')).toEqual(l.file('A'));
    expect(back.file('codex:u')).toEqual(l.file('codex:u'));
    const again = join(dir, 'again.json');
    back.save(again);
    expect(readFileSync(again, 'utf8')).toBe(readFileSync(path, 'utf8'));
    expect(back.ownsKey('A', 'k')).toBe(true);
    put(back, 'B', [rec({ dedupeKey: 'kd', tokens: { input: 9 } })]); // still tombstoned
    expect(sum(back, 'input')).toBe(5);
    expect(back.useRedactMode(true)).toBe(true); // the mode was persisted
  });

  it('missing ledger loads empty', () => {
    expect(Ledger.load(join(dir, 'none.json')).stats()).toEqual({ files: 0, buckets: 0, dirtyFiles: 0 });
  });

  it('corrupt ledger', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const path = join(dir, 'ledger.json');
    writeFileSync(path, '{oops');
    const l = Ledger.load(path);
    expect(l.stats()).toEqual({ files: 0, buckets: 0, dirtyFiles: 0 });
    expect(existsSync(`${path}.bak`)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });

  describe('inconsistent ledgers are rebuilt', () => {
    const key = bucketKey({ source: 'claude', hour: 'h', sessionId: 's', model: 'm', speed: 'standard', projectPath: '' });
    const good = { source: 'claude', cursor: [10, 1, 10, ''], buckets: { [key]: [0, 0, 0, 0, 1, 0, 1] } };
    const cases: [string, unknown][] = [
      ['a short count array', { ...good, buckets: { [key]: [1] } }],
      ['an offset past the size', { ...good, cursor: [10, 1, 11, ''] }],
      ['a bucket of another source', { ...good, source: 'codex' }],
      ['a malformed codexState', { ...good, source: 'codex', buckets: {}, codexState: {} }],
      ['ownedKeys that are not whole hashes', { ...good, ownedKeys: 'AAAA' }],
      ['an unknown speed', { ...good, buckets: { [key.replace('standard', 'warp')]: [0, 0, 0, 0, 1, 0, 1] } }],
    ];
    it.each(cases)('%s', (_name, file) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const path = join(dir, 'ledger.json');
      writeFileSync(path, JSON.stringify({ version: 1, redact: false, files: { '/p/a.jsonl': good }, tombstones: {} }));
      expect(Ledger.load(path).stats().files).toBe(1); // the control case loads
      writeFileSync(path, JSON.stringify({ version: 1, redact: false, files: { '/p/a.jsonl': file }, tombstones: {} }));
      expect(Ledger.load(path).stats()).toEqual({ files: 0, buckets: 0, dirtyFiles: 0 });
      expect(existsSync(`${path}.bak`)).toBe(true);
    });
  });
});
