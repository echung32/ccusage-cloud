import { exec, execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { builtinModules } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliDir = resolve(__dirname, '..');
const bundleSrc = join(cliDir, 'bundle', 'index.js');

describe('standalone bundle', () => {
  let tempDir: string;

  beforeAll(() => {
    // Build the self-contained bundle
    execSync('pnpm build:bundle', { cwd: cliDir, stdio: 'inherit' });

    // Copy bundle to a fresh temp dir with NO node_modules — this is the production scenario
    tempDir = mkdtempSync(join(tmpdir(), 'ccc-bundle-'));
    copyFileSync(bundleSrc, join(tempDir, 'cli.js'));
  }, 120_000);

  it('bundle exists and imports only Node built-ins (no bare package import)', () => {
    const src = readFileSync(bundleSrc, 'utf8');
    const specifiers = [...src.matchAll(/(?:from\s*|import\s*\(\s*)["']([^"']+)["']/g)].map((m) => m[1]!);
    expect(specifiers.length).toBeGreaterThan(0);
    const external = specifiers.filter((s) => !s.startsWith('node:') && !builtinModules.includes(s));
    expect(external).toEqual([]);
  });

  it('loads node:sqlite only through getBuiltinModule (no static import or require)', () => {
    const src = readFileSync(bundleSrc, 'utf8');
    expect(src).toMatch(/getBuiltinModule\??\.?\(\s*["']node:sqlite["']/);
    expect(src).not.toMatch(/from\s*["']node:sqlite["']/);
    expect(src).not.toMatch(/require\(\s*["']node:sqlite["']\s*\)/);
    expect(src).not.toMatch(/import\s*["']node:sqlite["']/);
  });

  it('I9 (R52): carries the T3 Code MIT notice as a legal comment', () => {
    const src = readFileSync(bundleSrc, 'utf8');
    const banner = src.slice(0, src.indexOf('*/') + 2);
    expect(banner.startsWith('/*!')).toBe(true);
    expect(banner).toContain('Copyright (c) 2026 T3 Tools Inc.');
    expect(banner).toContain('Permission is hereby granted, free of charge, to any person obtaining a copy');
    expect(banner).toContain('The above copyright notice and this permission notice shall be included in all');
  });

  it('node cli.js --help exits 0 and lists enroll and sync', () => {
    const output = execSync('node cli.js --help', { cwd: tempDir }).toString();
    expect(output).toContain('enroll');
    expect(output).toContain('sync');
    expect(output).toContain('claude, codex, pi or opencode');
  });

  it('node cli.js sync completes a zero-upload sync', async () => {
    // A local server that only knows `GET /ingest/state`, a valid config and empty log roots:
    // never reads this machine's logs or posts to its server.
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url === '/ingest/state') res.end('{"files":[]}');
      else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const xdg = join(tempDir, 'xdg');
      mkdirSync(join(xdg, 'ccusage-cloud'), { recursive: true });
      writeFileSync(
        join(xdg, 'ccusage-cloud', 'config.json'),
        JSON.stringify({ serverUrl: `http://127.0.0.1:${port}`, token: 'cccloud_bundle' }),
      );
      const env = {
        ...process.env,
        XDG_CONFIG_HOME: xdg,
        CLAUDE_CONFIG_DIR: join(tempDir, 'claude'),
        CODEX_HOME: join(tempDir, 'codex'),
        PI_CODING_AGENT_DIR: join(tempDir, 'pi'),
        OPENCODE_DATA_DIR: join(tempDir, 'opencode'),
        CCUSAGE_CLOUD_NO_SELF_UPDATE: '1',
      };
      // Async, so this process's server can answer while the CLI runs.
      const { stdout } = await promisify(exec)('node cli.js sync', { cwd: tempDir, env });
      expect(stdout).toContain('uploaded 0 bucket(s) in 0 request(s)');
      expect(requests).toEqual(['GET /ingest/state']);
      expect(existsSync(join(xdg, 'ccusage-cloud', 'ledger.json'))).toBe(true);
    } finally {
      server.close();
    }
  });
});
