import { execSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

  it('node cli.js --help exits 0 and lists enroll and sync', () => {
    const output = execSync('node cli.js --help', { cwd: tempDir }).toString();
    expect(output).toContain('enroll');
    expect(output).toContain('sync');
  });

  it('node cli.js sync does not crash with ERR_MODULE_NOT_FOUND', () => {
    // sync prints "Not logged in" here, which is fine
    // What must NOT happen is a module-not-found crash
    let output = '';
    try {
      // An empty config dir and log roots: never read this machine's logs or post to its server.
      const env = {
        ...process.env,
        XDG_CONFIG_HOME: join(tempDir, 'xdg'),
        CLAUDE_CONFIG_DIR: join(tempDir, 'claude'),
        CODEX_HOME: join(tempDir, 'codex'),
      };
      output = execSync('node cli.js sync', { cwd: tempDir, env }).toString();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('ERR_MODULE_NOT_FOUND') || msg.includes('Cannot find package')) {
        throw new Error(`Bundle crashed with module-not-found:\n${msg}`);
      }
      // Any other non-zero exit (e.g. "Not logged in") is acceptable
      output = msg;
    }
    expect(output).not.toMatch(/ERR_MODULE_NOT_FOUND/);
    expect(output).not.toMatch(/Cannot find package/);
  });
});
