import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bucketKey, Ledger } from '../../src/usage/ledger.js';
import { scanAll, type ScanOptions } from '../../src/usage/scan.js';
import type { UsageBucket } from '../../src/usage/types.js';

const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;

let home: string;
let logs: string[];
let opts: ScanOptions;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'usage-scan-'));
  logs = [];
  opts = { env: {}, home, redact: false, log: (m) => logs.push(m) };
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const claudeLine = (id: string, output: number, at = '2026-07-24T10:05:00.000Z') =>
  JSON.stringify({
    type: 'assistant',
    timestamp: at,
    sessionId: 'sess-1',
    cwd: '/Users/x/repo',
    requestId: `req-${id}`,
    message: { id: `msg-${id}`, model: 'claude-x', usage: { input_tokens: 1, output_tokens: output } },
  });

const UUID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const STEM = `rollout-2026-07-24T10-00-00-${UUID}`;
const codexUsage = (input: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0,
  total_tokens: input + output,
});
const codexLines = (turns: number) => {
  const lines = [
    JSON.stringify({ timestamp: '2026-07-24T10:00:00.000Z', type: 'session_meta', payload: { id: UUID, cwd: '/w/repo' } }),
    JSON.stringify({ timestamp: '2026-07-24T10:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-x' } }),
  ];
  for (let i = 1; i <= turns; i++) {
    lines.push(
      JSON.stringify({
        timestamp: `2026-07-24T10:0${i}:00.000Z`,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: codexUsage(100, 10), total_token_usage: codexUsage(100 * i, 10 * i) },
        },
      }),
    );
  }
  return `${lines.join('\n')}\n`;
};

const totals = (l: Ledger) => {
  const buckets: UsageBucket[] = [...l.dirtyBuckets()];
  return buckets.reduce(
    (acc, b) => ({ input: acc.input + b.tokens.input, output: acc.output + b.tokens.output, requests: acc.requests + b.requests }),
    { input: 0, output: 0, requests: 0 },
  );
};

