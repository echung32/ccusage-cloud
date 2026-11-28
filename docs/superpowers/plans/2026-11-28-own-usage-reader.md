# Own Usage Reader + T3-style Usage Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace ccusage with a built-in Claude Code + Codex log reader that uploads hourly usage buckets, then rebuild the dashboard as a T3 Code–style Usage page covering all history across devices.

**Architecture:**
- **CLI.** It parses local JSONL logs incrementally into a local ledger of hourly UTC buckets and uploads the changed ("dirty") buckets with absolute values to `POST /ingest/usage`.
- **Worker.** It stores buckets in D1, prices them at query time from a LiteLLM-derived rate table refreshed by cron, and merges the legacy ccusage rows (`sessions`, `usage_daily`) without double counting.
- **Dashboard.** The Astro/React dashboard renders `/api/usage` in T3's layout.

**Tech Stack:**
- CLI: Node ≥ 22.15, TypeScript, valibot, vitest, tsup.
- Worker: Cloudflare Workers, Hono, D1, `@cloudflare/vitest-pool-workers`.
- Dashboard: Astro 5, React 19, vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-11-28-own-usage-reader-design.md`. Read it first; section references (§n) below point into it.

**Reference source (MIT):**
- Repo: `pingdotgg/t3code` at commit `d0717f7e20f1c0fe64e388abc4af090f812895ca`.
- Fetch with `gh api "repos/pingdotgg/t3code/contents/<path>?ref=d0717f7e20f1c0fe64e388abc4af090f812895ca" --jq .content | base64 -d`.
- Ported files keep a header comment: `// Ported from pingdotgg/t3code <path>@d0717f7 (MIT, Copyright (c) T3 Tools Inc.)`.
- Port to plain TypeScript: no `effect`, no `@t3tools/*` imports.

| Our file | T3 path |
|---|---|
| Claude parser | `apps/server/src/provider/Drivers/claudeUsage.ts` |
| Codex parser | `apps/server/src/provider/Drivers/codexUsage.ts` (+ `packages/provider-core/src/server/usage.ts` helpers) |
| Pricing | `apps/server/src/usage/usagePricing.ts` |
| Formatters | `packages/shared/src/usageFormat.ts` |
| Chart | `apps/web/src/components/usage/UsageProviderChart.tsx` |
| Share bar | `apps/web/src/components/usage/UsageShareBar.tsx` |
| Page layout | `apps/web/src/components/usage/UsagePage.tsx` |

**Commands.** pnpm may not be on PATH for the active Node. Use `mise exec pnpm@10 -- pnpm …` if `pnpm` is missing.
- CLI tests: `cd cli && pnpm vitest run`
- Worker tests: `cd worker && pnpm vitest run`
- Dashboard tests: `cd dashboard && pnpm vitest run`
- Dashboard build: `cd dashboard && pnpm build`
- Typecheck: `pnpm -C <pkg> exec tsc --noEmit`

## Global Constraints

- **Platforms.** macOS, Linux, Windows. Build every path with `node:path` `join`/`resolve` and `os.homedir()`, never a literal `/` separator.
- **Node floor.** ≥ **22.15**, set in `cli/package.json` `engines`, the README and both enroll scripts. Without `zlib.zstdDecompressSync`, warn once per sync and skip `.zst` files; never throw.
- **Line parsing.**
  - Strip a trailing `\r`.
  - Skip invalid JSON lines.
  - Never consume a final line that has no `\n`.
  - A file that throws is logged and skipped; the sync continues.
- **D1 limits.** At most 1000 queries per Worker request (50 on free). Each ingest request uses a fixed number of statements, using `json_each(?)` for multi-row writes, never one statement per row.
- **No deletion of legacy rows.** `sessions` and `usage_daily` are only ever marked (`superseded_at`), never deleted or rewritten by the new code.
- **Sources.** The new reader emits only `claude` and `codex`. Legacy rows from other sources remain visible.
- **Unknown speed.** Codex turns with no recorded `service_tier` are `standard`. Don't read T3's DB, and don't infer the tier from `config.toml`.
- **Keep working.** Device tokens, the auth gateway, enroll links, self-update, `--redact-projects` and read-API rate limits.
- **No external binaries.** Remove the ccusage dependency entirely.

## Review Focus

1. **A transcript being written mid-sync.** A Claude/Codex file growing while sync reads it must have each request counted exactly once across two syncs. The test is in Task 3.
2. **A Codex rollout compressed and moved between syncs** (`sessions/…/x.jsonl` → `sessions/…/x.jsonl.zst` or `archived_sessions/x.jsonl.zst`) must not double count. The test is in Task 4.
3. **Upload fails halfway through a large first sync** (5xx after some chunks). A re-run must converge to the same server totals, with no doubling. The test is in Task 5.
4. **A model missing from LiteLLM** (e.g. a brand-new model id) must show as "Unpriced", not silently $0. It must be priced automatically once LiteLLM lists it. The tests are in Tasks 7 and 8.
5. **A viewer in UTC−10 choosing All time.** New-reader days must be local days; legacy excess stays on UTC days; nothing is double counted at day boundaries. The test is in Task 8.

---

## File Structure

**CLI (`cli/src/`)**

| File | Status | Responsibility |
|---|---|---|
| `usage/types.ts` | new | `UsageRecord`, `TokenTotals`, `Speed`, `Source`, `UsageBucket` |
| `usage/claude.ts` | new | `parseClaudeLine` |
| `usage/codex.ts` | new | `CodexState`, `initialCodexState`, `parseCodexLine` |
| `usage/files.ts` | new | log roots, file listing, incremental line reading, zstd, rollout ids |
| `usage/ledger.ts` | new | bucket ledger, dedupe, per-file contributions, persistence |
| `usage/scan.ts` | new | orchestrates files → parsers → ledger |
| `usage/project.ts` | new | `encodeProjectPath`, legacy-id helpers |
| `sync.ts` | rewrite | upload dirty buckets |
| `index.ts` | modify | commands: drop `--ccusage-bin`, `--source`, `--full`; add `--rescan` |
| `config.ts`, `enroll.ts` | modify | `ccusageBin` becomes optional and ignored |
| `ccusage.ts`, `daily.ts`, `sources.ts`, `model-breakdowns.ts`, `types.ts`, `state.ts` | delete | along with their tests and fixtures |
| `redact.ts` | keep | adapt to buckets |

**Worker (`worker/`)**

| File | Status | Responsibility |
|---|---|---|
| `migrations/0004_usage_hourly.sql` | new | `usage_hourly`, `price_table`, `sessions.superseded_at` |
| `src/usage_ingest.ts` | new | `upsertBuckets` (one upsert + one supersede statement) |
| `src/pricing.ts` | new | port of T3 pricing: `parseRateTable`, `lookupRate`, `priceUsage`, `cacheSavingsUsd` |
| `src/prices.ts` | new | `loadRateTable`, `refreshPrices`, `maybeRefreshForModels` |
| `src/usage_query.ts` | new | `/api/usage` aggregation and the legacy merge |
| `src/usage_types.ts` | new | `UsageResponse` contract |
| `src/schema.ts`, `src/index.ts` | modify | `IngestUsageSchema`, the route, `scheduled` export |
| `src/read_api.ts`, `src/queries.ts` | modify | add `/api/usage`; sessions union; remove `/api/summary` |
| `src/bootstrap.ts` | modify | Node 22.15 message; no ccusage mention |
| `wrangler.jsonc` | modify | cron trigger |

**Dashboard (`dashboard/src/`)**

