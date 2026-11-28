import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/index';
import { writeOpenCodeDb } from './opencode-fixture';
import { logEnv, recordingFetch, writeClaudeFile, writeCodexFile } from './usage-fixtures';

describe('status command', () => {
  let home: string;
  let cfgDir: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ccc-status-'));
    cfgDir = join(home, 'xdg', 'ccusage-cloud');
    mkdirSync(cfgDir, { recursive: true });
    // An old self-updated config still carries ccusageBin.
    writeFileSync(
      join(cfgDir, 'config.json'),
      JSON.stringify({ serverUrl: 'https://x.dev', token: 'cccloud_t', ccusageBin: 'ccusage' }),
    );
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    for (const [k, v] of Object.entries(logEnv(home))) vi.stubEnv(k, v);
    writeClaudeFile(home, 's1', { hours: 3 });
    writeCodexFile(home, { turns: 2 });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  const output = (log: { mock: { calls: unknown[][] } }) => log.mock.calls.map((c) => String(c[0])).join('\n');

  it('scans without uploading and reports pending files', async () => {
    const fetchFn = vi.fn();
    vi.stubGlobal('fetch', fetchFn);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['status'])).toBe(0);
    const out = output(log);
    expect(out).toContain('Server:    https://x.dev');
    expect(out).toContain('Last sync: never');
    expect(out).toContain('Files:     2');
    expect(out).toContain('Buckets:   4');
    expect(out).toContain('Pending:   2 file(s)');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(existsSync(join(cfgDir, 'ledger.json'))).toBe(true);
  });

  it('counts OpenCode sessions not yet uploaded', async () => {
    writeOpenCodeDb(home, [
      { id: 'ses_a', replies: 2 },
      { id: 'ses_b', replies: 1 },
    ]);
    vi.stubGlobal('fetch', recordingFetch().fetchFn);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['status'])).toBe(0);
    expect(output(log)).toContain('Files:     4');
    expect(output(log)).toContain('Pending:   4 file(s)');
    expect(await run(['sync'])).toBe(0);
    log.mockClear();
    expect(await run(['status'])).toBe(0);
    expect(output(log)).toContain('Pending:   0 file(s)');
  });

  it('leaves the scanned usage pending for the next sync', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['status'])).toBe(0);
    const rec = recordingFetch();
    vi.stubGlobal('fetch', rec.fetchFn);
    expect(await run(['sync'])).toBe(0);
    expect(rec.bodies[0]!.files).toHaveLength(2);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['status'])).toBe(0);
    const out = output(log);
    expect(out).toContain('Pending:   0 file(s)');
    expect(out).not.toContain('Last sync: never');
  });

  it('keeps a deleted file until a sync confirms it with the server', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', recordingFetch().fetchFn);
    expect(await run(['sync'])).toBe(0);
    unlinkSync(join(home, '.claude', 'projects', '-Users-x-repo', 's1.jsonl'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['status'])).toBe(0);
    expect(output(log)).toContain('Files:     2');
    expect(await run(['sync'])).toBe(0);
    log.mockClear();
    expect(await run(['status'])).toBe(0);
    expect(output(log)).toContain('Files:     1');
  });

  it('prints "Status failed" and exits 1 when the ledger cannot be saved', async () => {
    mkdirSync(join(cfgDir, `ledger.json.${process.pid}.tmp`)); // the temp file the save writes
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['status'])).toBe(1);
    expect(output(err)).toMatch(/^Status failed: /);
    expect(existsSync(join(cfgDir, 'ledger.lock'))).toBe(false);
  });

  it('prints "Status failed" and exits 1 when the ledger cannot be read', async () => {
    mkdirSync(join(cfgDir, 'ledger.json'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await run(['status'])).toBe(1);
    expect(output(err)).toMatch(/^Status failed: /);
  });

  describe('--source', () => {
    it.each(['pi', 'opencode', 'claude', 'codex'])('accepts %s', async (name) => {
      vi.stubGlobal('fetch', vi.fn());
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await run(['status', '--source', name])).toBe(0);
      expect(output(err)).not.toContain('Unsupported --source');
    });

    it('rejects an unknown source and lists the four', async () => {
      vi.stubGlobal('fetch', vi.fn());
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await run(['status', '--source', 'gemini'])).not.toBe(0);
      const out = output(err);
      expect(out).toContain('Unsupported --source "gemini"');
      expect(out).toContain('claude, codex, pi or opencode');
    });
  });
});
