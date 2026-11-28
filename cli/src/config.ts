import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface Config {
  serverUrl: string;
  token: string;
  /** Retired with ccusage; old configs may still carry it. */
  ccusageBin?: string;
  redactProjects?: boolean;
}

export function configDir(): string {
  const base = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return join(base, 'ccusage-cloud');
}

export function configPath(): string {
  return join(configDir(), 'config.json');
}

export function loadConfig(path = configPath()): Config | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as Config;
}

export function saveConfig(cfg: Config, path = configPath()): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cfg, null, 2)}\n`);
  chmodSync(path, 0o600);
}