| File | Status | Responsibility |
|---|---|---|
| `lib/usageFormat.ts` | new | port of T3 formatters |
| `lib/usageRange.ts` | new | range keys → `from`/`to`/`resolution`; weekly folding |
| `lib/types.ts`, `lib/api.ts` | modify | `UsageResponse`, `getUsage` |
| `components/usage/UsagePage.tsx` | new | page composition |
| `components/usage/UsageHeader.tsx` | new | breadcrumb, filters, range, mode, refresh |
| `components/usage/UsageChart.tsx` | new | overlaid monotone SVG chart |
| `components/usage/ShareBar.tsx` | new | segmented bar + legend |
| `components/usage/Breakdown.tsx` | new | Model / Day / Project / Device tables |
| `components/usage/useUsage.ts` | new | fetch + URL state |
| `components/AppShell.tsx`, `styles/global.css` | rewrite | T3-like neutral theme, light and dark |
| `pages/index.astro`, `pages/overview.astro` | modify | Usage page; `/overview` redirects to `/` |
| `pages/sources.astro`, `pages/projects.astro`, `pages/devices.astro` | modify | redirect to `/?breakdown=model\|project\|device` |
| `Overview.tsx`, `BySourceModel.tsx`, `ByProject.tsx`, `ByDevice.tsx`, `Charts.tsx`, `FilterBar.tsx`, `useAnalytics.ts` | delete | along with their tests |

**CI:** `.github/workflows/ci.yml` (new).

---

### Task 1: Usage types + Claude parser

**Files:**
- Create: `cli/src/usage/types.ts`, `cli/src/usage/claude.ts`
- Test: `cli/test/usage/claude.test.ts`

**Interfaces:**
- Produces:

```ts
// types.ts
export type Source = 'claude' | 'codex';
export type Speed = 'standard' | 'fast' | 'ultrafast';
export interface TokenTotals { input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number; reasoning: number }
export interface UsageRecord {
  source: Source; timestampMs: number; sessionId: string; model: string; speed: Speed;
  cwd: string;              // raw working directory, '' if unknown
  tokens: TokenTotals; requests: number;   // requests = model calls this record represents (usually 1)
  dedupeKey: string | null; // Claude: `${message.id}:${requestId}`; Codex: response id key or null
}
export interface UsageBucket {
  source: Source; hour: string /* 'YYYY-MM-DDTHH' UTC */; sessionId: string; model: string; speed: Speed;
  projectPath: string; tokens: TokenTotals; requests: number; legacyIds: string[];
}
export const ZERO_TOTALS: TokenTotals;
// claude.ts
export function parseClaudeLine(line: string): UsageRecord[];
```

- [ ] **Step 1: Write failing tests** in `cli/test/usage/claude.test.ts`. Build assistant lines as JSON objects with `type:'assistant'`, `timestamp`, `sessionId`, `cwd`, `requestId`, and `message:{id, model, usage}`.
  - `maps usage channels`: usage `{input_tokens:2, cache_read_input_tokens:27146, cache_creation_input_tokens:25652, cache_creation:{ephemeral_1h_input_tokens:25000, ephemeral_5m_input_tokens:652}, output_tokens:350, output_tokens_details:{thinking_tokens:292}, speed:'standard'}` → one record with tokens `{input:2, cacheRead:27146, cacheWrite5m:652, cacheWrite1h:25000, output:350, reasoning:292}`, `speed:'standard'`, `dedupeKey:'msg_1:req_1'`, `cwd` copied, `requests:1`.
  - `speed fast`: `usage.speed:'fast'` → `speed:'fast'`.
  - `missing cache_creation split`: `cache_creation_input_tokens:100` and no `cache_creation` → `cacheWrite5m:100, cacheWrite1h:0`.
  - `skips non-assistant, synthetic, invalid json, no usage`: a `type:'user'` line, model `'<synthetic>'`, `'{not json'` and an assistant line without `usage` each return `[]`.
  - `strips CRLF`: the same valid line plus `'\r'` parses identically.
  - `iterations`: copy the T3 test fixture for advisor `usage.iterations` from `claudeUsage.ts`'s behavior. Assert the records match T3 (an iteration whose model differs becomes a separate record).
- [ ] **Step 2: Run** `cd cli && pnpm vitest run test/usage/claude.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `types.ts` and port `parseClaudeLine` from T3 `claudeUsage.ts`. Map T3's `UsageTokenTotals` onto `TokenTotals`. `reasoning` comes from `output_tokens_details.thinking_tokens` (0 if absent); it is informational and already included in `output`.
- [ ] **Step 4: Run tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): Claude usage line parser`.

### Task 2: Codex parser

**Files:**
- Create: `cli/src/usage/codex.ts`
- Test: `cli/test/usage/codex.test.ts`

**Interfaces:**
- Consumes: `UsageRecord`, `Speed` (Task 1).
- Produces:

```ts
export interface CodexState { /* port of T3 CodexScanState minus T3-history fields; MUST be JSON-serializable */ sessionId: string; cwd: string; model: string; speed: Speed; /* …ported fields */ }
export function initialCodexState(): CodexState;
export function parseCodexLine(line: string, state: CodexState): UsageRecord[]; // mutates state
```

- [ ] **Step 1: Write failing tests** feeding sequences of lines through one state:
  - `session_meta sets id and cwd`: the first `session_meta` with `payload:{id:'S1', cwd:'/w/repo'}` sets `state.sessionId='S1'` and `state.cwd='/w/repo'`. A later second `session_meta` with a different id does not change it.
  - `token_count after turn_context`: `turn_context{model:'gpt-6.2-sol'}`, then `token_count{info:{last_token_usage:{input_tokens:1000,cached_input_tokens:800,cache_write_input_tokens:0,output_tokens:50,reasoning_output_tokens:10,total_tokens:1050}, total_token_usage:{…same}}}` → one record with `tokens.input=200, cacheRead=800, output=50, reasoning=10`, `model:'gpt-6.2-sol'`, `cwd:'/w/repo'`, `source:'codex'`.
  - `priority tier`: a preceding `thread_settings_applied{thread_settings:{service_tier:'priority'}}` → `speed:'fast'`. `'ultrafast'` → `'ultrafast'`. **No settings line → `'standard'`.**
  - `repeated cumulative ignored`: a `token_count` whose `total_token_usage` equals the previous one emits `[]`.
  - `zero-component counter ignored`: `last_token_usage` with input+output = 0 → `[]`.
  - `fork copies suppressed`: a `session_meta` with `forked_from_id`, followed by token_counts within 1000 ms of each other → `[]`; the first one after a ≥1000 ms gap emits.
  - `no model yet`: a `token_count` before any `turn_context` → `[]`.
  - `state round-trips through JSON`: `JSON.parse(JSON.stringify(state))` continues parsing identically, which is needed for incremental resume.
- [ ] **Step 2: Run** `pnpm vitest run test/usage/codex.test.ts`. Expected: FAIL.
- [ ] **Step 3: Port** `parseCodexLine` and its helpers from T3 `codexUsage.ts`, covering request ledger, cumulative rebasing, fork-copy suppression and malformed counting.
  - Drop `CodexUsageHistory` (T3 DB) and the turn-history recovery.
  - Record `payload.cwd` from `session_meta` into state.
  - Store state as plain JSON (no `Set`/`Map`).
