import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/index';
import { logEnv, recordingFetch, writeClaudeFile, writeCodexFile } from './usage-fixtures';

describe('CLI sync end to end', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ccc-e2e-'));
    const cfgDir = join(home, 'xdg', 'ccusage-cloud');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ serverUrl: 'https://x.dev', token: 'cccloud_e2e' }));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    for (const [k, v] of Object.entries(logEnv(home))) vi.stubEnv(k, v);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  it('reads Claude and Codex logs with CRLF lines and a Windows cwd', async () => {
    writeClaudeFile(home, 'win', { hours: 2, cwd: 'C:\\work\\app', eol: '\r\n' });
    writeCodexFile(home, { turns: 2, cwd: 'C:\\work\\app', eol: '\r\n' });
    const rec = recordingFetch();
    vi.stubGlobal('fetch', rec.fetchFn);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await run(['sync'])).toBe(0);

    expect(rec.urls).toEqual(['https://x.dev/ingest/state', 'https://x.dev/ingest/usage']);
    for (const h of rec.headers) expect(h.authorization).toBe('Bearer cccloud_e2e');
    const files = rec.bodies[0]!.files;
    expect(files.map((f) => f.source).sort()).toEqual(['claude', 'codex']);
    const buckets = files.flatMap((f) => f.buckets);
    expect(buckets).toHaveLength(3);
    for (const b of buckets) expect(b.projectPath).toBe('C--work-app');
    const codex = files.find((f) => f.source === 'codex')!.buckets[0]!;
    expect(codex).toMatchObject({ hour: '2026-07-24T10', model: 'gpt-x', speed: 'standard', input: 200, output: 20, requests: 2 });
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/3 bucket/);
  });

  it('C2 (R44): sync --source claude uploads only Claude usage', async () => {
    writeClaudeFile(home, 'a', { hours: 2 });
    writeCodexFile(home, { turns: 2 });
    const rec = recordingFetch();
    vi.stubGlobal('fetch', rec.fetchFn);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['sync', '--source', 'claude', '--full'])).toBe(0);
    expect(rec.bodies.flatMap((b) => b.files.map((f) => f.source))).toEqual(['claude']);
    expect(rec.server.totalTokens()).toBe(28);
  });

  it('C2 (R44): an unsupported --source exits 1 before anything is sent', async () => {
    writeClaudeFile(home, 'a', { hours: 2 });
    const fetchFn = vi.fn();
    vi.stubGlobal('fetch', fetchFn);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['sync', '--source', 'gemini'])).toBe(1);
    expect(await run(['status', '--source', 'all'])).toBe(1);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/--source "gemini".*claude.*codex/);
  });

  it('accepts the retired --ccusage-bin flag', async () => {
    const rec = recordingFetch();
    vi.stubGlobal('fetch', rec.fetchFn);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['sync', '--ccusage-bin', '/opt/ccusage'])).toBe(0);
  });

  describe('ledger lock (best effort, R30)', () => {
    const cfgDir = () => join(home, 'xdg', 'ccusage-cloud');
    const lock = () => join(cfgDir(), 'ledger.lock');
    const hold = (at: number) => {
      writeFileSync(lock(), JSON.stringify({ pid: 999_999, at }));
      utimesSync(lock(), new Date(at), new Date(at));
    };

    it('skips sync and status while another sync holds the lock', async () => {
      writeClaudeFile(home, 's', { hours: 1 });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.stubGlobal('fetch', recordingFetch().fetchFn);
      expect(await run(['sync'])).toBe(0);
      const before = readFileSync(join(cfgDir(), 'ledger.json'), 'utf8');

      writeClaudeFile(home, 't', { hours: 2 });
      hold(Date.now() - 60_000);
      const fetchFn = vi.fn();
      vi.stubGlobal('fetch', fetchFn);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await run(['sync'])).toBe(0);
      expect(await run(['status'])).toBe(0);
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/another sync is running/);
      expect(fetchFn).not.toHaveBeenCalled();
      expect(readFileSync(join(cfgDir(), 'ledger.json'), 'utf8')).toBe(before);
      expect(existsSync(lock())).toBe(true); // someone else's lock is left alone
    });

    it('takes over a stale lock and removes it when done', async () => {
      writeClaudeFile(home, 's', { hours: 1 });
      hold(Date.now() - 31 * 60_000);
      const rec = recordingFetch();
      vi.stubGlobal('fetch', rec.fetchFn);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await run(['sync'])).toBe(0);
      expect(rec.bodies).toHaveLength(1);
      expect(existsSync(lock())).toBe(false);
    });

    it('removes the lock after a failed sync', async () => {
      writeClaudeFile(home, 's', { hours: 1 });
      vi.stubGlobal('fetch', recordingFetch([401]).fetchFn);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await run(['sync'])).toBe(1);
      expect(existsSync(lock())).toBe(false);
    });
  });

  it('reports a failed upload and exits 1', async () => {
    writeClaudeFile(home, 's', { hours: 1 });
    vi.stubGlobal('fetch', recordingFetch([401]).fetchFn);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await run(['sync'])).toBe(1);
    expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/401/);
  });
});

describe('CLI sync on Windows', () => {
  it.runIf(process.platform === 'win32')('reads logs and keeps its ledger under a drive-letter path with a space', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ccc win e2e-'));
    try {
      expect(home).toMatch(/^[A-Za-z]:\\/);
      expect(home).toContain(' ');
      const cfgDir = join(home, 'xdg', 'ccusage-cloud');
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ serverUrl: 'https://x.dev', token: 'cccloud_win' }));
      vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
      for (const [k, v] of Object.entries(logEnv(home))) vi.stubEnv(k, v);
      writeClaudeFile(home, 'win', { hours: 2, cwd: 'C:\\Users\\Jane Doe\\app', eol: '\r\n' });
      writeCodexFile(home, { turns: 2, cwd: 'C:\\Users\\Jane Doe\\app', eol: '\r\n' });
      const rec = recordingFetch();
      vi.stubGlobal('fetch', rec.fetchFn);
      vi.spyOn(console, 'log').mockImplementation(() => {});

      expect(await run(['sync'])).toBe(0);

      const files = rec.bodies[0]!.files;
      expect(files.map((f) => f.source).sort()).toEqual(['claude', 'codex']);
      const buckets = files.flatMap((f) => f.buckets);
      expect(buckets).toHaveLength(3);
      for (const b of buckets) expect(b.projectPath).toBe('C--Users-Jane-Doe-app');
      expect(existsSync(join(cfgDir, 'ledger.json'))).toBe(true);

      // The ledger under the spaced path is read back: nothing changed, so nothing is re-sent.
      expect(await run(['sync'])).toBe(0);
      expect(rec.bodies).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
