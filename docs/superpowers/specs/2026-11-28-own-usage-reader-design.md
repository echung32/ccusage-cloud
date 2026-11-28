# Own usage reader + T3-style Usage page

## Intent and why

The user likes how T3 Code's **Usage** page presents AI usage (reference screenshots: Cost and Tokens modes, dark theme) and wants ccusage-cloud's dashboard to look and read the same way. The two differences:

- it shows **all history**, not just 90 days;
- it combines **every device** the user runs (macOS, Linux and, less often, Windows).

ccusage, the data source today, can't supply several of T3's figures. It has no fast/priority speed, no split of 1-hour vs 5-minute cache writes, no per-hour timing, and no Codex project path. The user chose to **replace ccusage with our own log reader** for the two tools they actually use, **Claude Code and Codex**, to get that flexibility.

Reference implementation: T3 Code, the public repo `pingdotgg/t3code` on `main`. The relevant files are:

- `apps/server/src/usage/{UsageService,usageAggregation,usagePricing}.ts`
- `apps/web/src/components/usage/*`
- `packages/shared/src/{usageMerge,usageFormat}.ts`
- `docs/user/usage.md`

Copies are in the session scratchpad. Re-fetch them with `gh api repos/pingdotgg/t3code/contents/<path>`. This is **not** a pixel copy of T3 branding: no T3 logos and no product name. We reproduce the layout, metric definitions and formatting.

## Goals

1. **CLI reader.** A Node-only CLI reader for Claude Code and Codex logs that works on macOS, Linux and Windows, with no external binaries.
2. **Per-request detail.** It captures every request's model, timestamp, session, project, speed (standard / fast / ultrafast) and tokens by type: uncached input, cache read, cache write 5m, cache write 1h, output, with reasoning noted.
3. **Incremental sync.** It does not re-read ~5 GB of logs on every sync.
4. **Hourly UTC storage.** The server stores usage in **hourly UTC buckets**, so the browser can show Past 24h by hour and all other ranges by local day.
5. **Query-time pricing.** New-reader usage is priced at query time from LiteLLM's price table, held in D1 and refreshed daily, so a newly listed model gets priced retroactively. Legacy ccusage rows keep their stored ccusage cost (see §4).
6. **Keep legacy history.** History already uploaded by ccusage is kept and shown. Claude Code deletes transcripts: this machine's Claude logs mostly start 2026-10-09, plus a few stray older files. The cloud copy is the only record of older usage.
7. **T3-style Usage page.** A Usage page that matches T3's layout and metrics, with an **All time** range (the default).

## Non-goals

