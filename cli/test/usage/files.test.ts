import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claudeRoots,
  codexRolloutId,
  codexRoots,
  listLogFiles,
  readNewLines,
} from '../../src/usage/files.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'usage-files-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('roots', () => {
  it('claudeRoots default', () => {
    expect(claudeRoots({}, '/h')).toEqual([
      join('/h', '.claude', 'projects'),
      join('/h', '.config', 'claude', 'projects'),
    ]);
  });
  it('CLAUDE_CONFIG_DIR', () => {
    expect(claudeRoots({ CLAUDE_CONFIG_DIR: '/a, /b' }, '/h')).toEqual([
      join('/a', 'projects'),
      join('/b', 'projects'),
    ]);
  });
  it('codexRoots honors CODEX_HOME', () => {
    expect(codexRoots({ CODEX_HOME: '/c' }, '/h')).toEqual([
      join('/c', 'sessions'),
      join('/c', 'archived_sessions'),
    ]);
    expect(codexRoots({}, '/h')[0]).toBe(join('/h', '.codex', 'sessions'));
  });
});

describe('listLogFiles', () => {
  it('finds files recursively, ignoring other extensions and missing roots', () => {
    const p = join(dir, 'p');
    mkdirSync(join(p, 's', 'subagents'), { recursive: true });
    mkdirSync(join(dir, 'memory'));
    writeFileSync(join(p, 'x.jsonl'), '');
    writeFileSync(join(p, 's', 'subagents', 'y.jsonl'), '');
    writeFileSync(join(dir, 'memory', 'z.md'), '');
    const files = listLogFiles([dir, join(dir, 'missing')], ['.jsonl']);
    expect(files).toEqual([join(p, 's', 'subagents', 'y.jsonl'), join(p, 'x.jsonl')].sort());
  });
});

describe('codexRolloutId', () => {
  it('extracts trailing uuid', () => {
    expect(
      codexRolloutId('/x/rollout-2026-11-27T16-35-54-01a22002-5936-7f32-ab01-f90e224ec255.jsonl.zst'),
    ).toBe('01a22002-5936-7f32-ab01-f90e224ec255');
    expect(codexRolloutId('/x/rollout-2026-11-27T16-35-54-01a22002-5936-7f32-ab01-f90e224ec255.jsonl')).toBe(
      '01a22002-5936-7f32-ab01-f90e224ec255',
    );
    expect(codexRolloutId('/x/notes.jsonl')).toBeNull();
  });
});

describe('readNewLines', () => {
  it('handles a partial last line then appends', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, '{"a":1}\n{"b":');
    const r1 = readNewLines(f, null);
    expect(r1.kind).toBe('full');
    if (r1.kind !== 'full') throw new Error();
    expect(r1.lines).toEqual(['{"a":1}']);
    expect(r1.cursor.offset).toBe('{"a":1}'.length + 1);
    appendFileSync(f, '2}\n');
    const r2 = readNewLines(f, r1.cursor);
    expect(r2.kind).toBe('append');
    if (r2.kind !== 'append') throw new Error();
    expect(r2.lines).toEqual(['{"b":2}']);
  });

  it('strips CRLF', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, '{"a":1}\r\n');
    const r = readNewLines(f, null);
    expect(r.kind === 'full' && r.lines).toEqual(['{"a":1}']);
  });

  it('returns unchanged for same size and mtime', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, '{"a":1}\n');
    const r1 = readNewLines(f, null);
    if (r1.kind !== 'full') throw new Error();
    expect(readNewLines(f, r1.cursor)).toEqual({ kind: 'unchanged' });
  });

  it('returns full when replaced with different content of same size', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, '{"a":1}\n');
    const r1 = readNewLines(f, null);
    if (r1.kind !== 'full') throw new Error();
    writeFileSync(f, '{"z":9}\n');
    const t = new Date(Date.now() + 5000);
    utimesSync(f, t, t);
    const r2 = readNewLines(f, r1.cursor);
    expect(r2.kind).toBe('full');
    if (r2.kind === 'full') expect(r2.lines).toEqual(['{"z":9}']);
  });

  it('returns full when truncated', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, '{"a":1}\n{"a":2}\n');
    const r1 = readNewLines(f, null);
    if (r1.kind !== 'full') throw new Error();
    writeFileSync(f, '{"a":1}\n');
    const r2 = readNewLines(f, r1.cursor);
    expect(r2.kind).toBe('full');
  });

  it('reads zstd whole and skips when unsupported', () => {
    const f = join(dir, 'a.jsonl.zst');
    writeFileSync(f, zstdCompressSync(Buffer.from('{"a":1}\n{"b":2}\n{"c":')));
    const r = readNewLines(f, null);
    expect(r.kind).toBe('full');
    if (r.kind === 'full') expect(r.lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(readNewLines(f, null, null)).toEqual({ kind: 'skipped', reason: 'zstd-unsupported' });
  });

  it('skips on error instead of throwing', () => {
    const r = readNewLines(join(dir, 'nope.jsonl'), null);
    expect(r.kind).toBe('skipped');
    if (r.kind === 'skipped') expect(r.reason).toBe('error');
  });
});
