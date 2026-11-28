import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

// The bundle ships code ported from T3 Code (MIT), so it carries the notices as a legal comment.
const notices = readFileSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8').replaceAll('*/', '* /');

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  splitting: false,
  minify: true,
  outDir: 'bundle',
  clean: true,
  banner: { js: `/*!\n${notices.trimEnd()}\n*/` },
  // Inline ALL dependencies so the bundle is fully self-contained
  // (runs in a directory with no node_modules, e.g. ~/.config/ccusage-cloud/).
  noExternal: [/./],
});
