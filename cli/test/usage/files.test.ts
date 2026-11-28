import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claudeRoots,
  codexRolloutId,
  codexRoots,
  listLogFiles,
  readLines,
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
  it('defaults home to homedir()', () => {
    expect(claudeRoots({})).toEqual([
      join(homedir(), '.claude', 'projects'),
      join(homedir(), '.config', 'claude', 'projects'),
    ]);
    expect(codexRoots({})).toEqual([
      join(homedir(), '.codex', 'sessions'),
      join(homedir(), '.codex', 'archived_sessions'),
    ]);
  });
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

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'R25: reports directories that exist but cannot be listed, not missing ones',
    () => {
      const locked = join(dir, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'x.jsonl'), '');
      const failed: string[] = [];
      chmodSync(locked, 0o000);
      try {
        expect(listLogFiles([dir, join(dir, 'missing')], ['.jsonl'], failed)).toEqual([]);
      } finally {
        chmodSync(locked, 0o755);
      }
      expect(failed).toEqual([locked]);
    },
  );

  it('does not descend into a skipped directory name, at any depth', () => {
    mkdirSync(join(dir, 's', 'subagent-artifacts', 'deep'), { recursive: true });
    mkdirSync(join(dir, 'subagent-artifacts'));
    writeFileSync(join(dir, 's', 'keep.jsonl'), '');
    writeFileSync(join(dir, 's', 'subagent-artifacts', 'a.jsonl'), '');
    writeFileSync(join(dir, 's', 'subagent-artifacts', 'deep', 'b.jsonl'), '');
    writeFileSync(join(dir, 'subagent-artifacts', 'c.jsonl'), '');
    expect(listLogFiles([dir], ['.jsonl'], [], ['subagent-artifacts'])).toEqual([join(dir, 's', 'keep.jsonl')]);
  });

  it('lists nothing under a root that is itself inside a skipped directory', () => {
    const root = join(dir, 'subagent-artifacts', 'agent', 'sessions');
    mkdirSync(join(root, 'p'), { recursive: true });
    writeFileSync(join(root, 'p', 'a.jsonl'), '');
    writeFileSync(join(dir, 'keep.jsonl'), '');
    expect(listLogFiles([root, dir], ['.jsonl'], [], ['subagent-artifacts'])).toEqual([join(dir, 'keep.jsonl')]);
    expect(listLogFiles([root], ['.jsonl'])).toEqual([join(root, 'p', 'a.jsonl')]); // only when asked
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an unreadable skipped directory is not reported as failed; an unreadable kept one still is',
    () => {
      const skipped = join(dir, 's', 'subagent-artifacts');
      const kept = join(dir, 'other');
      mkdirSync(skipped, { recursive: true });
      mkdirSync(kept);
      const failed: string[] = [];
      chmodSync(skipped, 0o000);
      chmodSync(kept, 0o000);
      try {
        expect(listLogFiles([dir], ['.jsonl'], failed, ['subagent-artifacts'])).toEqual([]);
      } finally {
        chmodSync(skipped, 0o755);
        chmodSync(kept, 0o755);
      }
      expect(failed).toEqual([kept]);
    },
  );
});

