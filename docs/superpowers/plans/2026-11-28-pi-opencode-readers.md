# Pi and OpenCode Readers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `ccusage-cloud sync` reads Pi and OpenCode usage next to Claude Code and Codex, and the server and dashboard accept and show it.

**Architecture:** Pi logs are JSONL files read through the existing per-file ledger, always whole, and deduplicated first-wins through the ownership code Claude uses (generalized to "deduped sources"). OpenCode's SQLite database is opened read-only with `node:sqlite`. Each OpenCode session is one ledger entry: a per-session signature stands in for the file cursor, and a changed session is replaced whole. Worker and dashboard changes are limited to accepting and labelling the two new source ids.

**Tech Stack:** Node ≥ 22.15 (`node:sqlite`, loaded through `process.getBuiltinModule`), TypeScript, vitest; Cloudflare Worker (valibot schema); Astro/React dashboard.

**Spec:** `docs/superpowers/specs/2026-11-28-pi-opencode-readers-design.md` (read it first; it holds the data shapes and token mappings). It extends `docs/superpowers/specs/2026-11-28-own-usage-reader-design.md`. Rulings R1–R52 live in `.superpowers/sdd/2026-11-28-own-usage-reader/progress.md`.

## Global Constraints

- Source ids are exactly `'claude' | 'codex' | 'pi' | 'opencode'`.
- No new npm dependency, and no native module. The CLI bundle stays one self-contained `cli.js`.
- `node:sqlite` is loaded only through `process.getBuiltinModule('node:sqlite')`, never by a static import, so the bundler and vitest never resolve it. Its ExperimentalWarning is suppressed for that one load.
- OpenCode's database is never written or locked: open it with `{ readOnly: true }` and close it in `finally`.
- Speed is always `'standard'` for Pi and OpenCode. `requests: 1` per reply or row.
- Cost is computed at query time from LiteLLM, as today. Never read any tool's recorded `cost`.
- Paths are built with `node:path` `join` from `os.homedir()` and must work on macOS, Linux and Windows.
- No real user data in fixtures.
- Commands (pnpm may be missing from PATH, so prefix `mise exec pnpm@10 --`):
  - CLI tests: `cd cli && mise exec pnpm@10 -- pnpm vitest run [file]`
  - Worker tests: `cd worker && mise exec pnpm@10 -- pnpm vitest run [file]`
  - Dashboard: `cd dashboard && mise exec pnpm@10 -- pnpm vitest run [file]`
  - `pnpm build` in `dashboard/` deletes the tracked `dashboard/dist/.gitignore` and `.gitkeep`. Restore them with `git checkout -- dashboard/dist` before committing.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **OpenCode is running and writing while we sync.** The read sees committed data and never blocks or fails OpenCode. A database we can't open (busy, corrupt, not SQLite) skips OpenCode for that scan with one log line, keeps every OpenCode entry, and drops nothing. Tests in Task 4 and Task 5.
2. **This Node has no `node:sqlite`** (`getBuiltinModule` returns undefined). OpenCode is skipped with one log line; Claude, Codex and Pi still sync. Test in Task 5.
3. **A Pi file caught mid-write** (last line has no newline yet). The partial line is not counted now, and it is counted once on the next scan after the line is finished. Test in Task 3.
4. **Malformed Pi lines** (non-JSON, `usage` missing or with string values, no model, header missing) are skipped or zeroed and never throw. A file with no header still gets its session id from the stem, with cwd `''`. Test in Task 2.
5. **Env overrides that point nowhere.** These fall back or yield nothing, without errors:
   - a relative `XDG_DATA_HOME` is ignored;
   - an `OPENCODE_DATA_DIR` with no database yields no OpenCode usage;
   - a `PI_CODING_AGENT_DIR` with no `sessions` folder yields no Pi usage.

   Test in Task 2 (Pi) and Task 4 (OpenCode).

---

### Task 1: Accept four sources everywhere

**Files:**
- Modify: `cli/src/usage/types.ts` (Source, new constants)
- Modify: `cli/src/usage/ledger-store.ts:13` (validation list)
- Modify: `cli/src/index.ts:8-49` (help text, `--source`)
- Modify: `cli/src/usage/scan.ts:303`, `cli/src/sync.ts:357` (defaults)
- Modify: `worker/src/schema.ts:76`
- Modify: `dashboard/src/components/usage/usageProviders.tsx:7,17`, `dashboard/src/components/FilterBar.tsx:19-26`
- Test: `cli/test/usage/ledger.test.ts` (or a new `cli/test/sources.test.ts`), `worker/test/ingest.test.ts`, `worker/test/legacy-supersede.test.ts`, `dashboard/src/components/__tests__/filterbar.test.tsx`