- Sources other than Claude Code and Codex in the new reader. Legacy rows from other sources (pi, opencode, …) stay visible.
- A Limits tab. We have no rate-limit data.
- Per-model price overrides and "map to" aliases (T3 has them; later maybe).
- Group or multi-user features (removed in #18).
- Merging the uncommitted `fix/codex-project-path` work. The user won't merge it; its findings are folded in here.

## Anti-goals (failure even if it "works")

- **Double counting.** Showing the same usage twice where legacy ccusage rows and new rows overlap.
- **Losing pre-cutoff history.** Dropping or overwriting history that exists only in the cloud.
- **Re-reading everything.** A sync that re-reads every log file each time, or that crashes on one malformed line or file.
- **Platform-specific code.** Anything that assumes `/` separators, POSIX-only APIs or LF-only line endings.

## Constraints

- **Platforms.** macOS, Linux, Windows. Node **≥ 22.15**, needed for `zlib.zstdDecompressSync`, because Codex archives are `.jsonl.zst` (676 on this machine). On older Node, sync warns once and skips `.zst` files; it never crashes.
- **D1 per-request limits.** At most 1000 queries per Worker request on paid plans, 50 on free. Each ingest batch must be one or a few multi-row statements (`INSERT … SELECT … FROM json_each(?)`), never one statement per row.
- **Keep existing pieces.** These continue to work: the auth gateway, device tokens, enrollment one-liners (`i.sh`/`i.ps1`), CLI self-update (#16), read-API rate limits (#15) and `--redact-projects` hashing.
- **Old CLIs.** CLIs not yet self-updated keep posting to the old `/ingest` and `/ingest/daily` endpoints. Those endpoints stay working; the cutoff rule below keeps that data from double counting.

## Approaches considered

1. **Own reader, hourly buckets, query-time pricing.** *(Chosen by the user.)* Every T3 panel is possible. Hour granularity gives Past 24h and accurate local days. The cost is the largest change: reader, storage, migration and page.
2. **Own reader, same per-session upload.** Less server work, but it cannot do hourly charts, and a multi-day session lands on one day.
3. **Keep ccusage plus a speed-only side scan.** Cheapest, but it keeps the ccusage dependency the user wants to drop.

Within approach 1, **pricing location** was my call:

- **Query time in the Worker (chosen).** One table, automatic re-pricing when LiteLLM adds a model, Legacy rows keep ccusage's stored cost; ccusage priced them from LiteLLM too, so the difference is small.
- **Rejected: price in the CLI at sync time.** Prices would freeze per device and unpriced models would stay unpriced.

## Design

### 1. CLI reader (`cli/src/readers/`)

**Locating logs.** All paths use `node:path` `join` and `os.homedir()`.

- **Claude.** For each root in `CLAUDE_CONFIG_DIR` (comma-separated), or by default both `~/.claude` and `~/.config/claude`, scan `<root>/projects/**/*.jsonl` recursively. That includes `<session>/subagents/*.jsonl` sidechains (411 here).
- **Codex.** Scan `$CODEX_HOME` (default `~/.codex`), under both `sessions/**` and `archived_sessions/**`, for `*.jsonl` and `*.jsonl.zst`. Most compressed rollouts (664 of 676 here) live in `sessions/`.
- **Codex file identity.** Codex compresses rollouts in place (`.jsonl` → `.jsonl.zst`) and moves them to `archived_sessions/`. So track each Codex file by its **rollout id** (the session/thread UUID from `session_meta`, which is also in the filename), not by its path. A file that was moved or compressed but has the same rollout id must not be counted again. Its buckets are recomputed and replaced, not added.

**Claude records.**

- Only lines with `type:"assistant"` that carry `message.usage` count.
- Fields: `timestamp`, `sessionId`, `cwd` (the project), `message.model`, `message.id` + `requestId` (the dedupe key), `usage.speed`, and the usage token fields.
- Token mapping:
  - `input_tokens` → uncached
  - `cache_read_input_tokens` → cache read
  - `cache_creation.ephemeral_1h_input_tokens` → write 1h
  - remainder of `cache_creation_input_tokens` → write 5m
  - `output_tokens` → output
- Skip `<synthetic>` models.
- Dedupe across files on `messageId:requestId`. Resumed or forked transcripts copy records, so keep the max of each channel, as T3 does.
- Follow T3's treatment of `usage.iterations` (advisor calls become separate records under their model).

**Codex records.**

- Line 1 is `session_meta` (`id`, `cwd`).
- `turn_context` and `thread_settings_applied` give the current model and `service_tier`: `priority`/`fast` → fast, `ultrafast` → ultrafast.
- Turns with no recorded tier are counted as **standard**. This is the user's decision. About half of older rollouts have no tier, so Fast and Premium are understated for that period. The reader doesn't read T3's database, and it doesn't assume the current `config.toml` tier.
- `token_count` events give the usage. Codex input includes cached, so `uncached = input − cached − cache_write`. Reasoning is already inside output.
- Mirror T3's Codex parser for exact event shapes, including the cumulative vs last-turn token totals.

**Project path.** Use the raw `cwd`, encoded Claude-style (`/Users/x/repo` → `-Users-x-repo`, and Windows `C:\x\repo` → `C--x-repo`, i.e. every non-alphanumeric → `-`). One repo used from both tools then groups together. `--redact-projects` hashes the encoded path, as today.

**Robustness.**

- Parse line by line.
- Strip a trailing `\r`.
- Skip invalid JSON lines.
- A partial last line (file still being written) is not consumed. Its offset isn't advanced.
- Open files read-only. A file that errors is logged and skipped.

### 2. Incremental state and the local ledger

The per-device state lives in the existing config directory (`$XDG_CONFIG_HOME` or `~/.config/ccusage-cloud`, the same on Windows under `%USERPROFILE%`). It holds three things:

- **Per-file cursor.** `{path, size, mtimeMs, offset}`. Codex cursors are keyed by rollout id (see §1).
  - Plain `.jsonl`: resume at `offset` when `size ≥ offset` and the head is unchanged; otherwise re-read from 0.
  - `.zst`: re-read whole when size or mtime changes.
- **Dedupe keys** for Claude, compact hashes of `messageId:requestId`.
- **Bucket ledger.** Absolute token totals per bucket key `(source, hourUtc, sessionId, model, speed, projectPath)`, plus `requests` (model-call count, needed for context-tier pricing). Each bucket has a `dirty` flag.

Each sync:

1. Read new bytes.
2. Fold records into ledger buckets and mark them dirty.
3. Upload dirty buckets with **absolute values**, which keeps the upload idempotent on retry.
4. Clear dirty flags after the server acknowledges.

The storage format is the builder's call. JSON or `node:sqlite` both work, but it must stay under a few MB for years of use and be written atomically (temp file + rename, which also works on Windows).

**First sync** reads everything once. It's expected to be slow on 5 GB; show progress.

**`--rescan`** discards the cursors and ledger and rebuilds from local files. Already-uploaded buckets are overwritten with the same or corrected values. Buckets whose files were deleted locally stay on the server untouched.

### 3. Worker storage (migration `0004`)

**`usage_hourly`**, primary key `(user_id, device_id, source, hour, session_id, model, speed, project_path)`:

- `hour`: UTC ISO, `YYYY-MM-DDTHH`.
- Columns: `input`, `cache_read`, `cache_write_5m`, `cache_write_1h`, `output`, `reasoning`, `requests`, `updated_at`.
- Indexes: `(user_id, hour)` and `(user_id, device_id, source, hour)`.

**`sessions.superseded_at`** is a new nullable column on the legacy table. It is set when the new reader uploads the same session (see §4). Nothing is deleted.

**`prices`**, keyed `(model_key, speed)`:

- Per-token rates: `input`, `output`, `cache_read`, `cache_write_5m`, `cache_write_1h`.
- Optional context-tier threshold and tier rates.
- `updated_at`.

**Endpoints.**

- `POST /ingest/usage`: device token auth. It upserts up to N buckets per request (N chosen to fit D1 limits) via one `json_each` statement, then marks superseded legacy sessions.
- The upload includes, per session, its legacy ids (see §4).
- The old `/ingest` and `/ingest/daily` stay.

### 4. Legacy (ccusage) data and the cutoff rule

The existing `sessions` and `usage_daily` rows are **legacy**. *(My call: per-session matching, not a time cutoff. One stray old transcript would otherwise hide a month of cloud-only history.)*

**Sessions.**

- Each uploaded session carries the legacy ids ccusage would have used for it:
  - Claude: the session UUID.
  - Codex: the rollout file stem (`rollout-<timestamp>-<uuid>`) and its date-path form (`YYYY/MM/DD/rollout-…`).
- On ingest, the Worker sets `superseded_at` on legacy `sessions` rows with the same `(user, device, source)` and one of those ids, in the same batch statement.
- Totals, the provider list and the breakdowns count legacy sessions only where `superseded_at IS NULL`.
- New `usage_hourly` rows always count.

**Charts (daily).**

- For each `(device, source, UTC day)`, use the **larger** of the new-reader total and the legacy `usage_daily` total, separately for tokens and for cost.
- A fully re-read day gives roughly equal values, and the new data wins on detail.
- A day whose transcripts were partly deleted keeps the larger legacy figure, so nothing visibly disappears.
- Per-day speed and type detail comes only from new data.

**Effects.**

- Codex history (the files are never deleted) is fully re-read, so its legacy rows are superseded, and Codex projects become correct.
- Claude sessions whose files were deleted stay legacy.

**Accepted imprecision.**

- A legacy session that was split across several local files may stay partly double counted if the ids don't match. The builder logs any unmatched-but-overlapping cases during the first sync on this machine, as a check.
- Chart totals and headline totals can differ slightly on days with partial deletion.

How legacy rows feed each view:

| View | Legacy source | Notes |
|---|---|---|
| Charts | `usage_daily` | Accurate days, tokens and ccusage cost per source/device. UTC days; no local-time shift for legacy. |
| Totals, provider list, model and project breakdowns | `sessions` + `model_breakdowns` | Per-model token types are available. Cache write counts as 5m. |
| Cost | stored ccusage cost | Not re-priced. Cost-by-type for legacy is the type list-cost split scaled to that stored cost, as T3 does with reported costs. |
| Speed | — | Always Standard. |

No legacy rows are deleted or rewritten.

### 5. Pricing

**Refresh.**

- A Worker cron (daily) fetches `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json` and upserts `prices`.
- Ingest triggers an early refresh, at most hourly, when it sees a model with no `prices` row.
- Normalize keys like T3: lowercase, strip `[1m]`-style suffixes, and alias `provider/model` keys to their bare name, preferring first-party prefixes.

**Missing rates.**

- A missing cache-read or cache-write rate falls back to the input rate.
- A missing 1h-write rate falls back to the 5m-write rate.

**Fast and ultrafast rates.**

- Fast uses `provider_specific_entry.fast` × the standard rates, or else `*_priority` fields.
- Ultrafast uses `*_ultrafast` fields.
- If there's no fast rate, price at standard. That is T3's behavior.

**Context tiers.** For `*_above_272k_tokens`-style tiers, apply the tier rate to a bucket when its average prompt per request is above the threshold.

**Formulas.**

- `cost = Σ tokens_type × rate_type(speed)`
- `cacheSavings = cache_read × (input_rate − cache_read_rate)` at the bucket's speed
- `premium = cost(at speed) − cost(at standard)`

The SQL or Worker code computes these at query time by joining `prices`.

**Unpriced models.**

- Cost shows "Unpriced" in tables.
- The hero's info popover says what percentage of tokens is unpriced.

### 6. Read API

`GET /api/usage` takes:

- `from`, `to` (ISO, optional; omitted means all time)
- `resolution`: `hour` for Past 24h, `day` otherwise
- `tzOffset`: minutes, from the browser
- optional `devices[]` and `sources[]`

It returns, already merged with legacy:

- **`totals`:** sessions, processed, cachedInput, uncachedInput, cacheWrite, output, cost, cacheSavings, the four `costByType` values plus `other`, `costBySpeed` (standard/fast/ultrafast), `premium`, and unpricedShare.
- **`providers[]`:** source, sessions, tokens, cost.
- **`series[]`:** period × source → tokens, cost. Periods are zero-filled; local days are computed with `tzOffset`.
- **`models[]`:** model, source, tokens, cost, unpriced flag.
- **`days[]`:** day × source cost, plus total and tokens, for the Day tab.
- **`projects[]` and `devices[]`:** for the extra breakdown tabs.

Sessions are counted as distinct `(device, source, session_id)` across the range, not summed per bucket.

`/api/sessions` keeps working. It lists from `usage_hourly`, grouped by session, unioned with legacy sessions under the cutoff rule.

`/api/summary` can be removed once nothing calls it.

### 7. Dashboard: Usage page (`/`, replacing Overview)

The layout follows T3, as in the reference screenshots.

**Header bar.**

- Breadcrumb `Usage / All devices ▾ / All providers ▾`. The device and provider dropdowns are checkbox menus.
- Right side: a range segmented control **Past 24h | 7 days | 30 days | 90 days | All time** (default **All time**), then **Cost | Tokens**, then a refresh button.
- The controls collapse to selects on narrow screens.
- Keyboard shortcuts: C / T, and mod+Shift+1…5.
- The range is kept in the URL.

**Top area: hero and provider list.** Left column, ~18rem wide:

- The hero is cost or processed tokens in a large tabular figure.
- Under it: "N sessions · API estimate ⓘ".
- Provider rows have a colored dot, the provider icon (simple glyphs, not trademark logos) and the label, followed by sessions in small muted text, with the value on the right.
- The sub-line reads "X% of cost · Y tokens", or "X% of tokens · $Z" in Tokens mode.

**Top area: chart.** Right column.

- Title: "Daily cost", "Daily processed tokens", or the hourly equivalents.
- Hand-written SVG. One overlaid (not stacked) area per provider, each starting at 0, drawn largest first: fill opacity 0.12 plus a 2px stroke, with a monotone cubic curve.
- 4 "nice" y ticks; x labels at first, middle and last.
- Hover shows a crosshair and a tooltip with per-provider values and the total.
- **All time with more than 180 days switches to weekly points.** The title then says "Weekly …". This is my call, so years of data stay readable.

**Totals row.** Processed tokens, Cached input, Uncached input, Output, Cache savings.

**Share bars.**

- Tokens mode shows **Tokens by type** (Input, Cache read, Cache write, Output).
- Cost mode shows **Cost by type** (plus Other when ≥ $0.005) and, beside it, **Cost by speed** with "Premium $X". The speed bar shows only when fast or ultrafast is greater than 0.
- Bars are 8px tall with 2px gaps and grayscale ink mixes, as in T3, plus a legend.

**Breakdown.** Toggle **Model | Day | Project | Device**. Model and Day are as in T3; Project and Device are my additions, replacing the separate Projects, Devices and Sources & Models pages.

- **Model:** `#`, Model (provider icon, name, a 2px provider-colored bar scaled to the top row), Cost, Share, Tokens. Sorted by the active mode.
- **Day:** newest first, a cost column per provider, Total, Tokens. Paginated at 60 rows.

**Formatting** (T3's formatters):

- Tokens: K/M/B/T with 0–2 decimals, e.g. 9.76B, 76.5M.
- Money: `$5,369.33`.
- Percent: `<0.1%` / `>99.9%` / one decimal.
- Days: "Nov 28". Hours: "3 PM".

**Provider colors.**

| Provider | Color |
|---|---|
| Claude | `#d97757` |
| Codex | foreground ink |
| Pi | `#4d9f8a` |
| OpenCode | `#5b9bbd` |
| Other legacy sources | neutral grays |

**Theme and navigation.**

- Dark and light themes follow the system setting, with T3-like neutral surfaces, tabular numbers and the system font stack.
- Remaining pages are Usage, Sessions and Settings. They're restyled to the same theme, and the old warm or green theme is retired.
- **Empty, loading and error states** keep the existing behavior (loading dims numbers to 40% opacity).

### 8. CLI surface

- `sync` uses the new reader.
- Remove the `ccusage` dependency, `--ccusage-bin` and the `ccusage` PATH check, including from the enroll scripts' prerequisites.
- Keep `login`, `status` and self-update.
- Add `sync --rescan`.
- `status` shows the last sync, files tracked, and buckets pending.
- Raise the README, the enroll scripts and `engines` to Node ≥ 22.15.

### 9. Cross-platform verification

- Add GitHub Actions CI that runs CLI, worker and dashboard tests on `ubuntu-latest`, `macos-latest` and `windows-latest`, with Node 22.15 and current LTS.
- Reader tests use fixture logs with CRLF endings, Windows `cwd` values, a `.zst` archive, a truncated last line, a resumed or forked Claude transcript with duplicate requests, and Codex priority-tier turns.
- I can only run macOS locally. The CI matrix is the proof for Linux and Windows.

## Rollout

1. Deploy the Worker. Migration `0004` and the price cron go live, and the prices table is seeded on the first cron run or with a manual trigger.
2. Each device's CLI self-updates on its next sync. The first new sync reads all local logs and supersedes that device's matching legacy sessions.
3. Devices that never update keep feeding legacy rows, which count fully, since nothing supersedes them.

## Left to the builder

- Ledger file format and dedupe-key compaction.
- Ingest batch size.
- Exact SQL for query-time pricing (SQL joins vs pricing in Worker code after aggregation).
- Weekly-bucket edges.
- Component structure.
- Icon glyphs.
- How to stub LiteLLM in tests.
- Mirror T3's parsers for the exact Claude and Codex event shapes rather than re-deriving them.
