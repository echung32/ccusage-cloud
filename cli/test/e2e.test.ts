import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

    expect(rec.urls).toEqual(['https://x.dev/ingest/usage']);
    expect(rec.headers[0]!.authorization).toBe('Bearer cccloud_e2e');
    const files = rec.bodies[0]!.files;
    expect(files.map((f) => f.source).sort()).toEqual(['claude', 'codex']);
    const buckets = files.flatMap((f) => f.buckets);
    expect(buckets).toHaveLength(3);
    for (const b of buckets) expect(b.projectPath).toBe('C--work-app');
    const codex = files.find((f) => f.source === 'codex')!.buckets[0]!;
    expect(codex).toMatchObject({ hour: '2026-07-24T10', model: 'gpt-x', speed: 'standard', input: 200, output: 20, requests: 2 });
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/3 bucket/);
  });

  it('accepts the retired --ccusage-bin flag', async () => {
    const rec = recordingFetch();
    vi.stubGlobal('fetch', rec.fetchFn);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await run(['sync', '--ccusage-bin', '/opt/ccusage'])).toBe(0);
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
