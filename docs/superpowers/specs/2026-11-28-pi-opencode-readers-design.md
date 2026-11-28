# Pi and OpenCode readers — design

Builds on `2026-11-28-own-usage-reader-design.md` (the Claude/Codex reader, branch
`feat/own-usage-reader`, PR #19). Rulings R1–R52 in
`.superpowers/sdd/2026-11-28-own-usage-reader/progress.md` still apply.

## Why

Replacing ccusage dropped every source but Claude Code and Codex. The user has Pi and OpenCode
installed on their machines and uses them a little; their usage should keep showing up on the
Usage page next to Claude and Codex, from all three OSes (Windows to a lesser extent).

## Goals

- `ccusage-cloud sync` reads Pi and OpenCode usage on macOS, Linux and Windows, incrementally,
  alongside Claude and Codex, and uploads it through the same ledger and ingest contract.
- New Pi/OpenCode rows supersede the legacy ccusage rows for the same sessions, so history is
  not counted twice.
- Copied history in forked sessions is counted once.
- The dashboard shows them as "Pi" and "OpenCode".

## Non-goals

- OpenCode's pre-SQLite JSON storage (`storage/message/**/*.json`). The user's installs use the
  SQLite database; old JSON-only installs are already covered by legacy rows.
- Pi named stores (`omp`, ccusage's `pi.stores` config) and `subagent-artifacts/`.
- Using the cost a tool records. Speed tiers for either tool (neither records one).
- Any other ccusage source (Gemini, Copilot, Amp, …).

## Anti-goals

- Counting a forked session's copied replies twice, or counting legacy and new rows together.
- Writing to, locking, or blocking OpenCode's database while OpenCode is running.
- A native dependency (no `better-sqlite3`): the CLI stays a single bundled `cli.js`.

## Decisions (user's)

- **Cost: option A.** Priced at query time from the LiteLLM table like Claude/Codex. Models the
  table doesn't list (the user's local `router/auto`, `lms/gemma12`) show as Unpriced, not $0.
- **OpenCode unit: one ledger entry per OpenCode session** (approach 1), not one for the whole
  database.
- **Pi dedupe: first-wins by reply id** (approach 1), reusing the Claude ownership machinery, not
  ccusage's parent-prefix matching.
- **No speed tier:** both count as `standard` (as for Codex turns without one).

## Approaches considered

- **OpenCode unit.** (1) Entry per session, change-detected per session — picked: matches the
  per-file mirror, a new session never re-sends old ones. (2) Whole database as one entry — less
  code, but every use re-uploads all OpenCode history, and the `-wal` side file means the db's own
  mtime isn't a reliable change signal.
- **Pi forks.** (1) Reply-id first-wins via the existing ownership/re-derive code — picked:
  reviewed code, no dependence on the parent file still existing. (2) Read the parent named in
  the fork header and drop matching leading replies (ccusage) — new logic that breaks when the
  parent is moved or deleted.
- **Cost.** (A) LiteLLM — picked, consistent and follows price updates. (B) Recorded cost — needs
  a cost column for two sources only and freezes old prices.

## Data found on the user's machine

- **Pi:** `~/.pi/agent/sessions/<encoded-cwd>/<ISO-ish timestamp>_<uuid>.jsonl`. Line 1 is
  `{"type":"session","version":3,"id":<uuid>,"timestamp","cwd"}` (a fork's header also carries
  `parentSession`). Replies are `{"type":"message","timestamp":<ISO>,"message":{"role":
  "assistant","provider","model","responseId","timestamp":<ms>,"usage":{"input","output",
  "cacheRead","cacheWrite","reasoning","totalTokens","cost":{…}}}}`. `input` excludes cached
  input; `output` already includes `reasoning` (input+output+cacheRead+cacheWrite = totalTokens).
  Other line types (`model_change`, `thinking_level_change`, `context_edit`, user/system
  messages) carry no usage. No `serviceTier` field.
- **OpenCode:** `~/.local/share/opencode/opencode.db` (SQLite, WAL). Tables used:
  - `session_v2(id, directory, parent_id, fork_session_id, fork_boundary, time_updated, …)`.
  - `session_message(id, session_id, type, seq, time_created, time_updated, data)`; usage is on
    `type = 'assistant'` rows: `data.model.{id, providerID}`, `data.time.created` (ms),
    `data.tokens.{input, output, reasoning, cache.{read, write}}`, `data.cost`. Reasoning is
    **separate** from `output` here.
  - Older SQLite layouts have `session`/`message(id, session_id, data)` instead (ccusage reads
    both).

## Design

### Sources and plumbing

- `Source` becomes `'claude' | 'codex' | 'pi' | 'opencode'` in the CLI (`types.ts`, ledger-store
  validation, `--source`, scan/sync defaults) and in the worker's ingest schema
  (`schema.ts` picklist). The `usage_hourly.source` column already holds free text; no migration.
- The dashboard adds labels `pi → "Pi"`, `opencode → "OpenCode"` and puts them after Claude and
  Codex in `ORDER`. Colors and glyphs already exist.
- Records carry the model id without a provider prefix: Pi's `message.model`, OpenCode's
  `data.model.id` (as ccusage does). Pricing resolves it exactly as for Claude/Codex.

### Pi reader (`cli/src/usage/pi.ts`)

- **Roots:** `$PI_CODING_AGENT_DIR/sessions` if set (Pi's own override), else
  `~/.pi/agent/sessions`, on every OS (`os.homedir()`). Listed with `listLogFiles(['.jsonl'])`,
  skipping any path with a `subagent-artifacts` directory segment.
- **File id:** `pi:<path>` (the entry's `path` and legacy ids use the bare path): Codex keys a
  rollout without a uuid by its bare path, and `CODEX_HOME` may name the same directory as
  `PI_CODING_AGENT_DIR` (final review I3). Read with `readLines` with `appendable: false`: a changed
  Pi file is always read whole (they are small), so the header's `cwd` is always seen and no
  parser state is persisted. *Planning call.*
- **Records:** one per assistant `message` line with a `usage` object. Timestamp: the line's ISO
  `timestamp`, else `message.timestamp` (ms). Tokens: `input → input`, `cacheRead → cacheRead`,
  `cacheWrite → cacheWrite5m`, `output → output`, `reasoning → reasoning` (informational).
  Negative/non-finite values become 0; a reply with all-zero billed tokens is dropped.
  `speed: 'standard'`, `requests: 1`.
- **Session id:** the file stem after the first `_` (ccusage's id, so legacy rows match), or the
  whole stem when it has none. `legacyIdsFor('pi', …)` returns `[sessionId]`.
- **Dedupe key:** `pi:` + `responseId` + `:` + `message.timestamp` (a fork copies the message
  object verbatim, so both match; the timestamp guards against an endpoint that reuses or blanks
  ids). Without a `responseId`: `pi:` + sha of `(message.timestamp, model, input, output,
  cacheRead, cacheWrite)`. *Builder-check call:* on the user's data all 333 replies have a
  unique `responseId`. The ledger's ownership code (today
  gated on `source === 'claude'`) applies to every **deduped source**: `claude` and `pi`. Keys are
  namespaced by the prefix, so the two never collide. Re-derive state (R47) is per deduped
  source: the pending flag, tombstones and retired keys each carry their source (ledgers saved
  before this have only Claude's), and a scan re-derives each pending source it reads, over that
  source's files only; `--source pi` or `--source claude` settles its own (final review I2).
  Same-key replies within one read merge by max, as for Claude.

### OpenCode reader (`cli/src/usage/opencode.ts`)

- **Database:** `$OPENCODE_DATA_DIR` (first entry if comma-separated) else
  `$XDG_DATA_HOME/opencode` when that is an absolute path, else `~/.local/share/opencode` on
  every OS. File: `opencode.db`, else the first `opencode-*.db` in sorted order. Missing → no
  OpenCode usage, no error.
- **Opening:** `node:sqlite` `DatabaseSync(path, { readOnly: true })`, closed in `finally`.
  A scan's queries (listing, signatures, rows) all run in one read transaction (`BEGIN` … `ROLLBACK`),
  so they see one snapshot: a session deleted mid-scan is still read whole this scan and dropped
  by the next, never uploaded as an empty replacement (final review C1).
  Available unflagged in our minimum Node (22.15); its ExperimentalWarning is suppressed for that
  one import. A locked/busy/corrupt database skips OpenCode for this scan with one log line
  (entries keep their state, nothing is dropped).
- **Entries:** one per session, file id `opencode:<session id>`, `path` = the database path.
  The cursor stores a per-session signature instead of byte offsets: `size` = assistant row
  count, `mtimeMs` = max(`session.time_updated`, max message `time_updated`), `offset` = 0,
  `head` = 16-hex hash of (count, max time, max seq). Equal signature → unchanged. Changed → the
  session's rows are read and the entry is replaced whole (no appends). `COLD_MS` compaction then
  works from `mtimeMs` unchanged.
- **Records:** one per `assistant` row with token data. `model = data.model.id`
  (`data.modelID` in the old layout), timestamp `data.time.created`, `cwd` = the session's
  `directory` (old layout: `data.path.cwd`). Tokens: `input → input`, `cache.read → cacheRead`,
  `cache.write → cacheWrite5m`, `output + reasoning → output`, `reasoning → reasoning`.
  All-zero rows dropped. Rows with `providerID = 'claude-agent'` are skipped (Claude Code's own
  logs count them). `requests: 1` per row.
- **One row is one model call** (checked on the user's database): in the v2 layout each tool-loop
  step is its own `assistant` row (`finish: "tool-calls"` then `"stop"`), and per-session row
  sums equal `session_v2.tokens_*` except where messages were since removed (seq gaps from undo/
  revert) and a few hundred tokens per session that no row carries (likely title generation).
  *Call:* count rows only, as ccusage did; usage of removed messages is not recovered.
- **Forks:** rows a fork copied from its source are skipped using `fork_boundary`, with
  ccusage's semantics (`rust/adapters/opencode/src/loader/forks.rs`): copies get new message ids
  and keep their seq; `fork_boundary` is JSON `{type, messageID}`; look up that message's seq in
  the parent (`fork_session_id`); `through` → cutoff = that seq, `before` → cutoff = the parent's
  max seq below it; fork rows with `seq <= cutoff` are skipped. The ledger entry keeps the last
  resolved `{boundary, cutoff}` (through compaction too): once the same boundary stops resolving
  (parent or message deleted, its server rows kept) the stored cutoff is used for the signature
  and the rows, so the copies are never counted twice; a new boundary that resolves replaces it.
  A boundary never resolved means no cutoff (final review I1). Child (subagent) sessions are real usage and are counted.
- **Session id / legacy:** the `ses_…` id; `legacyIdsFor('opencode', …)` returns `[sessionId]`.
- **Gone sessions:** a session absent from a database that was read successfully is treated like
  a gone file (`dropFile`, tombstoned); if the database itself can't be read, nothing is dropped.
- **Old layout:** when `session_message` is missing, read `message` + `session` with the same
  mapping. Sessions are the union of `session` ids and message `session_id`s, so a session row
  left without messages is listed with count 0 and uploads an empty replacement (final review I4). Covered by a synthetic fixture only.

### Scan integration

- `scanAll` builds Pi targets like Claude's, and OpenCode targets from one database read per
  scan. OpenCode doesn't go through `readLines`; it has its own prepare step producing the same
  `Prepared` shape (`kind: 'full'`).
- `--source pi|opencode` and the defaults (all four) follow R44. `status` lists all four.
- Progress logging, malformed-timestamp counting and the lock file are unchanged.

### Legacy overlap (calls, same as Claude/Codex today)

- Legacy rows are superseded through the `legacyIds` on a session's buckets. A session that
  yields no buckets (all `claude-agent`, or every Pi reply owned by an earlier file) supersedes
  nothing, so its legacy row stays. Accepted: the user's data has no such session, and Claude
  and Codex already behave this way.
- The chart's per-(device, source, day) top-up from legacy `usage_daily` applies unchanged. For
  Pi, ccusage used Pi's recorded cost, so old days can show a slightly different cost on the
  chart than in the breakdowns. Accepted.

### Docs

README (supported sources, paths, env overrides), DEPLOY.md if it lists sources, and the CLI
`--help` text. No new third-party notice: nothing is copied from ccusage; its behavior is the
reference only.

## Testing

- Fixtures written by hand from the shapes above (no real user data in the repo).
- Pi: parsing, stem→session id, append with stored cwd, fork dedupe across two files in both
  discovery orders, re-derive after the parent is deleted, Windows-style paths.
- OpenCode: a fixture DB built in the test with `node:sqlite` (both layouts), unchanged detection,
  a new message re-reads only its session, fork cutoff, `claude-agent` skip, missing db, locked/
  corrupt db skipped without drops, gone session dropped.
- Worker: ingest accepts `pi`/`opencode`; legacy `pi`/`opencode` rows are superseded by matching
  ids.
- Dashboard: labels and order.
- CI matrix already covers ubuntu/macos/windows × Node 22.15/LTS.

## Left to the builder

- Exact `fork_boundary` parsing (follow ccusage's loader).
- How the ownership gate is generalized (a `DEDUPED_SOURCES` set is the expected shape).
- Where the OpenCode prepare step lives (its own module, called from `scan.ts`).