- [ ] **Step 4: Run tests.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): Codex usage line parser (ported from T3)`.

### Task 3: Log discovery and incremental line reading

**Files:**
- Create: `cli/src/usage/files.ts`
- Test: `cli/test/usage/files.test.ts` (uses `mkdtempSync(join(tmpdir(), …))`)

**Interfaces:**
- Produces:

```ts
export function claudeRoots(env?: NodeJS.ProcessEnv, home?: string): string[];   // CLAUDE_CONFIG_DIR split on ',' (trimmed) else [join(home,'.claude'), join(home,'.config','claude')]; each + 'projects'
export function codexRoots(env?: NodeJS.ProcessEnv, home?: string): string[];    // (env.CODEX_HOME ?? join(home,'.codex')) + ['sessions','archived_sessions']
export function listLogFiles(roots: string[], exts: string[]): string[];          // recursive, sorted, missing roots ignored
export function codexRolloutId(path: string): string | null;                     // trailing UUID of basename stem (strip .jsonl / .jsonl.zst)
export interface FileCursor { size: number; mtimeMs: number; offset: number; head: string /* first 64 bytes, base64 */ }
export type ReadResult =
  | { kind: 'append'; lines: string[]; cursor: FileCursor }   // continue from previous cursor
  | { kind: 'full'; lines: string[]; cursor: FileCursor }     // file replaced/compressed/first read: caller must reset this file's contributions
  | { kind: 'unchanged' }
  | { kind: 'skipped'; reason: 'zstd-unsupported' | 'error'; message?: string };
export function readNewLines(path: string, prev: FileCursor | null, zstd?: ((b: Buffer) => Buffer) | null): ReadResult;
```

- [ ] **Step 1: Write failing tests:**
  - `claudeRoots default`: `claudeRoots({}, '/h')` equals `[join('/h','.claude','projects'), join('/h','.config','claude','projects')]`.
  - `CLAUDE_CONFIG_DIR`: `{CLAUDE_CONFIG_DIR:'/a, /b'}` → `[join('/a','projects'), join('/b','projects')]`.
  - `codexRoots`: honors `CODEX_HOME`.
  - `listLogFiles recursive`: finds `p/x.jsonl` and `p/s/subagents/y.jsonl`, and ignores `memory/z.md`.
  - `codexRolloutId`: `rollout-2026-11-27T16-35-54-01a22002-5936-7f32-ab01-f90e224ec255.jsonl.zst` → `01a22002-5936-7f32-ab01-f90e224ec255`. `notes.jsonl` → `null`.
  - `partial last line`: write `'{"a":1}\n{"b":'`. The first read returns `lines=['{"a":1}']` with `offset` equal to that line's length + 1. Append `'2}\n'`, and the second read returns `kind:'append', lines:['{"b":2}']`.
  - `CRLF`: `'{"a":1}\r\n'` → `['{"a":1}']`.
  - `unchanged`: same size and mtime → `{kind:'unchanged'}`.
  - `replaced file`: rewrite different content with the same or larger size → `kind:'full'` (the head differs). A truncated file (size < offset) → `kind:'full'`.
  - `zst`: gzip is not zstd, so use the real `zlib.zstdCompressSync` when available (skip the test otherwise). Reading gives `kind:'full'` with all complete lines. Passing `zstd=null` → `{kind:'skipped', reason:'zstd-unsupported'}`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Read `[offset, size)` with `openSync`/`readSync` in read-only mode. Split on `\n`, keep the trailing partial out, and advance `offset` by the bytes of the complete lines only. The default `zstd` is `zlib.zstdDecompressSync ?? null`. `.zst` files are always read whole (`kind:'full'`) when size or mtime changes.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): incremental log file reader`.

### Task 4: Project encoding, ledger and scan

**Files:**
- Create: `cli/src/usage/project.ts`, `cli/src/usage/ledger.ts`, `cli/src/usage/scan.ts`
- Test: `cli/test/usage/ledger.test.ts`, `cli/test/usage/scan.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:

```ts
// project.ts
export function encodeProjectPath(cwd: string): string;  // cwd.replace(/[^A-Za-z0-9]/g, '-'); '' stays ''
export function legacyIdsFor(source: Source, sessionId: string, filePath: string): string[];
//   claude → [sessionId]; codex → [stem, `${YYYY}/${MM}/${DD}/${stem}`] where stem = basename without .jsonl/.jsonl.zst, date from 'rollout-YYYY-MM-DD'
// ledger.ts
export function hourOf(ms: number): string;              // new Date(ms).toISOString().slice(0,13)
export function bucketKey(b: Pick<UsageBucket,'source'|'hour'|'sessionId'|'model'|'speed'|'projectPath'>): string;
export interface FileEntry { cursor: FileCursor; codexState?: CodexState; contributions: Record<string /*bucketKey*/, TokenTotals & { requests: number }> }
export class Ledger {
  static load(path: string): Ledger;                      // missing/corrupt file → empty ledger (corrupt: rename to .bak, warn)
  save(path: string): void;                               // write temp + renameSync (atomic, Windows-safe), mode 0o600
  file(fileId: string): FileEntry | undefined;
  resetFile(fileId: string): void;                        // subtract contributions from buckets, mark them dirty, clear entry
  addRecords(fileId: string, filePath: string, records: UsageRecord[], redact: boolean): void;
  setCursor(fileId: string, cursor: FileCursor, codexState?: CodexState): void;
  dirtyBuckets(): UsageBucket[];
  markClean(keys: string[]): void;
  stats(): { files: number; buckets: number; dirty: number };
}
// scan.ts
export interface ScanOptions { env?: NodeJS.ProcessEnv; home?: string; redact: boolean; zstd?: ((b: Buffer) => Buffer) | null; log?: (msg: string) => void }
export function scanAll(ledger: Ledger, opts: ScanOptions): { filesRead: number; filesSkipped: number; zstdSkipped: number };
```

**Rules the tests pin:**
- **File identity.** The `fileId` is the path for Claude, and `codex:<rolloutId>` for Codex (falling back to the path when the id is null). When a Codex id is seen at a new path, or the same path with a `.zst` suffix, the scan treats it as `kind:'full'` for that id: `resetFile`, then re-add. Only one physical file per rollout id is read per scan; prefer the `.zst` (newest mtime wins on a tie).
- **Codex parser state.** It is stored in `FileEntry.codexState` after an append read and restored before the next append. A full read starts from `initialCodexState()`.
- **Claude dedupe.** The ledger keeps `seen: Record<dedupeKeyHash, {fileId, bucketKey, tokens}>`. A duplicate record adds only the positive per-channel excess over the stored tokens, to the **original** owner's bucket and contribution. When the owner file is reset, its seen entries are dropped.
- **Projects.** `projectPath = encodeProjectPath(record.cwd)`. With `redact`, apply the existing `redact.ts` hash to the encoded path.
- **Legacy ids** are attached per bucket from `legacyIdsFor`.

- [ ] **Step 1: Write failing tests:**
  - `encodeProjectPath`: `'/Users/x/repo'` → `'-Users-x-repo'`; `'C:\\x\\repo'` → `'C--x-repo'`.
  - `legacyIdsFor codex`: `('codex','u','/c/sessions/2026/07/24/rollout-2026-07-24T10-00-00-u.jsonl')` → `['rollout-2026-07-24T10-00-00-u', '2026/07/24/rollout-2026-07-24T10-00-00-u']`.
  - `buckets by hour/model/speed`: two records at 10:05Z and 10:55Z in the same session/model → one bucket with summed tokens and `requests:2`. A record at 11:00Z → a second bucket.
  - `claude dedupe keeps max`: the same `dedupeKey` in file A (output 10) and file B (output 15) → bucket output 15, not 25.
  - `resetFile subtracts`: add, reset → the bucket tokens return to 0 and the bucket is dirty.
  - `codex compressed+moved (Review Focus 2)`: scan with `sessions/2026/07/24/rollout-…-u.jsonl`, then replace it with `sessions/2026/07/24/rollout-…-u.jsonl.zst` (same content), scan again → bucket totals unchanged. Then move it to `archived_sessions/rollout-…-u.jsonl.zst`, scan → still unchanged.
  - `mid-write (Review Focus 1)`: a Claude file with two lines plus a half third line, scan; finish the third line, scan → the total equals all three records, each counted once.
  - `persist round-trip`: `save` then `load` gives equal `dirtyBuckets()` and `stats()`.
  - `corrupt ledger`: writing `'{oops'` to the ledger path, then `Ledger.load` → empty ledger, and a `.bak` file exists.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `project.ts`, `ledger.ts` and `scan.ts`. The ledger path is `join(configDir, 'ledger.json')`, using the same `configDir` logic as `config.ts`; export a `configDir()` helper from `config.ts`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(cli): usage ledger with dedupe and incremental scan`.