describe('codexRolloutId', () => {
  it('extracts trailing uuid', () => {
    expect(
      codexRolloutId('/x/rollout-2026-11-27T16-35-54-01a22002-5936-7f32-ab01-f90e224ec255.jsonl.zst'),
    ).toBe('01a22002-5936-7f32-ab01-f90e224ec255');
    expect(codexRolloutId('/x/rollout-2026-11-27T16-35-54-01a22002-5936-7f32-ab01-f90e224ec255.jsonl')).toBe(
      '01a22002-5936-7f32-ab01-f90e224ec255',
    );
    expect(codexRolloutId('/x/01a22002-5936-7f32-ab01-f90e224ec255.jsonl')).toBe(
      '01a22002-5936-7f32-ab01-f90e224ec255',
    );
    expect(codexRolloutId('/x/01a22002-5936-7f32-ab01-f90e224ec255.jsonl.zst')).toBe(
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

  it('I5: a same-size correction past the head, with a newer mtime, is read whole', () => {
    const f = join(dir, 'a.jsonl');
    const line = (input: number) => `{"padding":"${'x'.repeat(80)}","input":${input}}\n`;
    writeFileSync(f, line(44));
    utimesSync(f, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    const r1 = readNewLines(f, null);
    if (r1.kind !== 'full') throw new Error();
    writeFileSync(f, line(88)); // same length, same first 64 bytes
    utimesSync(f, new Date(1_700_000_005_000), new Date(1_700_000_005_000));
    const r2 = readNewLines(f, r1.cursor);
    expect(r2.kind).toBe('full');
    if (r2.kind === 'full') expect(r2.lines).toEqual([line(88).trimEnd()]);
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

  const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;

  it.skipIf(!zstdCompress)('reads zstd whole', () => {
    const f = join(dir, 'a.jsonl.zst');
    writeFileSync(f, zstdCompress!(Buffer.from('{"a":1}\n{"b":2}\n{"c":')));
    const r = readNewLines(f, null);
    expect(r.kind).toBe('full');
    if (r.kind === 'full') expect(r.lines).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('skips .zst when zstd is unsupported', () => {
    const f = join(dir, 'a.jsonl.zst');
    writeFileSync(f, 'not really zstd');
    expect(readNewLines(f, null, null)).toEqual({ kind: 'skipped', reason: 'zstd-unsupported' });
  });

  it('detects same-size, same-mtime replacement via head', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, '{"a":1}\n');
    const t = new Date(1_700_000_000_000);
    utimesSync(f, t, t);
    const r1 = readNewLines(f, null);
    if (r1.kind !== 'full') throw new Error();
    writeFileSync(f, '{"z":9}\n');
    utimesSync(f, t, t);
    const r2 = readNewLines(f, r1.cursor);
    expect(r2.kind).toBe('full');
    if (r2.kind === 'full') expect(r2.lines).toEqual(['{"z":9}']);
  });

  it('reassembles a multi-byte character split across reads', () => {
    const f = join(dir, 'a.jsonl');
    const l1 = Buffer.from('{"a":"héllo"}\n');
    const l2 = Buffer.from('{"b":"日本"}\r\n');
    const cut = l2.indexOf(0xe6) + 1; // mid-character
    writeFileSync(f, Buffer.concat([l1, l2.subarray(0, cut)]));
    const r1 = readNewLines(f, null);
    if (r1.kind !== 'full') throw new Error();
    expect(r1.lines).toEqual(['{"a":"héllo"}']);
    expect(r1.cursor.offset).toBe(l1.length);
    appendFileSync(f, l2.subarray(cut));
    const r2 = readNewLines(f, r1.cursor);
    if (r2.kind !== 'append') throw new Error();
    expect(r2.lines).toEqual(['{"b":"日本"}']);
    expect(r2.cursor.offset).toBe(l1.length + l2.length);
  });

  it('skips on error instead of throwing', () => {
    const r = readNewLines(join(dir, 'nope.jsonl'), null);
    expect(r.kind).toBe('skipped');
    if (r.kind === 'skipped') expect(r.reason).toBe('error');
  });
});

describe('readLines (I7: chunked decoding)', () => {
  const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
  const collect = (path: string, prev: Parameters<typeof readLines>[1], o: Parameters<typeof readLines>[3]) => {
    const lines: string[] = [];
    const kinds: string[] = [];
    const r = readLines(path, prev, (kind) => {
      kinds.push(kind);
      return (line) => lines.push(line);
    }, o);
    return { r, lines, kinds };
  };
  const content = Buffer.concat([
    Buffer.from('{"a":"héllo"}\r\n'),
    Buffer.from(`{"long":"${'y'.repeat(50)}"}\n`),
    Buffer.from('\n'),
    Buffer.from('{"b":"日本"}\r\n'),
    Buffer.from('{"partial":'),
  ]);
  const expected = ['{"a":"héllo"}', `{"long":"${'y'.repeat(50)}"}`, '', '{"b":"日本"}'];

  it('splits lines across 3-byte chunks: multi-byte characters, CRLF and long lines', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, content);
    const { r, lines, kinds } = collect(f, null, { chunkBytes: 3 });
    expect(kinds).toEqual(['full']);
    expect(lines).toEqual(expected);
    if (r.kind !== 'full') throw new Error();
    expect(r.cursor.offset).toBe(content.length - '{"partial":'.length);
    appendFileSync(f, '1}\n');
    const next = collect(f, r.cursor, { chunkBytes: 3 });
    expect(next.kinds).toEqual(['append']);
    expect(next.lines).toEqual(['{"partial":1}']);
    if (next.r.kind !== 'append') throw new Error();
    expect(next.r.cursor.offset).toBe(content.length + 3);
  });

  it.skipIf(!zstdCompress)('splits decompressed input in chunks too', () => {
    const f = join(dir, 'a.jsonl.zst');
    writeFileSync(f, zstdCompress!(content));
    const { r, lines } = collect(f, null, { chunkBytes: 3 });
    expect(r.kind).toBe('full');
    expect(lines).toEqual(expected);
  });

  it('never decodes more than one line into a single string', () => {
    const f = join(dir, 'a.jsonl');
    const line = `{"n":"${'z'.repeat(100)}"}`;
    writeFileSync(f, `${line}\n`.repeat(200));
    const decode = vi.spyOn(Buffer.prototype, 'toString');
    const longest = () => Math.max(...decode.mock.contexts.map((b) => (b as Buffer).length));
    try {
      const whole = readNewLines(f, null);
      expect(whole.kind === 'full' && whole.lines).toHaveLength(200);
      expect(longest()).toBeLessThanOrEqual(line.length + 1);
      decode.mockClear();
      const { lines } = collect(f, null, {});
      expect(lines).toHaveLength(200);
      expect(longest()).toBeLessThanOrEqual(line.length + 1);
    } finally {
      decode.mockRestore();
    }
  });

  it('an append that may not be applied is read whole', () => {
    const f = join(dir, 'a.jsonl');
    writeFileSync(f, '{"a":1}\n');
    const first = collect(f, null, {});
    if (first.r.kind !== 'full') throw new Error();
    appendFileSync(f, '{"b":2}\n');
    const { kinds, lines } = collect(f, first.r.cursor, { appendable: false });
    expect(kinds).toEqual(['full']);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(collect(f, null, {}).r.kind).toBe('full');
  });
});
