import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../src/index';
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
});