### Task 5: Sync rewrite and CLI surface; remove ccusage

> **Amendment R8 (overrides the text below where they conflict).** The server mirrors each source file's contribution. The ledger exposes dirty **files**, not dirty buckets: `dirtyFiles(): { fileKey: string; source; buckets: UsageBucket[] }[]` and `markClean(fileKeys)`. `fileKey` is the first 16 hex characters of sha256(fileId).
> - The upload body is `{ files: Array<{ fileKey, source, buckets: Array<{hour, sessionId, model, speed, projectPath, input, cacheRead, cacheWrite5m, cacheWrite1h, output, reasoning, requests, legacyIds}> }> }`. Each file always carries its complete current bucket set.
> - Chunk by files: `chunkSize` = max buckets per request (default 500). A file is never split across requests, and a single file with more buckets than `chunkSize` goes alone.
> - Rewrite the tests below in those terms. "Partial failure converges" compares the final per-file server map.


**Files:**
- Modify: `cli/src/sync.ts` (rewrite), `cli/src/index.ts`, `cli/src/config.ts`, `cli/src/enroll.ts`, `cli/src/redact.ts`, `cli/package.json` (`"engines": {"node": ">=22.15"}`)
- Delete: `cli/src/{ccusage,daily,sources,model-breakdowns,types,state}.ts`, their tests, and `cli/fixtures/*`
- Test: rewrite `cli/test/sync.test.ts`, `cli/test/status.test.ts`, `cli/test/e2e.test.ts`; keep `bundle`, `config`, `enroll`, `redact` and `selfupdate` tests green

**Interfaces:**
- Consumes: `Ledger`, `scanAll`.
- Produces:

```ts
export interface SyncOpts { fetchFn?: typeof fetch; ledgerPath?: string; chunkSize?: number /*default 500*/; retries?: number; rescan?: boolean; scan?: Partial<ScanOptions> }
export async function syncUsage(cfg: Config, opts?: SyncOpts): Promise<{ uploaded: number; chunks: number; filesRead: number }>;
// POST /ingest/usage body: { buckets: Array<{ source, hour, sessionId, model, speed, projectPath,
//   input, cacheRead, cacheWrite5m, cacheWrite1h, output, reasoning, requests, legacyIds: string[] }> }
```

- **CLI commands:** `login`, `enroll`, `sync [--rescan] [--redact-projects]`, `status`.
- **`status` prints:** `Server`, `Last sync`, `Files`, `Buckets`, `Pending` (dirty count). It runs a scan without uploading, saves the ledger, and works offline.
- `--ccusage-bin` is still accepted (parsed and ignored), so old self-updated configs and enroll scripts don't error.

- [ ] **Step 1: Write failing tests** in `sync.test.ts`, with a fake `fetchFn` that records bodies and temp log roots via `scan.env`:
  - `uploads dirty buckets then marks clean`: the first sync posts N buckets to `/ingest/usage`; the second sync with no file changes posts 0.
  - `chunks`: 1200 dirty buckets with `chunkSize:500` → 3 requests.
  - `partial failure converges (Review Focus 3)`: `fetchFn` returns 200, then 503 ×4. The sync throws, and the ledger keeps the chunk-2+ buckets dirty. The second run succeeds. The final server-side map (key → body values, last write wins) equals a clean single-run map.
  - `--rescan rebuilds`: after a sync, `rescan:true` re-uploads all buckets with identical values.
  - `4xx not retried`: a 400 throws immediately after 1 call.
  - In `status.test.ts`: the output contains `Pending:` and makes no fetch calls.
  - In `e2e.test.ts`: `run(['sync'])` against temp Claude and Codex fixtures (CRLF lines and a Windows `cwd` `C:\\work\\app`) posts buckets with `projectPath:'C--work-app'`.