**Interfaces:**
- Produces, in `cli/src/usage/types.ts`:
  - `export type Source = 'claude' | 'codex' | 'pi' | 'opencode'`
  - `export const ALL_SOURCES: readonly Source[] = ['claude', 'codex', 'pi', 'opencode']`
  - `export const DEDUPED_SOURCES: ReadonlySet<Source> = new Set<Source>(['claude', 'pi'])`

  `index.ts`, `scan.ts`, `sync.ts` and `ledger-store.ts` use `ALL_SOURCES` in place of their local `['claude', 'codex']` lists.

- [ ] **Step 1: Write the failing tests**
  - CLI `run(['status', '--source', 'pi'])` and `--source opencode` are accepted: no "Unsupported --source" error.
  - `--source gemini` still errors. Its message lists `claude, codex, pi or opencode`.
  - A ledger file containing an entry with `source: 'pi'` loads without being moved to `.bak`.
  - Worker: an ingest entry with `source: 'opencode'` returns 200 and is stored. `source: 'gemini'` is still rejected (400).
  - Worker, in `legacy-supersede.test.ts`, reusing its helpers with source `'pi'`: a legacy `pi` row with session id `0199…uuid` is superseded by a new upload whose bucket has `source: 'pi'` and `legacyIds: ['0199…uuid']`. The headline counts the usage once.
  - Dashboard: `providerLabel('pi') === 'Pi'`, `providerLabel('opencode') === 'OpenCode'`. The FilterBar's source options with no data are, in order, `Claude Code, Codex, Pi, OpenCode`.

- [ ] **Step 2: Run them; they fail** (unsupported source, picklist rejection, labels missing).

- [ ] **Step 3: Implement**
  - `LABELS` gains `pi: "Pi", opencode: "OpenCode"`.
  - `ORDER = ["claude", "codex", "pi", "opencode"]`.
  - FilterBar seeds `"claude", "codex", "pi", "opencode"`.
  - Help line: `--source <source>   Only read and upload one source: claude, codex, pi or opencode (sync, status)`.
  - Help title: `sync local Claude Code, Codex, Pi and OpenCode usage…`.
  - Update the `parseSources` doc comment.

- [ ] **Step 4: Run all three suites; they pass.**

- [ ] **Step 5: Commit** `feat: accept pi and opencode as usage sources`

---

### Task 2: Pi log parser

**Files:**
- Create: `cli/src/usage/pi.ts`
- Modify: `cli/src/usage/files.ts` (add `piRoots`)
- Modify: `cli/src/usage/project.ts` (`legacyIdsFor`)
- Test: `cli/test/usage/pi.test.ts`, `cli/test/usage/files.test.ts`

**Interfaces:**
- Consumes: `Source`, `UsageRecord`, `TokenTotals` (Task 1); `isObject` and `parseTimestampMs` from `parse-helpers.ts`.
- Produces:
  - `export function piRoots(env?: NodeJS.ProcessEnv, home?: string): string[]` in `files.ts`. Returns `[join($PI_CODING_AGENT_DIR, 'sessions')]` when that variable is set and non-blank, else `[join(home, '.pi', 'agent', 'sessions')]`.
  - `export function piSessionId(path: string): string` in `pi.ts`. It takes the basename without `.jsonl`, then the part after the first `_`, or the whole stem when there is no `_`.
  - `export function createPiParser(sessionId: string): (line: string) => UsageRecord[]` in `pi.ts`. It is stateful for one whole-file read: the `type: 'session'` header line sets the cwd used by later replies.
  - `legacyIdsFor('pi', sessionId, path)` returns `sessionId ? [sessionId] : []`.

