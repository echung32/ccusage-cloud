import { mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configDir, configPath, loadConfig, saveConfig, type Config } from '../src/config';

describe('config', () => {
  it('round-trips a saved config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ccusage-cloud-'));
    const path = join(dir, 'config.json');
    const cfg: Config = { serverUrl: 'https://x.dev', token: 'cccloud_abc', ccusageBin: 'ccusage' };

    saveConfig(cfg, path);
    expect(loadConfig(path)).toEqual(cfg);
    expect(readFileSync(path, 'utf8')).toContain('cccloud_abc');
  });

  it('returns null when no config exists', () => {
    expect(loadConfig(join(tmpdir(), 'does-not-exist-xyz', 'config.json'))).toBeNull();
  });

  describe('configDir', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    it('uses XDG_CONFIG_HOME when set', () => {
      vi.stubEnv('XDG_CONFIG_HOME', join('/x', 'cfg'));
      expect(configDir()).toBe(join('/x', 'cfg', 'ccusage-cloud'));
      expect(configPath()).toBe(join('/x', 'cfg', 'ccusage-cloud', 'config.json'));
    });
    it('defaults to ~/.config', () => {
      vi.stubEnv('XDG_CONFIG_HOME', undefined);
      expect(configDir()).toBe(join(homedir(), '.config', 'ccusage-cloud'));
    });
  });
});