- [ ] **Step 2: Run** `pnpm vitest run`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Save the ledger after each acknowledged chunk (`markClean`, then `save`). Reuse the existing `postJson` retry logic. Update the HELP text. Delete the ccusage modules and their tests.
- [ ] **Step 4: Run** the full CLI suite and `tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Real-data check (this Mac).** Run `HOME=$HOME node --import tsx cli/src/index.ts status` against a throwaway `XDG_CONFIG_HOME` holding a dummy config. Expected: it completes, prints non-zero `Buckets`, and reports `zstdSkipped=0` on Node 26. Record the wall time of the first scan and of the second (incremental) scan in the commit message.
- [ ] **Step 6: Commit** `feat(cli)!: replace ccusage with built-in Claude/Codex reader`.

### Task 6: Worker storage and `POST /ingest/usage`

> **Amendment R31: this supersedes the `replace` flag of R26 and the fencing of R30; it overrides everything below where they conflict.** The server is the source of truth for what it holds. Uploads are idempotent and order-independent.
>
> **Tables**
> - `usage_hourly` gains `rev INTEGER NOT NULL`, alongside `file_key` from R8.
> - `usage_files(user_id, device_id, file_key, source, rev, hash TEXT, segs INTEGER, updated_at, PK(user_id, device_id, file_key))`
> - `usage_file_segments(user_id, device_id, file_key, rev, seg, PK(user_id, device_id, file_key, rev, seg))`
>
> **`POST /ingest/usage`**
> - Body: `{ files: [{ fileKey, source, rev, hash, seg, segs, buckets: [...] }] }`. `seg` runs from 0 to segs−1, `segs` ≥ 1, and an empty file is `segs: 1` with `buckets: []`. The request holds 500 buckets in total.
> - Per entry:
>   - If `rev` < stored rev → **rejected**, nothing touched.
>   - Otherwise:
>     1. Delete this file's `usage_hourly` rows with `rev` < entry rev, and its segment rows with `rev` < entry rev.
>     2. Upsert this segment's rows tagged with the entry rev.
>     3. Insert the `(rev, seg)` segment row.
>     4. Upsert `usage_files` with `rev`, `hash` and `segs`.
> - A duplicate or delayed segment at the same rev is a no-op re-upsert. It **never deletes rows of the same rev**.
> - **R33.** An entry whose rev equals the stored rev but whose `segs` differs from the stored `segs` is also rejected as a collision.
> - **R32.** An entry whose `rev` equals the stored rev but whose `hash` differs from the stored hash is **rejected** as a collision, with nothing touched. The CLI re-sends it at a higher rev on the next sync.
> - Use a fixed number of `json_each`-based statements per request in one `db.batch`.
> - Response: `{ files: [{ fileKey, seg, accepted }] }`.
> - **R34.** At most one entry per fileKey per request; a duplicate is a 400. The single size cap is 500 weighted buckets, where an empty entry counts as 1; there is no separate entry-count cap. The CLI packer asserts one entry per fileKey.
>
> **`GET /ingest/state`** (device-token auth)
> - Returns `{ files: [{ fileKey, rev, hash, complete }] }` for the device, where `complete` = the count of segment rows at the current rev equals `segs`.
> - Read queries (Task 8) count only rows whose `rev` equals `usage_files.rev`. During a partial upload, older-rev rows are already gone and the new ones are partial; that transient undercount is accepted.
>
> **Tests**
> - a delayed duplicate of seg 0 after seg 1 → both segments' rows remain;
> - a lower rev → rejected;
> - a higher rev with only seg 0 → `complete: false`, and older-rev rows deleted;
> - an empty-file entry → no rows, `complete: true`;
> - two files with the same bucket key both count.

> **Amendment R8 (overrides the text below where they conflict).**
> - `usage_hourly` gains `file_key TEXT NOT NULL`, and the primary key becomes `(user_id, device_id, file_key, hour, session_id, model, speed, project_path)`. Add `CREATE INDEX idx_usage_hourly_file ON usage_hourly(user_id, device_id, file_key)`.
> - The ingest body is `{ files: [{ fileKey (16 hex), source, buckets: [...] }] }`, capped at 500 buckets total per request.
> - `replaceFiles(db, userId, deviceId, files)` runs as one `db.batch` with exactly three statements:
>   1. `DELETE FROM usage_hourly WHERE user_id=? AND device_id=? AND file_key IN (SELECT json_extract(value,'$.fileKey') FROM json_each(?))`
>   2. `INSERT … SELECT … FROM json_each(?)`, over the flattened buckets
>   3. the legacy supersede `UPDATE`
> - A file posted with `buckets: []` deletes that file's rows.
> - **Amendment R30 — fencing; this is what makes uploads correct even if two syncs overlap.**
>   - Each file entry carries `rev`, an integer that increases per device. The CLI sets it per sync run as `max(Date.now(), lastRev + 1)`, persisted in the ledger.
>   - New table `usage_files(user_id, device_id, file_key, rev, updated_at, PRIMARY KEY(user_id, device_id, file_key))`.
>   - For each file entry:
>     - If `rev` < stored rev, the entry is **rejected**: none of its rows are touched.
>     - If `rev` == stored rev, it is applied. This covers retries and continuation segments.
>     - If `rev` > stored rev and `replace: true`, it is applied and the stored rev updated.
>     - If `rev` > stored rev and `replace: false` (a continuation without its first segment), it is rejected.
>   - Enforce this inside the same batch, using `WHERE` guards against `usage_files`.
>   - The response is `{ files: [{ fileKey, accepted: boolean }] }`.
>   - Tests:
>     - a lower rev after a higher one → rejected, and the rows are unchanged;
>     - a retry of the same segment at the same rev → no duplicates;
>     - a continuation without its first segment at a new rev → rejected.
> - **Amendment R26.** Each file entry also carries `replace: boolean`. `true` means delete that file's rows first, then insert. `false` means upsert only, used for the continuation segments of a file larger than 500 buckets, which the CLI splits across requests in order. Statement 1 deletes only for entries with `replace: true`. Statement 2 must be an upsert (`ON CONFLICT … DO UPDATE`), so a retried continuation is idempotent. Add tests for: a 2-segment file → all rows present; a retry of segment 2 → no duplicates.
> - The test "upserts with absolute values" becomes "replaces a file's rows": posting a file with buckets {h1, h2} and then with {h2} leaves only h2. Add a test that two different files with the same bucket key both count.


**Files:**
- Create: `worker/migrations/0004_usage_hourly.sql`, `worker/src/usage_ingest.ts`
- Modify: `worker/src/schema.ts`, `worker/src/index.ts`
- Test: `worker/test/usage-ingest.test.ts`

**Migration:**

```sql
CREATE TABLE usage_hourly (
  user_id TEXT NOT NULL, device_id TEXT NOT NULL, source TEXT NOT NULL, hour TEXT NOT NULL,
  session_id TEXT NOT NULL, model TEXT NOT NULL, speed TEXT NOT NULL, project_path TEXT NOT NULL DEFAULT '',
  input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
  output INTEGER NOT NULL, reasoning INTEGER NOT NULL, requests INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, source, hour, session_id, model, speed, project_path)
);
CREATE INDEX idx_usage_hourly_user_hour ON usage_hourly(user_id, hour);
CREATE INDEX idx_usage_hourly_user_dev_src ON usage_hourly(user_id, device_id, source, hour);
CREATE TABLE price_table (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, fetched_at INTEGER NOT NULL, attempted_at INTEGER NOT NULL);
ALTER TABLE sessions ADD COLUMN superseded_at INTEGER;
CREATE INDEX idx_sessions_supersede ON sessions(user_id, device_id, source, session_id);
```

This deviates from the spec's per-row `prices` table: it stores one row holding the compact parsed rate table as JSON. That's simpler and well under D1's 2 MB row cap.

**Interfaces:**
- Produces: `IngestUsageSchema` (valibot: `buckets` max 500; `speed` picklist; `source` picklist `['claude','codex']`; `hour` regex `^\d{4}-\d{2}-\d{2}T\d{2}$`; non-negative integer tokens; `legacyIds` max 4 strings).
- Produces: `upsertBuckets(db, userId, deviceId, buckets): Promise<{ upserted: number; superseded: number; models: string[] }>`.

- [ ] **Step 1: Write failing tests:**
  - `upserts with absolute values`: posting the same bucket twice with output 10 then 12 → the row has output 12.
  - `supersedes matching legacy sessions only`: seed legacy `sessions` rows `(dev1, claude, 'S1')`, `(dev1, codex, '2026/07/24/rollout-…-u')`, `(dev2, claude, 'S1')` and `(dev1, claude, 'S9')`. Posting buckets from dev1 with legacyIds `['S1']` (claude) and `['rollout-…-u','2026/07/24/rollout-…-u']` (codex) sets `superseded_at` on the first two rows only.
  - `statement budget`: spy on `db.batch`/`prepare`. 500 buckets use ≤ 3 statements.
  - `auth & validation`: 401 without a device token, 400 on an invalid `hour`, 429 via the existing `rateLimit` (same limits as `/ingest`).
  - `last_seen_at updated`.
  - In `migration.test.ts`: the new tables and column exist.
- [ ] **Step 2: Run** `cd worker && pnpm vitest run test/usage-ingest.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Upsert with `INSERT INTO usage_hourly (…) SELECT … FROM json_each(?1) WHERE true ON CONFLICT (…) DO UPDATE SET …`. The `WHERE true` is required by SQLite's upsert-from-select parsing.
  - Supersede with a single `UPDATE sessions SET superseded_at = ?now WHERE user_id = ? AND device_id = ? AND superseded_at IS NULL AND (source, session_id) IN (SELECT json_extract(value,'$.source'), j2.value FROM json_each(?) , json_each(json_extract(value,'$.legacyIds')) j2)`, or an equivalent single statement.
  - Return the distinct models (for Task 7).