- [ ] **Step 1: Write the failing tests** (fixture lines built in the test, shaped as in the spec's "Data found" section)
  - `piSessionId('/x/--a--/2026-10-08T11-44-32-796Z_01a11b54-501b-7667-a4f2-7c59ee5b6f82.jsonl') === '01a11b54-501b-7667-a4f2-7c59ee5b6f82'`. `piSessionId('/x/plain.jsonl') === 'plain'`.
  - Header `{type:'session', cwd:'/w'}`, then an assistant message with `usage {input:9879, output:207, cacheRead:24960, cacheWrite:3, reasoning:8}`, `model:'gpt-6.1-sol'`, `responseId:'resp_1'`, `message.timestamp: 1791460549663`, line `timestamp:'2026-10-08T11:55:49.652Z'`. That yields one record:
    - `{source:'pi', model:'gpt-6.1-sol', cwd:'/w', sessionId:<given>, speed:'standard', requests:1}`;
    - `timestampMs: Date.parse('2026-10-08T11:55:49.652Z')`;
    - tokens `{input:9879, cacheRead:24960, cacheWrite5m:3, cacheWrite1h:0, output:207, reasoning:8}`;
    - `dedupeKey: 'pi:resp_1:1791460549663'`.
  - With no line `timestamp`, `message.timestamp` (ms) is used.
  - With no `responseId`, `dedupeKey` starts with `'pi:h:'`. Two replies with identical (message.timestamp, model, input, output, cacheRead, cacheWrite) get the same key; changing `output` changes it.
  - User, system and toolResult messages, `model_change`, `thinking_level_change` and `context_edit` lines yield nothing.
  - Review Focus 4: non-JSON lines, `usage: null`, string token values, a negative token, a missing model, and an all-zero usage never throw. String and negative values become 0. A missing model or an all-zero usage yields no record. Replies before any header get cwd `''`.
  - `piRoots({PI_CODING_AGENT_DIR: '/p'}, '/h')` equals `[join('/p','sessions')]`, and `piRoots({}, '/h')` equals `[join('/h','.pi','agent','sessions')]`.
  - `legacyIdsFor('pi', 'abc', '/x/t_abc.jsonl')` equals `['abc']`.

- [ ] **Step 2: Run** `cd cli && mise exec pnpm@10 -- pnpm vitest run test/usage/pi.test.ts test/usage/files.test.ts`. They fail: the module is missing.

- [ ] **Step 3: Implement `pi.ts`, `piRoots`, and the `legacyIdsFor` branch.**

  Token values follow `claude.ts`'s `tokenCount` (finite and > 0, truncated, else 0). Copy that helper into `parse-helpers.ts` and import it from both files rather than duplicating it.

  The no-id key is `'pi:h:' + sha256(JSON.stringify([messageTs, model, input, output, cacheRead, cacheWrite])).hex.slice(0, 32)`.

- [ ] **Step 4: Run; pass.**

- [ ] **Step 5: Commit** `feat(cli): Pi session log parser`

---

### Task 3: Pi in the scan, with shared first-wins dedupe

**Files:**
- Modify: `cli/src/usage/ledger.ts` (lines 211 and 526: `source !== 'claude'` becomes `!DEDUPED_SOURCES.has(source)`; doc comments say "deduped" where they mean it)
- Modify: `cli/src/usage/scan.ts` (Pi targets; `prepare`, `apply` and `rederive` generalized)
- Modify: `cli/test/usage-fixtures.ts` (add `writePiFile`; `logEnv` also returns `PI_CODING_AGENT_DIR`)
- Test: `cli/test/usage/scan.test.ts`, `cli/test/sync.test.ts`

**Interfaces:**
- Consumes: `piRoots`, `createPiParser`, `piSessionId` (Task 2); `DEDUPED_SOURCES`, `ALL_SOURCES` (Task 1).
- Produces:
  - `writePiFile(home: string, name: string, o: { cwd?: string; replies: Array<{ responseId?: string; ts: number; output?: number }>; header?: boolean; trailingNewline?: boolean }): string` in `usage-fixtures.ts`.
  - `logEnv(home)` returns `{ CLAUDE_CONFIG_DIR, CODEX_HOME, PI_CODING_AGENT_DIR }`. `OPENCODE_DATA_DIR` is added in Task 5.

**Scan rules:**
- Pi targets come from `listLogFiles(piRoots(...), ['.jsonl'], listFailed)`, minus any path containing a `subagent-artifacts` segment. The file id is the path, as for Claude.
- `prepare` for Pi:
  - The line handler is `createPiParser(piSessionId(path))`.
  - `readLines` is called with `appendable: false`, so a Pi file is never appended to.
  - `prepare`'s Claude-only re-read on an already-owned key doesn't apply, since a Pi read is always whole.
- `apply` and `rederive`: every `source === 'claude'` ownership check becomes `DEDUPED_SOURCES.has(source)`. The re-derive pass collects the targets and live entries of every deduped source and keeps first-wins by seq across both.
- The pass runs only when the scan includes every deduped source. Otherwise it waits, keeping today's "without Claude, a pending re-derive waits" rule.

- [ ] **Step 1: Write the failing tests**
  - Two Pi files, both with reply `resp_1` (same timestamp) plus one unique reply each. The usage uploaded through `SimServer` counts `resp_1` once, under the earlier-discovered file. That holds in both orders: write file A then B, and B then A, on a fresh ledger each time, using the existing discovery-order helpers.
  - Deleting the owning Pi file keeps the copy suppressed until the tombstone expires. After `now + TOMBSTONE_MS` and a sync, the surviving copy counts it, and usage is counted exactly once overall. Mirror the existing C2 test for Claude.
  - A Claude key and a Pi key with the same raw string never suppress each other.
  - Review Focus 3: a Pi file whose last reply has no trailing newline. The first scan counts only the finished replies. After the newline is appended, the next scan counts the last reply once.
  - Changing a Pi file re-reads it whole: append a reply, and the result equals a fresh full scan's bucket set.
  - `--source pi` reads only Pi files. A pending re-derive with `sources: ['pi']` stays pending (`ledger.rederivePending()` is still true).
  - The bucket's `legacyIds` is `[uuid]` (checked on the wire through `recordingFetch`).
  - A file under `sessions/x/subagent-artifacts/` is not read.

- [ ] **Step 2: Run** `scan.test.ts` and `sync.test.ts`; the new tests fail.

- [ ] **Step 3: Implement the scan rules above.**

- [ ] **Step 4: Run the whole CLI suite** (`cd cli && mise exec pnpm@10 -- pnpm vitest run`). Everything passes, including every existing Claude dedupe and re-derive test, unchanged.

- [ ] **Step 5: Commit** `feat(cli): read Pi sessions, deduplicated first-wins with Claude's ownership code`

---

### Task 4: OpenCode database reader

**Files:**
- Create: `cli/src/usage/opencode.ts`
- Modify: `cli/src/usage/files.ts` (add `opencodeDbPath`)
- Test: `cli/test/usage/opencode.test.ts`, plus `cli/test/opencode-fixture.ts` (builds fixture databases with `node:sqlite` in a temp dir)

**Interfaces:**
- Consumes: `UsageRecord`, `FileCursor`.
- Produces:
  - `export function opencodeDbPath(env?: NodeJS.ProcessEnv, home?: string): string | null` in `files.ts`. Directory: the first non-blank entry of comma-separated `OPENCODE_DATA_DIR`; else `join(XDG_DATA_HOME, 'opencode')` when `XDG_DATA_HOME` is absolute (`path.isAbsolute`); else `join(home, '.local', 'share', 'opencode')`. Returns `<dir>/opencode.db` if it exists, else the first `opencode-*.db` in sorted order, else `null`.
  - In `opencode.ts`:
    ```ts
    export type SqliteModule = { DatabaseSync: new (path: string, opts: { readOnly: boolean }) => SqliteDb };
    /** `process.getBuiltinModule('node:sqlite')` with its ExperimentalWarning suppressed; null when this Node lacks it. */
    export function loadSqlite(): SqliteModule | null;
    export interface OpenCodeSession { id: string; cwd: string; signature: FileCursor }
    export interface OpenCodeDb {
      sessions(): OpenCodeSession[];
      records(sessionId: string): UsageRecord[];
      close(): void;
    }
    /** Throws if the file can't be opened or has neither known layout. */
    export function openOpenCodeDb(path: string, sqlite: SqliteModule): OpenCodeDb;
    ```
    (`SqliteDb` is the minimal structural type of `prepare(sql).all(...params)` and `close()` that the module uses.)

**Rules** (spec "OpenCode reader"):
- **Layout.** v2 when the table `session_message` exists. Old when only `message` exists, with optional `session`. Detect through `sqlite_master`. With neither, `openOpenCodeDb` throws.
- **v2 sessions:**
  - Take `session_v2(id, directory, fork_session_id, fork_boundary, time_updated)`.
  - For each session, compute the fork cutoff using the spec's `forks.rs` semantics.
  - Signature, over `session_message` rows with `type = 'assistant'` and `seq > cutoff`:
    - `size` = row count;
    - `mtimeMs` = max(session `time_updated`, max row `time_updated`);
    - `offset` = 0;
    - `head` = `sha256(\`${count}:${maxTime}:${maxSeq}:${cutoff ?? ''}\`).hex.slice(0, 16)`.
  - A session with no assistant rows still appears, with count 0.
- **v2 records:** rows with `type = 'assistant'` and `seq > cutoff`, parsed from `data`:
  - `model = data.model.id`;
  - `timestampMs = data.time.created`, falling back to the row's `time_created`;
  - `cwd` = the session's `directory`;
  - `sessionId` = the session id;
  - tokens: `input → input`, `cache.read → cacheRead`, `cache.write → cacheWrite5m`, `output + reasoning → output`, `reasoning → reasoning`, each through `tokenCount`;
  - `dedupeKey: null`, `source: 'opencode'`, `speed: 'standard'`, `requests: 1`.
  - Skip a row with `data.model.providerID === 'claude-agent'`, all-zero billed tokens, no model, or unparseable JSON.
- **Old layout:**
  - Sessions are the distinct `message.session_id`. The signature is computed over all of a session's messages (no seq, so cutoff `''`).
  - Records come from rows whose `data.role === 'assistant'`: `model = data.modelID`, `providerID = data.providerID`, `cwd = data.path.cwd`, `timestampMs = data.time.created`. Token mapping as in v2.
- Queries use bound parameters and never interpolate ids.

- [ ] **Step 1: Write the failing tests.** The fixture builder creates both layouts with the columns the spec lists.
  - **v2 basic:** two sessions. Rows: `assistant` (tokens `{input:8560, output:71, reasoning:5, cache:{read:10, write:2}}`, `model {id:'gpt-x', providerID:'openai'}`), `user`, `idle`, then a second `assistant`. They yield 2 records for the session. The first has tokens `{input:8560, cacheRead:10, cacheWrite5m:2, cacheWrite1h:0, output:76, reasoning:5}`, model `'gpt-x'`, and cwd equal to the session directory.
  - **Signature:**
    - unchanged when the database is re-opened without changes;
    - changes when an assistant row is added to that session;
    - doesn't change for other sessions when one session changes;
    - changes when an existing row's `time_updated` increases.
  - **Fork `through`:** the parent has assistant rows at seq 3, 7 and 9; the fork has copies at seq 3 and 7 plus its own row at seq 12; the boundary is `{"type":"through","messageID":<parent seq-7 id>}`. The fork yields only the seq-12 record.
  - **Fork `before`** with the boundary at parent seq 9: the cutoff is 7. Copies at seq ≤ 7 are skipped and the rest kept.
  - **Unresolvable boundary** (parent missing): every fork row counts.
  - `claude-agent` rows are skipped, and so are all-zero rows.
  - The old layout produces the same records for equivalent data.
  - **Review Focus 1:**
    - A second connection holding an open write transaction with an uncommitted insert: `openOpenCodeDb` reads the committed rows only and doesn't throw. Set WAL with `PRAGMA journal_mode=WAL` on the fixture.
    - A file containing `not a database` makes `openOpenCodeDb` throw.
  - **Review Focus 5:**
    - `opencodeDbPath({XDG_DATA_HOME: 'rel'}, home)` ignores the relative path and uses `home/.local/share/opencode`.
    - An `OPENCODE_DATA_DIR` pointing at an empty dir returns `null`.
    - `opencode-beta.db` is found when `opencode.db` is absent.
  - `loadSqlite()` returns a module on this Node.

- [ ] **Step 2: Run** `test/usage/opencode.test.ts`; it fails because the module is missing.

- [ ] **Step 3: Implement `opencodeDbPath`, `loadSqlite` and `openOpenCodeDb`.**

  For `loadSqlite`, replace `process.emitWarning` while `getBuiltinModule` runs. Drop warnings whose type is `ExperimentalWarning` and whose message mentions SQLite, then restore `emitWarning` in `finally`.

- [ ] **Step 4: Run; pass.**

- [ ] **Step 5: Commit** `feat(cli): read OpenCode usage from its SQLite database`

---

### Task 5: OpenCode in the scan and sync

**Files:**
- Modify: `cli/src/usage/scan.ts` (an OpenCode pass alongside the file targets; drop rules)
- Modify: `cli/src/usage/project.ts` (`legacyIdsFor('opencode', …)` returns `sessionId ? [sessionId] : []`)
- Modify: `cli/test/usage-fixtures.ts` (`logEnv` adds `OPENCODE_DATA_DIR`)
- Test: `cli/test/usage/scan.test.ts`, `cli/test/sync.test.ts`, `cli/test/status.test.ts`

**Interfaces:**
- Consumes: `opencodeDbPath`, `loadSqlite`, `openOpenCodeDb`, `OpenCodeSession` (Task 4).
- Produces: `ScanOptions.sqlite?: SqliteModule | null`. Omitted means `loadSqlite()`; `null` means unavailable, for tests. This mirrors `zstd`.

**Scan rules:**
- When `sources` includes `'opencode'` and `opencodeDbPath` returns a path, open the database once per scan:
  1. For each session, the file id is `opencode:<id>` and the path is the database path. Call `ledger.discover(...)` in sorted id order, together with the file targets.
  2. When the entry's cursor equals the signature (`size`, `mtimeMs` and `head` all equal) and `!needsFullRead`, the session is unchanged.
  3. Otherwise build a `Prepared { kind: 'full', records: db.records(id), cursor: signature }` and apply it with `replaceFile`. `filesRead` counts it.
- Close the database in `finally`.
- If `loadSqlite()` is null, or opening or reading throws:
  - log one line, `Skipped OpenCode usage: <reason>`;
  - `filesSkipped++`;
  - leave every OpenCode entry untouched, with no reads and no drops.
- **Drop rule** (`dropGone`): an `opencode:` entry counts as gone only when this scan read the database successfully and the session isn't among its sessions. The existing "dirty with buckets waits" guard still applies. Entries of other sources keep the `isGone(path)` rule.
- Compaction works unchanged: `cursor.mtimeMs` is the session's last activity.

- [ ] **Step 1: Write the failing tests** (fixture database under the temp home through `OPENCODE_DATA_DIR`)
  - A first sync uploads one file per session. Each file's buckets have `source: 'opencode'` and `legacyIds: [<ses id>]`, and `projectPath` is the encoded session directory.
  - With no changes, a second sync sends nothing and `filesRead` is 0.
  - Adding a row to one session re-uploads only that session's file.
  - Deleting a session from the database: the next sync drops its entry. Its server rows are kept, as for a deleted log file, and nothing is dirty.
  - **Review Focus 1:** replace the database with garbage bytes. The sync logs `Skipped OpenCode usage:`, keeps every OpenCode entry (`ledger.file('opencode:…')` still defined), drops nothing, and still uploads Claude changes made in the same run.
  - **Review Focus 2:** with `scan: { sqlite: null }`, Claude, Codex and Pi usage sync normally, OpenCode is skipped with the log line, and existing OpenCode entries are kept.
  - `--source opencode` opens only the database. `--source claude` never opens it: pass a `sqlite` stub that throws if used.
  - `status` counts OpenCode sessions not yet uploaded.
  - **Rescan:** `--rescan` re-reads every OpenCode session and re-uploads them.

- [ ] **Step 2: Run; the new tests fail.**

- [ ] **Step 3: Implement the scan rules above.**

- [ ] **Step 4: Run the whole CLI suite; it passes.**

- [ ] **Step 5: Commit** `feat(cli): sync OpenCode sessions, one ledger entry per session`

---

### Task 6: Bundle, docs, and a real-data check

**Files:**
- Modify: `cli/test/bundle.test.ts`
- Modify: `README.md` (supported sources, where each is read from, env overrides: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, `OPENCODE_DATA_DIR`, `XDG_DATA_HOME`)
- Modify: `docs/DEPLOY.md` (only where it names the supported sources)
- Modify: the scratchpad dry-run script, if it hard-codes sources

**Interfaces:** none new.

- [ ] **Step 1: Bundle test.** The built bundle (`build:bundle`) contains the string `getBuiltinModule` and no inlined SQLite code. Running it with `--help` lists all four sources.

- [ ] **Step 2: Run the bundle test; it passes.**

- [ ] **Step 3: Update the README and DEPLOY docs.**

- [ ] **Step 4: Read-only real-data smoke check.**
  - Run a status-only scan against the real `~/.pi` and `~/.local/share/opencode`. Write to a ledger in the scratchpad, with no server and no upload, e.g. a small `tsx` script calling `scanAll` with a temp `Ledger`.
  - Record the per-source record counts. Expect:
    - Pi: 333 replies across 6 files;
    - OpenCode: about 238 assistant rows minus all-zero rows, across 38 sessions, with models `auto`, `gemma12` and `gemma-4-e4b-it-qat`.
  - Never write inside `~/.pi` or `~/.local/share/opencode`.

- [ ] **Step 5: Run all three suites, the dashboard build and `astro check`. Restore `dashboard/dist`.**

- [ ] **Step 6: Commit** `docs: Pi and OpenCode sources`