describe('scanAll', () => {
  it('mid-write (Review Focus 1)', () => {
    const dir = join(home, '.claude', 'projects', '-Users-x-repo');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'sess-1.jsonl');
    const third = claudeLine('c', 300);
    writeFileSync(f, `${claudeLine('a', 1)}\n${claudeLine('b', 20)}\n${third.slice(0, 30)}`);
    const l = new Ledger();
    expect(scanAll(l, opts)).toEqual({ filesRead: 1, filesSkipped: 0, zstdSkipped: 0 });
    expect(totals(l)).toEqual({ input: 2, output: 21, requests: 2 });
    appendFileSync(f, `${third.slice(30)}\n`);
    scanAll(l, opts);
    expect(totals(l)).toEqual({ input: 3, output: 321, requests: 3 });
    expect(scanAll(l, opts).filesRead).toBe(0); // unchanged
    expect(totals(l)).toEqual({ input: 3, output: 321, requests: 3 });
    expect(l.dirtyBuckets()[0]!.legacyIds).toEqual(['sess-1']);
  });

  it('a deleted file is never reset', () => {
    const dir = join(home, '.claude', 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'sess-1.jsonl');
    writeFileSync(f, `${claudeLine('a', 5)}\n`);
    const l = new Ledger();
    scanAll(l, opts);
    const before = l.dirtyBuckets();
    l.markClean(before.map(bucketKey));
    const entry = structuredClone(l.file(f));
    unlinkSync(f);
    expect(scanAll(l, opts)).toEqual({ filesRead: 0, filesSkipped: 0, zstdSkipped: 0 });
    expect(l.stats()).toEqual({ files: 1, buckets: 1, dirty: 0 });
    expect(l.file(f)).toEqual(entry);
    expect(entry!.contributions[bucketKey(before[0]!)]).toMatchObject({ output: 5, requests: 1 });
  });

  it('a rewritten Claude file is reset and re-read', () => {
    const dir = join(home, '.claude', 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'sess-1.jsonl');
    writeFileSync(f, `${claudeLine('a', 5)}\n${claudeLine('b', 5)}\n`);
    const l = new Ledger();
    scanAll(l, opts);
    writeFileSync(f, `${claudeLine('z', 7)}\n`);
    scanAll(l, opts);
    expect(totals(l)).toEqual({ input: 1, output: 7, requests: 1 });
  });

  it('codex append restores parser state', () => {
    const dir = join(home, '.codex', 'sessions', '2026', '07', '24');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `${STEM}.jsonl`);
    const all = codexLines(3).split('\n');
    writeFileSync(f, `${all.slice(0, 4).join('\n')}\n`); // meta, context, 2 turns
    const l = new Ledger();
    scanAll(l, opts);
    expect(totals(l)).toEqual({ input: 200, output: 20, requests: 2 });
    expect(l.file(`codex:${UUID}`)!.codexState!.sessionId).toBe(UUID);
    appendFileSync(f, `${all[4]}\n`);
    scanAll(l, opts);
    expect(totals(l)).toEqual({ input: 300, output: 30, requests: 3 });
    const [b] = l.dirtyBuckets();
    expect(b).toMatchObject({ source: 'codex', sessionId: UUID, model: 'gpt-x', projectPath: '-w-repo' });
    expect(b!.legacyIds).toEqual([STEM, `2026/07/24/${STEM}`]);
  });

  it('codex append without stored state re-reads the whole file', () => {
    const dir = join(home, '.codex', 'sessions', '2026', '07', '24');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `${STEM}.jsonl`);
    const all = codexLines(2).split('\n');
    writeFileSync(f, `${all.slice(0, 3).join('\n')}\n`);
    const l = new Ledger();
    scanAll(l, opts);
    const entry = l.file(`codex:${UUID}`)!;
    l.setCursor(`codex:${UUID}`, entry.path, entry.cursor); // drops codexState
    appendFileSync(f, `${all[3]}\n`);
    scanAll(l, opts);
    expect(totals(l)).toEqual({ input: 200, output: 20, requests: 2 });
  });

  it.skipIf(!zstdCompress)('codex compressed+moved (Review Focus 2)', () => {
    const content = codexLines(2);
    const sessions = join(home, '.codex', 'sessions', '2026', '07', '24');
    mkdirSync(sessions, { recursive: true });
    const plain = join(sessions, `${STEM}.jsonl`);
    writeFileSync(plain, content);
    const l = new Ledger();
    scanAll(l, opts);
    const expected = totals(l);
    expect(expected).toEqual({ input: 200, output: 20, requests: 2 });

    unlinkSync(plain);
    const zst = join(sessions, `${STEM}.jsonl.zst`);
    writeFileSync(zst, zstdCompress!(Buffer.from(content)));
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(totals(l)).toEqual(expected);
    expect(l.stats().files).toBe(1);

    unlinkSync(zst);
    const archived = join(home, '.codex', 'archived_sessions');
    mkdirSync(archived, { recursive: true });
    writeFileSync(join(archived, `${STEM}.jsonl.zst`), zstdCompress!(Buffer.from(content)));
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(totals(l)).toEqual(expected);
    expect(l.stats().files).toBe(1);
  });

  it.skipIf(!zstdCompress)('reads one physical file per rollout id, preferring .zst', () => {
    const content = codexLines(2);
    const sessions = join(home, '.codex', 'sessions', '2026', '07', '24');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `${STEM}.jsonl`), content);
    const zst = join(sessions, `${STEM}.jsonl.zst`);
    writeFileSync(zst, zstdCompress!(Buffer.from(content)));
    const l = new Ledger();
    expect(scanAll(l, opts).filesRead).toBe(1);
    expect(l.file(`codex:${UUID}`)!.path).toBe(zst);
    expect(totals(l)).toEqual({ input: 200, output: 20, requests: 2 });
  });

  it('counts skipped .zst files and logs once per scan', () => {
    const sessions = join(home, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `rollout-2026-07-24T10-00-00-${UUID.replace(/b$/, 'c')}.jsonl.zst`), 'x');
    writeFileSync(join(sessions, `rollout-2026-07-24T10-00-00-${UUID.replace(/b$/, 'd')}.jsonl.zst`), 'x');
    const l = new Ledger();
    expect(scanAll(l, { ...opts, zstd: null })).toEqual({ filesRead: 0, filesSkipped: 2, zstdSkipped: 2 });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/2 .*zst/);
  });

  it('logs an unreadable file and continues', () => {
    const dir = join(home, '.claude', 'projects', 'p');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.jsonl'), `${claudeLine('a', 5)}\n`);
    writeFileSync(join(dir, 'b.jsonl'), `${claudeLine('b', 5)}\n`);
    const l = new Ledger();
    // A corrupt .zst makes the reader throw inside decompression.
    const sessions = join(home, '.codex', 'sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, `${STEM}.jsonl.zst`), 'not zstd');
    const result = scanAll(l, { ...opts, zstd: () => { throw new Error('bad frame'); } });
    expect(result).toEqual({ filesRead: 2, filesSkipped: 1, zstdSkipped: 0 });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('bad frame');
  });
});