- [ ] **Step 4: Run** the worker suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(worker): hourly usage ingest with legacy supersede`.

### Task 7: Pricing (port) and price refresh

**Files:**
- Create: `worker/src/pricing.ts`, `worker/src/prices.ts`
- Modify: `worker/src/index.ts` (export `{ fetch: app.fetch, scheduled }`), `worker/wrangler.jsonc` (`"triggers": { "crons": ["17 4 * * *"] }`)
- Modify: the `/ingest/usage` route (unknown-model refresh via `c.executionCtx.waitUntil`)
- Test: `worker/test/pricing.test.ts`, `worker/test/prices.test.ts`

**Interfaces:**
- Produces:

```ts
// pricing.ts — port of T3 usagePricing.ts (drop override tables)
export type Speed = 'standard' | 'fast' | 'ultrafast';
export interface TokenRates { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }
export interface ModelRate { standard: TokenRates; fast: TokenRates; ultrafast: TokenRates; tier?: { thresholdTokens: number; standard: TokenRates; fast: TokenRates; ultrafast: TokenRates } }
export type RateTable = Map<string, ModelRate>;
export function parseRateTable(litellmDoc: unknown): RateTable;
export function serializeRateTable(t: RateTable): string; export function deserializeRateTable(s: string): RateTable;
export function lookupRate(t: RateTable, model: string): ModelRate | null;
export interface PricedGroup { costUsd: number; byType: { input: number; cacheRead: number; cacheWrite: number; output: number }; premiumUsd: number; cacheSavingsUsd: number }
export function priceGroup(rate: ModelRate, speed: Speed, t: { input; cacheRead; cacheWrite5m; cacheWrite1h; output; requests }): PricedGroup;
// prices.ts
export const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export async function loadRateTable(db: D1Database): Promise<RateTable>;          // empty map if no row
export async function refreshPrices(db: D1Database, fetchFn?: typeof fetch): Promise<boolean>; // sets attempted_at always, json+fetched_at on success
export async function maybeRefreshForModels(db, models: string[], fetchFn?): Promise<void>; // refresh iff some model unlisted AND attempted_at older than 1h
```

**Pricing rules** (from the spec, §5):
- Missing cache rates → input rate.
- Missing 1h write → 5m write.
- Fast = `provider_specific_entry.fast` × standard, else the `*_priority` fields, else standard.
- Ultrafast = the `*_ultrafast` fields, else standard.
- The context tier applies when `(input+cacheRead+cacheWrite5m+cacheWrite1h)/requests` is above the threshold.
- `premiumUsd = cost(at speed) − cost(at standard)`.
- `cacheSavingsUsd = cacheRead × (rate.input − rate.cacheRead)` at the group's speed.

- [ ] **Step 1: Write failing tests.** Start with a fixture `worker/test/fixtures/litellm-sample.json` holding entries for `claude-opus-4-8` (with `provider_specific_entry:{fast:2.0}`), `claude-sonnet-4-6`, `gpt-5.5` (with `_priority` and `_above_272k_tokens` fields), and `anthropic/claude-haiku-4-5`. Copy the values from the spec builder's table. The tests:
  - `opus standard`: 1M input → $5.00; 1M output → $25.00; 1M cacheRead → $0.50; 1M cacheWrite5m → $6.25; 1M cacheWrite1h → $10.00.
  - `opus fast doubles; premium`: 1M output at `fast` → cost $50, `premiumUsd` $25.
  - `gpt-5.5 priority`: 1M input at `fast` → $12.50.
  - `gpt-5.5 long-context tier`: `requests:1` with 300k prompt tokens → tier rates are used.
  - `alias`: `lookupRate(t,'claude-haiku-4-5')` finds the `anthropic/` entry; `'CLAUDE-SONNET-4-6[1m]'` finds sonnet.
  - `unknown`: `lookupRate(t,'claude-opus-9')` → `null`.
  - `cache savings`: 1M cacheRead on opus standard → $4.50.
  - In `prices.test.ts` (with a stub `fetchFn`): `refreshPrices` stores the table; `maybeRefreshForModels(['new-model'])` fetches once, and a second call within the hour does not; a fetch failure leaves the old table and updates `attempted_at`.
  - A test for `scheduled()` that calls `refreshPrices` (invoke the exported handler directly with a stub env).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Port T3 normalization: lowercase, strip `[…]` suffix, alias `provider/model` to bare with a first-party prefix preference, and keep `opus`/`sonnet`/`haiku`/`<synthetic>` unpriced. Only serialize entries whose `mode` is `chat` or `responses`, to keep the row small.
- [ ] **Step 4: Run** the worker suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(worker): LiteLLM-backed query-time pricing with daily refresh`.

### Task 8: `GET /api/usage`

**Files:**
- Create: `worker/src/usage_types.ts`, `worker/src/usage_query.ts`
- Modify: `worker/src/read_api.ts`
- Test: `worker/test/usage-query.test.ts`

**Interfaces:**
- Query params: `from?`, `to?` (ISO; absent = unbounded), `resolution` (`hour` | `day`, default `day`), `tzOffset` (integer minutes east of UTC, −840…840, default 0), `device` (repeatable), `source` (repeatable).
- Produces:

```ts
export interface UsageResponse {
  resolution: 'hour' | 'day';
  totals: { sessions: number; processed: number; input: number; cacheRead: number; cacheWrite: number; output: number;
            costUsd: number; cacheSavingsUsd: number; premiumUsd: number; unpricedTokenShare: number;
            costByType: { input: number; cacheRead: number; cacheWrite: number; output: number; other: number };
            costBySpeed: { standard: number; fast: number; ultrafast: number } };
  providers: { source: string; sessions: number; tokens: number; costUsd: number }[];
  series: { period: string; source: string; tokens: number; costUsd: number }[]; // day: 'YYYY-MM-DD' (local for new data, UTC for legacy excess); hour: 'YYYY-MM-DDTHH' UTC
  models: { model: string; source: string; tokens: number; costUsd: number | null }[];
  projects: { projectPath: string; sessions: number; tokens: number; costUsd: number }[];
  devices: { deviceId: string; label: string; sessions: number; tokens: number; costUsd: number }[];
}
export interface UsageQuery { from?: string; to?: string; resolution: 'hour' | 'day'; tzOffset: number; devices: string[]; sources: string[] }
export async function usageQuery(db: D1Database, rates: RateTable, userId: string, q: UsageQuery): Promise<UsageResponse>;
```

**Algorithm (spec §4–§6):**
1. **New data.**
   - Aggregate `usage_hourly` in SQL grouped by `(source, model, speed)`, and separately by `(period, source, model, speed)`, `(project_path, model, speed)` and `(device_id, model, speed)`. Sum the token columns and `requests`.
   - The local day period is `strftime('%Y-%m-%d', hour || ':00:00', ?tz || ' minutes')`; the hour period is `hour`.
   - Price each group in TS with `priceGroup`. Unpriced groups contribute tokens and $0 cost, and their tokens count toward `unpricedTokenShare`. A model whose every group is unpriced gets `costUsd:null` in `models`.
2. **Legacy totals.**
   - Use `sessions WHERE superseded_at IS NULL` and the range on `last_activity`, expanded with `json_each(model_breakdowns)` → per (source, model): tokens by type (cache write = 5m) and the stored `cost`.
   - The type split is the list-price split scaled to the stored cost. If unpriced, all of the stored cost goes to `other`.
   - All legacy cost counts as `standard` speed.
   - Sessions with no breakdowns use session-level columns, with model `'(unknown)'`.
3. **Legacy chart excess.** For each `(device, source, UTC day)`, compute `excess = max(0, usage_daily − newUtcDayTotal)` separately for tokens and cost, and append it to `series` at that UTC day. Skip this entirely for `resolution:'hour'`.
4. **Sessions** = `COUNT(DISTINCT device_id||'|'||source||'|'||session_id)` over new data, plus the count of unsuperseded legacy sessions in range. The same applies per provider, project and device.
5. **Ordering.** Providers, models, projects and devices are sorted by `costUsd` desc. Series is sorted by period asc.

- [ ] **Step 1: Write failing tests.** Seed directly via SQL, with a rate table built from the Task 7 fixture.
  - `prices new data`: one opus bucket with 1M output → `totals.costUsd` 25, `costByType.output` 25, `costBySpeed.standard` 25.
  - `fast and premium`: same bucket with `speed:'fast'` → `costBySpeed.fast` 50, `premiumUsd` 25.
  - `unpriced (Review Focus 4)`: a bucket with model `brand-new-model` → `models` entry `costUsd:null`, `unpricedTokenShare` > 0. After inserting a rate for it, re-querying prices it.
  - `legacy merge, no double count`: legacy session S1 (cost $3) superseded and legacy S2 (cost $2) not, plus new buckets for S1 priced at $3.10 → `totals.costUsd` = 3.10 + 2, and `totals.sessions` = 2.
  - `chart excess`: `usage_daily` for 2026-09-10 has $10, and the new data on that UTC day is $1 → series total for 2026-09-10 = $10. With legacy $1 and new $10 → total $10 (no addition).
  - `local days (Review Focus 5)`: a bucket at `2026-11-28T05` with `tzOffset:-600` → period `2026-11-27`; with `tzOffset:0` → `2026-11-28`.
  - `hour resolution`: `from` = now−24h → hour periods only, and no legacy excess.
  - `filters`: `device` and `source` params restrict all sections.
  - `scoping`: another user's rows never appear.
  - `/api/usage` route: 401 unauthenticated; 200 with the shape above; uses `viewerRateLimit`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** `usage_query.ts`. In `read_api.ts`, load the rate table once per request with `loadRateTable`.
