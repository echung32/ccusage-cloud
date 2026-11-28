import { readFileSync } from 'node:fs';
import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

interface WranglerConfig {
  main: string;
  compatibility_date: string;
  compatibility_flags?: string[];
  ratelimits?: Array<{ name: string; simple: { limit: number; period: number } }>;
}

/**
 * wrangler.jsonc, read here rather than by the pool: its bundled wrangler predates the
 * `ratelimits` key, so the emulated Rate Limiting bindings are built from the same entries
 * production deploys.
 */
function wranglerConfig(): WranglerConfig {
  const text = readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')) as WranglerConfig;
  if (!config.ratelimits?.length) throw new Error('wrangler.jsonc has no ratelimits');
  return config;
}

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  const config = wranglerConfig();
  return {
    test: {
      setupFiles: ['./test/apply-migrations.ts', './test/no-network.ts'],
      poolOptions: {
        workers: {
          main: config.main,
          miniflare: {
            compatibilityDate: config.compatibility_date,
            compatibilityFlags: config.compatibility_flags ?? [],
            d1Databases: ['DB'],
            kvNamespaces: ['RATE_LIMITS'],
            ratelimits: Object.fromEntries(config.ratelimits!.map((r) => [r.name, { simple: r.simple }])),
            bindings: { TEST_MIGRATIONS: migrations },
            assets: { directory: './test/assets-fixture', binding: 'ASSETS' },
          },
        },
      },
    },
  };
});
