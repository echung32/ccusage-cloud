import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redactPath } from '../../src/redact.js';
import { initialCodexState } from '../../src/usage/codex.js';
import type { FileCursor } from '../../src/usage/files.js';
import { bucketKey, COLD_MS, fileKeyOf, hourOf, Ledger, TOMBSTONE_MS } from '../../src/usage/ledger.js';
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

function put(l: Ledger, fileId: string, records: UsageRecord[], source: Source = 'claude', path = join('/p', `${fileId}.jsonl`)) {
  return l.replaceFile(fileId, { source, path, records, cursor: CURSOR });
}

/** Sums one channel over every live file's buckets. */
const sum = (l: Ledger, c: keyof TokenTotals = 'output') =>
  l.fileIds().reduce((n, id) => n + Object.values(l.file(id)!.buckets ?? {}).reduce((m, b) => m + b.tokens[c], 0), 0);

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
  it('keeps Claude key hashes unchanged and gives Pi keys their own hash domain', () => {
    const l = new Ledger();
    const key = 'pi:resp_1:1';
    put(l, 'C', [rec({ dedupeKey: key, tokens: { output: 7 } })]);
    put(l, 'P', [rec({ source: 'pi', dedupeKey: key, tokens: { output: 10 } })], 'pi');
    // The hash a Claude ledger saved before Pi existed: the first 8 bytes of sha256(key).
    const claudeHash = createHash('sha256').update(key).digest().subarray(0, 8).toString('base64');
    expect(l.file('C')!.ownedKeys).toBe(claudeHash);
    expect(l.file('P')!.ownedKeys).not.toBe(claudeHash);
    expect(sum(l)).toBe(17);
    expect(l.ownsKey('C', key)).toBe(true);
    expect(l.ownsKey('P', key, 'pi')).toBe(true);
    // A Pi file seen first is not out of order against a later Claude file holding the same string.
    const l2 = new Ledger();
    put(l2, 'P', [], 'pi');
    put(l2, 'C', [rec({ dedupeKey: key })]);
    expect(l2.laterOwners('P', [rec({ source: 'pi', dedupeKey: key })])).toEqual([]);
  });

  it('no Claude string, NUL included, hashes like a Pi key', () => {
    const key = 'pi:resp_1:1';
    for (const claudeKey of [`pi\0${key}`, `ÿpi\0${key}`, `\ud800pi\0${key}`]) {
      const l = new Ledger();
      put(l, 'C', [rec({ dedupeKey: claudeKey, tokens: { output: 7 } })]);
      put(l, 'P', [rec({ source: 'pi', dedupeKey: key, tokens: { output: 10 } })], 'pi');
      expect(sum(l)).toBe(17);
      expect(l.ownsKey('P', key, 'pi')).toBe(true);
    }
  });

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
    expect(l.replaceFile('codex:u', smaller, true).applied).toBe(false);
    expect(l.file('codex:u')!.path).toBe('/c/a.jsonl');
    expect(l.stats().dirtyFiles).toBe(0);
    // The baseline survives compaction.
    l.compactCold(Number.MAX_SAFE_INTEGER);
    expect(l.file('codex:u')!.buckets).toBeNull();
    expect(l.replaceFile('codex:u', smaller, true).applied).toBe(false);
    expect(l.replaceFile('codex:u', { ...smaller, records: [rec({ source: 'codex', tokens: { output: 10 } })] }, true).applied).toBe(true);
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
    // R46: once expired its keys are retired, not released, so the copy stays suppressed...
    l.expireTombstones(now + TOMBSTONE_MS);
    expect(l.rederivePending()).toBe(true);
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(0);
    // ...and a complete re-derive that finds k in a live file keeps it.
    l.beginRederive();
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    l.settleRederive(true);
    expect(l.rederivePending()).toBe(false);
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(0);
  });

  it('R46: a complete re-derive drops the retired keys no live file holds', () => {
    const l = new Ledger();
    put(l, 'A', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    l.dropFile('A', 0);
    l.expireTombstones(TOMBSTONE_MS);
    l.beginRederive();
    put(l, 'B', [rec({ dedupeKey: 'other', tokens: { output: 1 } })]);
    l.settleRederive(false); // incomplete: nothing is dropped
    expect(l.rederivePending()).toBe(true);
    put(l, 'C', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(1);
    l.beginRederive();
    put(l, 'B', [rec({ dedupeKey: 'other', tokens: { output: 1 } })]);
    l.settleRederive(true);
    put(l, 'D', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(11);
  });

  it('I2: re-derive state is per deduped source; settling one keeps the other pending with its retired keys', () => {
    const l = new Ledger();
    l.useRedactMode(false);
    const key = 'pi:resp_1:1';
    put(l, 'C', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    put(l, 'pi:P', [rec({ source: 'pi', dedupeKey: key, tokens: { output: 10 } })], 'pi');
    l.dropFile('C', 0);
    l.dropFile('pi:P', 0);
    l.expireTombstones(TOMBSTONE_MS); // both retired, each under its own source
    expect(l.rederivePending('claude')).toBe(true);
    expect(l.rederivePending('pi')).toBe(true);
    // A complete Pi pass where no live Pi file holds the key drops only Pi's retired key.
    l.beginRederive();
    l.settleRederive(true, 'pi');
    expect(l.rederivePending('pi')).toBe(false);
    expect(l.rederivePending('claude')).toBe(true);
    expect(l.rederivePending()).toBe(true);
    put(l, 'pi:Q', [rec({ source: 'pi', dedupeKey: key, tokens: { output: 10 } })], 'pi');
    put(l, 'D', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(10); // Pi's copy counts; Claude's stays suppressed by the retired C
    // Both survive a save and load.
    const path = join(dir, 'per-source.json');
    l.save(path);
    const back = Ledger.load(path);
    expect(back.rederivePending('claude')).toBe(true);
    expect(back.rederivePending('pi')).toBe(false);
    put(back, 'E', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(back.file('E')!.billed).toBe(0);
    back.markRederive('pi');
    back.beginRederive();
    back.settleRederive(true); // Claude's (the default source)
    expect(back.rederivePending('claude')).toBe(false);
    expect(back.rederivePending('pi')).toBe(true);
  });

  it('I2: a Pi tombstone and its retired keys keep their source across save and load', () => {
    const l = new Ledger();
    l.useRedactMode(false);
    const key = 'pi:resp_1:1';
    put(l, 'pi:P', [rec({ source: 'pi', dedupeKey: key, tokens: { output: 10 } })], 'pi');
    put(l, 'pi:R', [rec({ source: 'pi', dedupeKey: 'pi:resp_2:1', tokens: { output: 10 } })], 'pi');
    l.dropFile('pi:P', TOMBSTONE_MS);
    l.dropFile('pi:R', 0);
    l.expireTombstones(TOMBSTONE_MS); // R retires; P stays tombstoned
    const path = join(dir, 'pi-tomb.json');
    l.save(path);
    const back = Ledger.load(path);
    expect(back.rederivePending('pi')).toBe(true);
    expect(back.rederivePending('claude')).toBe(false);
    back.expireTombstones(3 * TOMBSTONE_MS); // P retires now, under Pi
    back.beginRederive();
    back.settleRederive(true, 'claude');
    expect(back.rederivePending('pi')).toBe(true);
    put(back, 'pi:Q', [rec({ source: 'pi', dedupeKey: key, tokens: { output: 10 } }), rec({ source: 'pi', dedupeKey: 'pi:resp_2:1', tokens: { output: 1 } })], 'pi');
    expect(sum(back)).toBe(0); // a Claude pass never touches Pi's retired keys
    back.save(path);
    expect(readFileSync(path, 'utf8')).toContain('"pi"');
  });

  it('I2: a ledger saved before per-source state loads it as Claude', () => {
    const acked = '0123456789abcdef';
    const keys = Buffer.from(createHash('sha256').update('k').digest().subarray(0, 8)).toString('base64');
    const path = join(dir, 'old.json');
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        redact: false,
        nextSeq: 2,
        dirs: [],
        files: {},
        tombstones: { '/p/t.jsonl': [0, keys, acked, 0] },
        retired: { '/p/r.jsonl': keys },
        rederive: 1,
      }),
    );
    const l = Ledger.load(path);
    expect(existsSync(`${path}.bak`)).toBe(false);
    expect(l.rederivePending('claude')).toBe(true);
    expect(l.rederivePending('pi')).toBe(false);
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(0);
    l.expireTombstones(TOMBSTONE_MS);
    l.beginRederive();
    l.settleRederive(true, 'pi'); // not Claude's: the old keys stay
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(0);
    l.beginRederive();
    l.settleRederive(true, 'claude');
    put(l, 'B', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    expect(sum(l)).toBe(10);
  });

  it('R46: an ownerless or Codex tombstone just expires', () => {
    const l = new Ledger();
    l.replaceFile('/p/a.jsonl', { source: 'claude', path: '/p/a.jsonl', records: [], cursor: CURSOR });
    l.replaceFile('codex:u', { source: 'codex', path: '/c/r.jsonl', records: [], cursor: CURSOR });
    l.dropFile('/p/a.jsonl', 0);
    l.dropFile('codex:u', 0);
    l.expireTombstones(TOMBSTONE_MS);
    expect(l.rederivePending()).toBe(false);
  });

  it('redacts the encoded project path and keeps unknown projects empty', () => {
    const l = new Ledger();
    l.useRedactMode(true);
    put(l, 'A', [rec({}), rec({ cwd: '' })]);
    const paths = l.dirtyFiles()[0]!.buckets.map((b) => b.projectPath).sort();
    expect(paths).toEqual(['', redactPath('-Users-x-repo')].sort());
  });

  it('R21: redaction is a view over raw buckets, so toggling is idempotent', () => {
    const l = new Ledger();
    expect(l.useRedactMode(false)).toBe(false);
    put(l, 'A', [rec({ dedupeKey: 'k', tokens: { output: 1 } }), rec({ cwd: '', tokens: { output: 2 } })]);
    l.markClean([fileKeyOf('A')]);
    const plain = ['', '-Users-x-repo'];
    const hashed = ['', redactPath('-Users-x-repo')].sort();
    const paths = () => l.dirtyFiles()[0]?.buckets.map((b) => b.projectPath).sort();
    expect(l.useRedactMode(true)).toBe(true);
    expect(l.file('A')!.needsFullRead).toBe(false); // live entries need no re-read
    expect(paths()).toEqual(hashed);
    expect(l.useRedactMode(false)).toBe(true);
    expect(l.isDirty('A')).toBe(false); // back to what the server acknowledged
    expect(l.useRedactMode(true)).toBe(true);
    expect(paths()).toEqual(hashed); // hashed once, not twice
    expect(Object.keys(l.file('A')!.buckets!).map((k) => JSON.parse(k)[5]).sort()).toEqual(plain);
    // A compacted entry has no buckets to show, so a mode change flags it for a whole-file read.
    l.markClean([fileKeyOf('A')]);
    l.compactCold(Number.MAX_SAFE_INTEGER);
    l.useRedactMode(false);
    expect(l.file('A')!.needsFullRead).toBe(true);
  });

  it('R18: a revived file keeps its seq and acknowledged hash, so an empty restore is dirty', () => {
    const l = new Ledger();
    put(l, 'Z', []);
    put(l, 'A', [rec({ dedupeKey: 'k', tokens: { output: 10 } })]);
    l.markClean([fileKeyOf('A')]);
    l.dropFile('A', 0);
    l.discover('A', 'claude', '/p/A.jsonl');
    expect(l.seqOf('A')).toBe(1);
    expect(l.isDirty('A')).toBe(false); // not read yet: nothing to upload
    expect(l.ownsKey('A', 'k')).toBe(true);
    const result = put(l, 'A', []);
    expect(result.released).toBe(true);
    expect(l.dirtyFiles()).toEqual([{ fileKey: fileKeyOf('A'), source: 'claude', buckets: [] }]);
  });

  it('R22: times before 1970 are bucketed; only years outside 0000–9999 are malformed', () => {
    const l = new Ledger();
    const result = put(l, 'A', [
      rec({ at: '1969-12-31T23:59:59.999Z', tokens: { output: 1 } }),
      rec({ at: '0000-01-01T00:00:00.000Z', tokens: { output: 2 } }),
      { ...rec({ tokens: { output: 4 } }), timestampMs: Date.parse('0000-01-01T00:00:00.000Z') - 1 },
    ]);
    expect(result.malformed).toBe(1);
    expect(sum(l)).toBe(3);
    expect(l.dirtyFiles()[0]!.buckets.map((b) => b.hour).sort()).toEqual(['0000-01-01T00', '1969-12-31T23']);
  });

  it('R12: dirty is the current set against the acknowledged one', () => {
    const l = new Ledger();
    put(l, 'A', []);
    expect(l.isDirty('A')).toBe(false); // nothing to mirror yet
    put(l, 'A', [rec({ tokens: { output: 1 } })]);
    expect(l.isDirty('A')).toBe(true);
    l.markClean([fileKeyOf('A')]);
    expect(l.isDirty('A')).toBe(false);
    put(l, 'A', []);
    expect(l.dirtyFiles()).toEqual([{ fileKey: fileKeyOf('A'), source: 'claude', buckets: [] }]);
    put(l, 'A', [rec({ tokens: { output: 1 } })]); // back to the acknowledged set
    expect(l.isDirty('A')).toBe(false);
  });

  it('R13: files keep their first-sight order', () => {
    const l = new Ledger();
    put(l, 'B', []);
    put(l, 'A', []);
    put(l, 'B', [rec({ tokens: { output: 1 } })]);
    expect([l.seqOf('B'), l.seqOf('A'), l.seqOf('new')]).toEqual([0, 1, Number.POSITIVE_INFINITY]);
  });

  it('R16: compacts only acknowledged, unflagged files untouched for 7 days', () => {
    const l = new Ledger();
    const mtimeMs = Date.parse('2026-07-24T00:00:00Z');
    const cursor = { ...CURSOR, mtimeMs };
    l.replaceFile('A', { source: 'claude', path: '/p/A.jsonl', records: [rec({ dedupeKey: 'k', tokens: { output: 1 } })], cursor });
    l.replaceFile('B', { source: 'claude', path: '/p/B.jsonl', records: [rec({ tokens: { output: 1 } })], cursor });
    l.markClean([fileKeyOf('A')]);
    expect(l.compactCold(mtimeMs + COLD_MS - 1)).toBe(0);
    expect(l.compactCold(mtimeMs + COLD_MS)).toBe(1); // B is still dirty
    expect(l.file('A')!.buckets).toBeNull();
    expect(l.file('A')!.billed).toBe(1);
    expect(l.ownsKey('A', 'k')).toBe(true);
    expect(() => l.appendFile('A', { records: [], cursor })).toThrow();
    expect(l.stats()).toEqual({ files: 2, buckets: 1, dirtyFiles: 1 });
  });

  it('I2: a record whose time cannot be bucketed is skipped and counted', () => {
    const l = new Ledger();
    const bad = { ...rec({ tokens: { output: 5 } }), timestampMs: 1e20 };
    const late = rec({ at: '+010000-01-01T00:00:00Z', tokens: { output: 5 } });
    expect(l.replaceFile('A', { source: 'claude', path: '/p/A.jsonl', records: [bad, late, rec({ tokens: { output: 1 } })], cursor: CURSOR }).malformed).toBe(2);
    expect(sum(l)).toBe(1);
  });

  it.each([
    ['.jsonl.zst', 'archived'],
    ['.jsonl', 'dated'],
  ])('R16/R17 size: 3 years of cold Codex %s rollouts stay under 3 MB', (ext, layout) => {
    const l = new Ledger();
    l.useRedactMode(false);
    const start = Date.parse('2026-01-01T00:00:00Z');
    for (let day = 0; day < 3 * 365; day++) {
      for (let n = 0; n < 10; n++) {
        const at = start + day * 86_400_000 + n * 3_600_000;
        const uuid = `0199a1b2-c3d4-7e5f-8a9b-${String(day * 10 + n).padStart(12, '0')}`;
        const iso = new Date(at).toISOString();
        const stamp = iso.slice(0, 19).replace(/:/g, '-');
        const id = `codex:${uuid}`;
        const base = '/Users/someone/.codex';
        const folder = layout === 'archived'
          ? join(base, 'archived_sessions')
          : join(base, 'sessions', iso.slice(0, 4), iso.slice(5, 7), iso.slice(8, 10));
        const path = join(folder, `rollout-${stamp}-${uuid}${ext}`);
        l.replaceFile(id, {
          source: 'codex',
          path,
          records: [rec({ at: iso, source: 'codex', sessionId: uuid, model: 'gpt-6.2-sol', cwd: '/Users/someone/work/repo', tokens: { input: 52_000, cacheRead: 410_000, output: 3_100, reasoning: 900 } })],
          cursor: { size: 48_213, mtimeMs: at + 0.123, offset: 48_213, head: ext === '.jsonl' ? '0123456789abcdef' : '' },
          codexState: ext === '.jsonl' ? initialCodexState() : undefined,
        });
        l.markClean([fileKeyOf(id)]);
      }
    }
    expect(l.compactCold(start + 4 * 365 * 86_400_000)).toBe(10_950);
    const path = join(dir, 'ledger.json');
    l.save(path);
    const bytes = statSync(path).size;
    expect(bytes).toBeLessThan(3_000_000);
    expect(Ledger.load(path).stats()).toEqual({ files: 10_950, buckets: 0, dirtyFiles: 0 });
  });

  it('persist round-trip', () => {
    const l = new Ledger();
    l.useRedactMode(false);
    put(l, 'A', [rec({ dedupeKey: 'k', tokens: { input: 5 } })]);
    l.replaceFile('codex:u', {
      source: 'codex',
      path: join('/c', 'r.jsonl'),
      records: [rec({ source: 'codex', tokens: { output: 2 } })],
      cursor: CURSOR,
      codexState: { ...initialCodexState(), sessionId: 'u' },
    });
    l.markClean([fileKeyOf('codex:u')]);
    expect(l.replaceFile('codex:u', { source: 'codex', path: join('/c', 'r.jsonl.zst'), records: [], cursor: CURSOR }, true).applied).toBe(false);
    expect(l.file('codex:u')!.preferPath).toBe(join('/c', 'r.jsonl'));
    put(l, 'D', [rec({ dedupeKey: 'kd', tokens: { input: 1 } })]);
    l.dropFile('D', 123);
    l.replaceFile('C', { source: 'claude', path: join('/p', 'C.jsonl'), records: [rec({ dedupeKey: 'kc', tokens: { output: 3 } })], cursor: { ...CURSOR, mtimeMs: 0 } });
    l.markClean([fileKeyOf('C')]);
    l.compactCold(COLD_MS);
    l.markNeedsFullRead('C');
    l.markRederive();
    put(l, 'R', [rec({ dedupeKey: 'kr', tokens: { input: 2 } })]);
    l.dropFile('R', 0);
    l.expireTombstones(TOMBSTONE_MS); // R is retired
    expect(l.file('C')!.buckets).toBeNull();
    const path = join(dir, 'nested', 'ledger.json');
    l.save(path);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    const back = Ledger.load(path);
    expect(back.dirtyFiles()).toEqual(l.dirtyFiles());
    expect(back.stats()).toEqual(l.stats());
    expect(back.file('A')).toEqual(l.file('A'));
    expect(back.file('codex:u')).toEqual(l.file('codex:u'));
    expect(back.file('C')).toEqual(l.file('C'));
    expect(back.seqOf('C')).toBe(l.seqOf('C'));
    expect(back.ownsKey('C', 'kc')).toBe(true);
    expect(back.rederivePending()).toBe(true);
    const again = join(dir, 'again.json');
    back.save(again);
    expect(readFileSync(again, 'utf8')).toBe(readFileSync(path, 'utf8'));
    put(back, 'S', [rec({ dedupeKey: 'kr', tokens: { input: 7 } })]); // still suppressed by the retired R
    expect(back.file('S')!.billed).toBe(0);
    expect(back.ownsKey('A', 'k')).toBe(true);
    put(back, 'B', [rec({ dedupeKey: 'kd', tokens: { input: 9 } })]); // still tombstoned
    expect(sum(back, 'input')).toBe(5);
    expect(back.useRedactMode(true)).toBe(true); // the mode was persisted
  });

  it('I1: an OpenCode fork cutoff persists, live and compacted', () => {
    // Native, as the scan stores it: the ledger rebuilds paths with join, so a POSIX literal
    // would come back with backslashes on Windows.
    const DB_PATH = join('/o', 'opencode.db');
    const l = new Ledger();
    l.useRedactMode(false);
    const fork = { boundary: '{"type":"through","messageID":"msg_p1"}', cutoff: 1 };
    const read = (id: string, mtimeMs: number) =>
      l.replaceFile(id, {
        source: 'opencode',
        path: DB_PATH,
        records: [rec({ source: 'opencode', sessionId: id, tokens: { output: 3 } })],
        cursor: { ...CURSOR, mtimeMs },
        opencodeFork: fork,
      });
    read('opencode:ses_live', Number.MAX_SAFE_INTEGER);
    read('opencode:ses_cold', 0);
    read('opencode:ses_cold_pending', 0);
    l.markClean([fileKeyOf('opencode:ses_live'), fileKeyOf('opencode:ses_cold'), fileKeyOf('opencode:ses_cold_pending')]);
    expect(l.compactCold(COLD_MS)).toBe(2);
    l.markPending([fileKeyOf('opencode:ses_cold_pending')]);
    for (const id of ['opencode:ses_live', 'opencode:ses_cold', 'opencode:ses_cold_pending']) {
      expect(l.file(id)!.opencodeFork).toEqual(fork);
    }
    const path = join(dir, 'fork.json');
    l.save(path);
    const back = Ledger.load(path);
    for (const id of l.fileIds()) expect(back.file(id)).toEqual(l.file(id));
    // A read without one clears it.
    back.replaceFile('opencode:ses_live', { source: 'opencode', path: DB_PATH, records: [], cursor: CURSOR });
    expect(back.file('opencode:ses_live')!.opencodeFork).toBeUndefined();
  });

  it('pending keeps a file dirty until markClean, across reads and save/load (R27)', () => {
    const l = new Ledger();
    l.useRedactMode(false);
    put(l, 'A', [rec({ tokens: { output: 1 } })]);
    put(l, 'E', []);
    l.replaceFile('C', { source: 'claude', path: '/p/C.jsonl', records: [rec({ tokens: { output: 3 } })], cursor: { ...CURSOR, mtimeMs: 0 } });
    l.markClean([fileKeyOf('A'), fileKeyOf('E'), fileKeyOf('C')]);
    expect(l.compactCold(COLD_MS + 1)).toBe(3);
    put(l, 'A', [rec({ tokens: { output: 1 } })]);
    l.markClean([fileKeyOf('A')]);
    expect(l.stats().dirtyFiles).toBe(0);

    // Marked before its first segment is sent; a whole-file read that empties it keeps it pending.
    l.markPending([fileKeyOf('A')]);
    expect(l.dirtyFiles().map((f) => f.fileKey)).toEqual([fileKeyOf('A')]);
    put(l, 'A', []);
    expect(l.dirtyFiles()).toEqual([{ fileKey: fileKeyOf('A'), source: 'claude', buckets: [] }]);
    expect(l.compactCold(Number.MAX_SAFE_INTEGER)).toBe(0); // a pending file is never compacted
    const path = join(dir, 'pending.json');
    l.save(path);
    const back = Ledger.load(path);
    expect(back.dirtyFiles()).toEqual(l.dirtyFiles());
    back.markClean([fileKeyOf('A')]);
    expect(back.stats().dirtyFiles).toBe(0);

    // --rescan: every entry, compacted or empty, is re-read whole and re-uploaded.
    back.markAllForRescan();
    for (const id of ['A', 'E', 'C']) expect(back.file(id)!.needsFullRead).toBe(true);
    // Compacted entries count as pending (status) but have nothing to send until re-read (R29).
    expect(back.stats().dirtyFiles).toBe(3);
    expect(back.dirtyFiles().map((f) => f.fileKey)).toEqual([fileKeyOf('A')]);
    back.save(path);
    const again = Ledger.load(path);
    expect(again.file('C')).toEqual(back.file('C'));
    put(again, 'C', [rec({ tokens: { output: 3 } })]);
    put(again, 'E', []);
    expect(again.dirtyFiles().map((f) => f.fileKey).sort()).toEqual([fileKeyOf('A'), fileKeyOf('C'), fileKeyOf('E')].sort());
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
    const acked = '0123456789abcdef';
    const good = { source: 'claude', path: 0, seq: 0, cursor: [10, 1, 10, ''], acked, buckets: { [key]: [0, 0, 0, 0, 1, 0, 1] } };
    const codexGood = { ...good, source: 'codex', buckets: {}, codexState: initialCodexState() };
    const piGood = { ...good, source: 'pi', buckets: { [key.replace('claude', 'pi')]: [0, 0, 0, 0, 1, 0, 1] } };
    const pending = { timestampMs: 1e20, model: 'm', speed: 'standard', usage: { input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 2 } };
    const compact = ['claude', 0, 0, 10, 1, 10, '', acked, 5, '', 0, null];
    const ledger = (files: unknown, extra: object = {}) =>
      JSON.stringify({ version: 1, redact: false, nextSeq: 1, dirs: [], files: { '/p/a.jsonl': files }, tombstones: {}, ...extra });
    const cases: [string, string][] = [
      ['a short count array', ledger({ ...good, buckets: { [key]: [1] } })],
      ['an offset past the size', ledger({ ...good, cursor: [10, 1, 11, ''] })],
      ['a bucket of another source', ledger({ ...good, source: 'codex' })],
      ['a malformed codexState', ledger({ ...codexGood, codexState: {} })],
      ['C5: buckets that are an array', ledger({ ...good, buckets: [] })],
      ['I2: a codexState time outside the Date range', ledger({ ...codexGood, codexState: { ...initialCodexState(), unreportedRequests: [pending] } })],
      ['ownedKeys that are not whole hashes', ledger({ ...good, ownedKeys: 'AAAA' })],
      ['an unknown speed', ledger({ ...good, buckets: { [key.replace('standard', 'warp')]: [0, 0, 0, 0, 1, 0, 1] } })],
      ['a seq at or past nextSeq', ledger({ ...good, seq: 1 })],
      ['a path into a missing dir', ledger({ ...good, path: [3, 'a.jsonl'] })],
      ['a short compact tuple', ledger(compact.slice(0, 10))],
      ['I1: an unknown redaction mode with files', ledger(good, { redact: null })],
      ['R22: an unknown redaction mode with only a tombstone', JSON.stringify({ version: 1, redact: null, nextSeq: 1, dirs: [], files: {}, tombstones: { '/p/t.jsonl': [0, '', acked, 0] } })],
      ['R17: a base64 cursor head', ledger({ ...good, cursor: [10, 1, 10, 'eyJ0eXBlIjoiYXNzaXN0YW50In0='] })],
      ['a tombstone without its seq', JSON.stringify({ version: 1, redact: false, nextSeq: 1, dirs: [], files: {}, tombstones: { '/p/t.jsonl': [0, ''] } })],
      ['preferPath on a claude entry', ledger({ ...good, preferPath: 0 })],
      ['ownedKeys on a codex entry', ledger({ ...codexGood, ownedKeys: 'AAAAAAAAAAA=' })],
      ['R47: a re-derive flag that is not 1', ledger(good, { rederive: [['/p']] })],
      ['R46: retired keys that are not whole hashes', ledger(good, { retired: { '/p/r.jsonl': 'AAAA' } })],
      ['R46: empty retired keys', ledger(good, { retired: { '/p/r.jsonl': '' } })],
      ['R46: a retired id that is also a live file', ledger(good, { retired: { '/p/a.jsonl': 'AAAAAAAAAAA=' } })],
      ['I1: a fork cutoff on a claude entry', ledger({ ...good, opencodeFork: ['b', 1] })],
      ['I1: a malformed fork cutoff', ledger({ ...good, source: 'opencode', buckets: {}, opencodeFork: ['b', 1.5] })],
      ['I1: a fork cutoff without its boundary', ledger({ ...good, source: 'opencode', buckets: {}, opencodeFork: [1] })],
      ['I1: a compact fork cutoff on a claude entry', ledger([...compact, 0, ['b', 1]])],
      ['I1: a compact fork cutoff with a bad pending flag', ledger(['opencode', ...compact.slice(1), 2, ['b', 1]])],
      ['I2: a re-derive list with a source that is not deduped', ledger(good, { rederive: ['codex'] })],
      ['I2: an empty re-derive list', ledger(good, { rederive: [] })],
      ['I2: a re-derive list with a repeated source', ledger(good, { rederive: ['pi', 'pi'] })],
      ['I2: a tombstone of an unknown source', JSON.stringify({ version: 1, redact: false, nextSeq: 1, dirs: [], files: {}, tombstones: { '/p/t.jsonl': [0, '', acked, 0, 'warp'] } })],
      ['I2: retired keys of an unknown source', ledger(good, { retired: { '/p/r.jsonl': ['warp', 'AAAAAAAAAAA='] } })],
      ['I2: retired keys of a source that is not deduped', ledger(good, { retired: { '/p/r.jsonl': ['codex', 'AAAAAAAAAAA='] } })],
      ['R46: retired keys under an unknown redaction mode', JSON.stringify({ version: 1, redact: null, nextSeq: 0, dirs: [], files: {}, tombstones: {}, retired: { '/p/r.jsonl': 'AAAAAAAAAAA=' } })],
    ];
    it.each([
      ['a live claude entry', ledger(good)],
      ['a live codex entry', ledger(codexGood)],
      ['a compact entry', ledger(compact)],
      ['a live pi entry', ledger(piGood)],
      ['a live pi entry that owns keys', ledger({ ...piGood, ownedKeys: 'AAAAAAAAAAA=' })],
      ['a live opencode entry', ledger({ ...piGood, source: 'opencode', buckets: { [key.replace('claude', 'opencode')]: [0, 0, 0, 0, 1, 0, 1] } })],
      ['I2: an old re-derive flag', ledger(good, { rederive: 1 })],
      ['I2: a per-source re-derive list', ledger(good, { rederive: ['claude', 'pi'] })],
      ['I2: Pi retired keys and a Pi tombstone', ledger(good, { retired: { 'pi:/p/r.jsonl': ['pi', 'AAAAAAAAAAA='] }, tombstones: { 'pi:/p/t.jsonl': [0, '', acked, 0, 'pi'] } })],
      ['I1: a live opencode entry with a fork cutoff', ledger({ ...good, source: 'opencode', buckets: {}, opencodeFork: ['b', 1] })],
      ['I1: a compact opencode entry with a fork cutoff', ledger(['opencode', ...compact.slice(1), 1, ['b', 1]])],
    ])('control: %s loads', (_name, text) => {
      const path = join(dir, 'ledger.json');
      writeFileSync(path, text);
      expect(Ledger.load(path).stats().files).toBe(1);
      expect(existsSync(`${path}.bak`)).toBe(false);
    });
    it.each(cases)('%s', (_name, text) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const path = join(dir, 'ledger.json');
      writeFileSync(path, text);
      expect(Ledger.load(path).stats()).toEqual({ files: 0, buckets: 0, dirtyFiles: 0 });
      expect(existsSync(`${path}.bak`)).toBe(true);
    });
  });
});