- [ ] **Step 4: Run** the worker suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(worker): /api/usage with legacy merge and local-day series`.

### Task 9: Sessions union, cleanup, bootstrap and README

**Files:**
- Modify: `worker/src/queries.ts` (sessions page union; delete `summaryQuery` and its helpers), `worker/src/read_api.ts` (remove `/api/summary`), `worker/src/bootstrap.ts`, `README.md`, `docs/DEPLOY.md`
- Test: `worker/test/read-api.test.ts`, `worker/test/queries.test.ts`, `worker/test/bootstrap.test.ts`

**Interfaces:**
- `/api/sessions` response items gain `legacy: boolean` and `costUsd`; `totalCost` is renamed to `costUsd` and `totalTokens` to `tokens`. The keyset cursor and ordering (`lastActivity DESC, …`) are unchanged.
- New sessions come from `usage_hourly` grouped by `(device_id, source, session_id)`:
  - `firstActivity = min(hour)||':00:00Z'`
  - `lastActivity = max(hour)||':59:59Z'`
  - `models` = distinct models
  - `projectPath` = most frequent
  - cost priced per (model, speed) group
- Legacy sessions are included only where `superseded_at IS NULL`.

- [ ] **Step 1: Write failing tests.**
  - The union returns new + unsuperseded legacy sessions and excludes superseded ones.
  - Pagination across the union has no duplicates or gaps (3 pages of 2).
  - `/api/summary` → 404.
  - The bootstrap scripts contain `Node.js >= 22.15` and no `ccusage`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Update the README's prerequisites, usage and `status` output, and add DEPLOY notes for the migration, the cron and seeding prices (`wrangler` scheduled trigger or the first cron run).
- [ ] **Step 4: Run** the worker suite and `tsc`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(worker): sessions from hourly usage; drop summary API`.

### Task 10: Dashboard theme, shell, formatters and routing

**Files:**
- Create: `dashboard/src/lib/usageFormat.ts`, `dashboard/src/lib/usageRange.ts`
- Rewrite: `dashboard/src/styles/global.css`, `dashboard/src/components/AppShell.tsx`
- Modify: `dashboard/src/layouts/Dashboard.astro` (theme-color for both schemes), the pages listed in File Structure, and `LoginGate` (redirect to `/`)
- Delete: the components and tests listed in File Structure
- Test: `dashboard/src/lib/__tests__/usageFormat.test.ts`, `usageRange.test.ts`, `components/__tests__/appshell.test.tsx`

**Interfaces:**
- Produces:

```ts
// usageFormat.ts (port of T3 usageFormat)
export function formatTokens(n: number): string;   // 9_760_000_000→'9.76B', 76_500_000→'76.5M', 999_999→'1M', 950→'950'
export function formatUsd(n: number): string;      // 5369.33→'$5,369.33'
export function formatPercent(share: number): string; // 0.0004→'<0.1%', 0.9995→'>99.9%', 0.801→'80.1%'
export function formatDayShort(day: string): string;  // '2026-11-28'→'Nov 28'
export function formatHourShort(hourUtc: string): string; // local '3 PM'
// usageRange.ts
export type RangeKey = '24h' | '7d' | '30d' | '90d' | 'all';
export function rangeQuery(key: RangeKey, now: Date): { from?: string; to?: string; resolution: 'hour' | 'day'; tzOffset: number };
//  24h: from = now floored to minute − 24h, resolution hour; Nd: from = local midnight of (today − (N−1)), to = now; all: no from/to.
//  tzOffset = -now.getTimezoneOffset()
export function foldWeekly(series: UsageResponse['series']): UsageResponse['series']; // periods → Monday 'YYYY-MM-DD'
export function fillPeriods(series, key: RangeKey, now: Date): string[]; // zero-filled period list (days, hours, or weeks when all-time span > 180 days)
```

**Theme.**
- Neutral surfaces: dark `#000` page / `#0a0a0a` panels / `#262626` borders / `#fafafa` text / `#a3a3a3` muted; light inverts to `#fff` / `#fafafa` / `#e5e5e5` / `#0a0a0a` / `#737373`.
- Font stack: `-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif`. Use `font-variant-numeric: tabular-nums` for figures.
- Light and dark switch via `@media (prefers-color-scheme: dark)` on CSS custom properties.
- **Provider colors:** claude `#d97757`; codex `var(--fg)`; pi `#4d9f8a`; opencode `#5b9bbd`; others `#8b8b8b`.

**AppShell.** A minimal top nav with the brand on the left and links to **Usage** (`/`), **Sessions** and **Settings**. Keep the skip link and `aria-current`.

- [ ] **Step 1: Write failing tests** for every example in the interface comments above, plus:
  - `rangeQuery('7d', new Date('2026-11-28T15:00:00-10:00'))` gives `from` = `2026-11-22T00:00:00-10:00` in ISO and `tzOffset:-600`.
  - `foldWeekly` sums two days in the same ISO week into one Monday period.
  - AppShell renders exactly 3 nav links.
- [ ] **Step 2: Run** `cd dashboard && pnpm vitest run`. Expected: FAIL.
- [ ] **Step 3: Implement.** Pages:
  - `index.astro` mounts `LoginGate` + `UsagePage` (a placeholder until Task 11).
  - `overview.astro` redirects to `/` with a meta refresh, plus `location.replace` in an inline script.
  - `sources`, `projects` and `devices` redirect to `/?breakdown=model`, `project` and `device`.
- [ ] **Step 4: Run** the tests and `pnpm build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(dashboard): T3-style theme, shell, formatters, routes`.

### Task 11: Usage page — header, hero, providers, chart

**Files:**
- Create: `dashboard/src/components/usage/{UsagePage,UsageHeader,UsageChart,useUsage}.tsx|ts`
- Modify: `dashboard/src/lib/{api,types}.ts` (`getUsage(q): Promise<UsageResponse>`; copy the `UsageResponse` type from Task 8)
- Test: `dashboard/src/components/__tests__/usage-page.test.tsx`, `usage-chart.test.tsx`

**Interfaces:**
- `useUsage()` returns `{ data, loading, error, retry, state: { range: RangeKey; mode: 'cost'|'tokens'; devices: string[]; sources: string[]; breakdown: 'model'|'day'|'project'|'device' }, setState }`.
- URL params: `range`, `mode`, `device`, `source`, `breakdown`. Defaults are `range=all`, `mode=cost`, `breakdown=model`.
- `UsageChart({ series, periods, mode, resolution, weekly })`.

**Layout and copy** (spec §7):
- **Header.** Breadcrumb `Usage / All devices ▾ / All providers ▾`, with checkbox menus that list the devices from `/api/me` and the providers present in `data.providers`. Then a range segmented control (`Past 24h`, `7 days`, `30 days`, `90 days`, `All time`), a mode control (`Cost`, `Tokens`) and a refresh button (`aria-label="Refresh"`).
- **Narrow screens.** Below 768px the segmented controls become `<select>`s.
- **Shortcuts.** `c`/`t` switch mode, and Mod+Shift+1…5 switch range. They're ignored while typing in inputs.
- **Hero.** `formatUsd(totals.costUsd)` or `formatTokens(totals.processed)`. Under it: `"{n} sessions · API estimate"`, with an info button whose popover reads "Estimated at API list prices." When `unpricedTokenShare > 0` it adds: "{pct} of tokens are from unpriced models."
- **Provider rows.** Dot, glyph and name (`Claude Code`, `Codex`, else the raw source), with `"{n} sessions"` small and muted, and the value on the right. Sub-line: Cost mode `"{pct} of cost · {tokens} tokens"`; Tokens mode `"{pct} of tokens · {usd}"`.
- **Chart title.** `Daily|Hourly|Weekly` + ` cost` / ` processed tokens`.
- **Chart drawing.**
  - SVG `viewBox="0 0 960 260"` with `preserveAspectRatio="none"`.
  - One area per provider (fill opacity 0.12, plus a 2px stroke with `vector-effect="non-scaling-stroke"`), drawn largest total first.
  - Monotone cubic path ported from T3 `UsageProviderChart.tsx`.
  - Four nice y ticks; x labels at the first, middle and last period.
- **Chart hover.** Crosshair plus a tooltip listing providers and the total.
- **Loading** dims figures to `opacity: .4`. Error uses the existing `ErrorState` with retry.

- [ ] **Step 1: Write failing tests** (mock `fetch`):
  - The default request has no `from` and does include `tzOffset`.
  - Clicking `30 days` updates the URL `range=30d` and refetches.
  - Pressing `t` switches the hero to tokens (`'9.76B'` for a fixture with `processed: 9_760_000_000`).
  - The provider sub-line reads `'61.1% of cost · 7.82B tokens'` for the fixture.
  - The chart renders one `<path>` area per provider.
  - With a 400-day all-time fixture the title reads `'Weekly cost'`.
  - The unpriced note appears when `unpricedTokenShare > 0`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests and `pnpm build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(dashboard): usage page header, hero, providers, chart`.

### Task 12: Totals, share bars, breakdown; restyle Sessions and Settings

**Files:**
- Create: `dashboard/src/components/usage/{ShareBar,Breakdown}.tsx`
- Modify: `UsagePage.tsx`, `SessionsTable.tsx`, `SettingsDevices.tsx`, `ui.tsx`
- Test: `share-bar.test.tsx`, `breakdown.test.tsx`; update `sessionstable` and `settingsdevices` tests

**Layout:**
- **Totals.** Five cells in a 2-col / 5-col grid: Processed tokens, Cached input, Uncached input, Output, Cache savings.
- **`ShareBar({ title, segments: {label, value, shade}[], aside? })`.**
  - 8px-tall flex row with 2px gaps; each segment is `flex: <value> 1 0` with rounded outer ends.
  - Segment `title` = `"Label · value · pct"`.
  - Legend with square swatches.
  - Shades are `color-mix(in oklab, var(--fg) N%, var(--bg))`: input 60, cache read 30, cache write 72, output 100, other 44; standard 34, fast 66, ultrafast 100.
- **Tokens mode:** "Tokens by type" (Input, Cache read, Cache write, Output).
- **Cost mode:** "Cost by type" (adds Other when ≥ $0.005). Beside it, "Cost by speed" with aside `"Premium {usd}"`, only when fast + ultrafast > 0.
- **Breakdown toggle** `Model | Day | Project | Device`:
  - **Model:** `#`, Model (glyph, name, and a 2px bar in the provider color, `width: max(0.5rem, value/peak*100%)`, `max-width: 12rem`), Cost (`Unpriced` when null), Share (hidden < 640px), Tokens. Sorted by the active mode.
  - **Day:** newest first; one cost column per provider, then Total and Tokens; 60 rows per page with "Show more". Built from `series`, using weekly periods when the chart is weekly.
  - **Project / Device:** Name, Sessions, Cost, Share, Tokens.
- **Sessions page.** Uses the new theme and the new `/api/sessions` fields. Shows a muted `legacy` tag for legacy rows.
- **Settings.** Same theme only; behavior unchanged.

- [ ] **Step 1: Write failing tests.**
  - The Cost-by-speed bar is absent when `costBySpeed.fast + ultrafast === 0` and present with `'Premium $479.55'` otherwise.
  - Other appears only when ≥ 0.005.
  - The Model table's cost cell shows `'Unpriced'` for `costUsd:null`.
  - The bar width of the top row is 100%.
  - The Day table lists newest first, with one column per provider.
  - `?breakdown=project` opens the Project tab.
  - The Sessions table shows the `legacy` tag.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the dashboard suite, `pnpm build`, and `pnpm check` (`astro check`). Expected: PASS.
- [ ] **Step 5: Visual check.** Run `pnpm dev` with `/api/*` mocked through the e2e fixture approach, or against a local `wrangler dev` seeded with Task 8 fixtures. Screenshot Cost and Tokens modes in dark and light and at 390px width, then compare against the reference screenshots for layout parity.
- [ ] **Step 6: Commit** `feat(dashboard): totals, share bars, breakdown tabs; restyle sessions/settings`.

### Task 13: Cross-platform CI and end-to-end verification

**Files:**
- Create: `.github/workflows/ci.yml`
- Modify: `dashboard/e2e/login-overview.test.tsx` (rename to `login-usage.test.tsx`; assert the Usage hero)

**CI matrix:**
- `os: [ubuntu-latest, macos-latest, windows-latest]` × `node: ['22.15', 'lts/*']`.
- Steps: checkout → `pnpm/action-setup@v4` (pnpm 10) → `actions/setup-node@v4` with cache → `pnpm install --frozen-lockfile`.
- Then `pnpm -C cli vitest run`, `pnpm -C cli exec tsc --noEmit` and `pnpm -C cli build:bundle`.
- Worker and dashboard tests run on `ubuntu-latest` only (`workerd` is the same on every OS, and this keeps runtime down).

- [ ] **Step 1: Add the workflow.** Use `shell: bash` for steps that use POSIX syntax.
- [ ] **Step 2: Windows fixtures.** Ensure the CLI tests don't hard-code `/` in expected paths (use `join`). Add one test that runs only on `process.platform === 'win32'` and reads logs under a path containing a space and a drive letter.
- [ ] **Step 3: Run all suites locally:** CLI, worker, dashboard, `astro check` and the e2e test. Expected: all PASS.
- [ ] **Step 4: Real-data dry run (this Mac).**
  1. With a throwaway `XDG_CONFIG_HOME`, run `status`, then run `sync` against `wrangler dev --local` (migrations applied, prices seeded via the scheduled-trigger test endpoint `curl "http://localhost:8787/__scheduled?cron=17+4+*+*+*"`) with a seeded device.
  2. Open the dashboard and confirm totals are non-zero for Claude and Codex, Codex projects are named, and Past 24h shows hourly points.
  3. Log any legacy session whose ids didn't match but whose time range overlaps new data. That's the spec §4 check; print the counts in the summary.
- [ ] **Step 5: Commit** `ci: cross-platform matrix for CLI; e2e usage page`.

---

## Self-review notes

**Spec coverage:**

| Spec section | Task(s) |
|---|---|
| §1 reader | 1–4 |
| §2 ledger | 4–5 |
| §3 storage | 6 |
| §4 legacy | 6, 8, 9 |
| §5 pricing | 7 |
| §6 API | 8, 9 |
| §7 UI | 10–12 |
| §8 CLI surface | 5, 9 |
| §9 CI | 13 |
| Rollout | 9 (DEPLOY doc) |

**Deviation from spec:** prices are stored as one JSON row (`price_table`) instead of per-model rows. The spec left the exact pricing mechanics to the builder; the behavior is unchanged.
