# ccusage-cloud

Aggregates per-device Claude Code, Codex, Pi and OpenCode usage into a private Cloudflare Worker and dashboard. The CLI reads the tools' own local session logs, totals token usage into hourly buckets, and uploads only those totals; the Worker prices them at API list prices. No external binary is needed.

Key properties:

- **Private by default** — your Worker, your data; nothing goes to a shared service.
- **Multi-device** — run `ccusage-cloud sync` on each machine; the dashboard shows combined usage.
- **Private personal workspace** — explore your own usage, projects, sessions, and devices. No group sharing or cross-account analytics.
- **History kept** — usage uploaded by earlier versions of the CLI stays visible. A session the new reader uploads again replaces its older copy, so nothing is counted twice.

---

## Prerequisites

| Requirement | Detail |
|---|---|
| Node.js | ≥ 22.15 (needed to read Codex's zstd-compressed `.jsonl.zst` archives; on older Node, `sync` warns and skips those files) |
| Deployed Worker | A ccusage-cloud Worker deployed to your Cloudflare account |
| Device token | Minted from the dashboard **Settings** page after deployment |

---

## Install

From the repo root (private monorepo, not published to npm):

```sh
pnpm install
cd cli && pnpm build
```

The built binary is `cli/bin/ccusage-cloud.js`. Add it to your `PATH` or use `node cli/bin/ccusage-cloud.js` in place of `ccusage-cloud` below.

---

## Usage

### Quick enroll (recommended)

In the dashboard **Settings → Devices**, click **Generate enroll command** and run
the printed one-liner on the target machine:

```sh
# Linux / macOS
curl -fsSL "https://<your-worker>/i.sh?c=<code>" | sh
```
```powershell
# Windows (PowerShell)
irm "https://<your-worker>/i.ps1?c=<code>" | iex
```

The link is single-use and expires in ~15 minutes. It downloads the CLI from your
own Worker, registers the machine (named after its hostname), and runs one sync.
Re-run `node ~/.config/ccusage-cloud/cli.js sync` (or add it to cron / Task
Scheduler) to sync again. Node ≥ 22.15 must be on `PATH`.

The manual `login --token` flow below remains available as a fallback.

---

### `login` — save credentials

```sh
ccusage-cloud login --server <worker-url> --token <device-token> [--redact-projects]
```

Saves `serverUrl`, `token`, and (optionally) `redactProjects: true` to `~/.config/ccusage-cloud/config.json` (mode `0600`). You only need to run this once per device.

| Flag | Required | Description |
|---|---|---|
| `--server <url>` | yes | Base URL of your deployed Worker (e.g. `https://ccusage-cloud.example.workers.dev`) |
| `--token <token>` | yes | Device token from the dashboard Settings page |
| `--redact-projects` | no | SHA-256-hash project paths before they leave the device (persisted to config) |

---

### `sync` — push usage to the Worker

```sh
ccusage-cloud sync [--rescan] [--source claude|codex|pi|opencode] [--redact-projects]
```

Reads the local session logs of the four supported tools:

| Source | Logs read |
|---|---|
| `claude` (Claude Code) | `~/.claude/projects/**/*.jsonl` and `~/.config/claude/projects/**/*.jsonl`, or each directory in `CLAUDE_CONFIG_DIR` (comma-separated) |
| `codex` (Codex CLI) | `$CODEX_HOME/sessions/**` and `$CODEX_HOME/archived_sessions/**` (default `~/.codex`), both `*.jsonl` and `*.jsonl.zst` |
| `pi` (Pi) | `$PI_CODING_AGENT_DIR/sessions/**/*.jsonl` (default `~/.pi/agent/sessions`); `subagent-artifacts/` directories are skipped |
| `opencode` (OpenCode) | The SQLite database in the first non-blank comma-separated entry of `$OPENCODE_DATA_DIR`, else an absolute `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`: `opencode.db`, or, when that is absent, the first `opencode-*.db` in sorted order (only that one database is read). Needs a Node with `node:sqlite`; on a Node without it, OpenCode is skipped |

Each sync reads only what changed since the last one: new lines of a Claude or Codex log, but a changed Pi file or OpenCode session is read again whole. What was read is tracked in a local ledger at `~/.config/ccusage-cloud/ledger.json`, and uploads the hourly buckets of the files that changed. The first sync reads every log once and can take a while on a large history. Only one sync runs at a time; a second one started meanwhile prints `Skipped: another sync is running.`

| Flag | Description |
|---|---|
| `--rescan` | Re-read every local log from the start and re-upload all usage, keeping the ledger (which files were seen, in what order, and which deleted files the server still holds). Already-uploaded buckets are overwritten with the same or corrected values; usage whose log files were deleted locally stays on the server untouched |
| `--source claude\|codex\|pi\|opencode` | Read and upload only that tool's usage (also on `status`). Without it, all four are synced. Any other value (an earlier CLI accepted more) exits with an error before anything is uploaded |
| `--redact-projects` | Override the persisted setting for this run (SHA-256 project paths) |

The other flags of the earlier ccusage-based CLI (`--ccusage-bin`, `--full`) are still accepted, so old enroll scripts and cron lines keep working, but they are ignored.

---

### `status` — check local state

```sh
ccusage-cloud status
```

Scans the local logs (updating the ledger, sending nothing) and prints:

```text
Server:    https://ccusage.example.com
Last sync: 2026-11-28T09:30:00.000Z
Files:     1284
Buckets:   20417
Pending:   3 file(s)
```

`Files` is the number of log files tracked, `Buckets` the hourly buckets they hold, and `Pending` the files with usage not yet uploaded. `Last sync` reads `never` before the first sync.

---

## Scheduling

Run `sync` periodically so your dashboard stays current.

### cron (Linux / macOS)

Add to your crontab (`crontab -e`):

```cron
*/30 * * * * /usr/local/bin/ccusage-cloud sync
```

Adjust the path to match where the binary is installed.

### launchd (macOS)

Save as `~/Library/LaunchAgents/com.ccusage-cloud.sync.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.ccusage-cloud.sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/ccusage-cloud</string>
    <string>sync</string>
  </array>
  <key>StartInterval</key>
  <integer>1800</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/ccusage-cloud.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/ccusage-cloud.err</string>
</dict>
</plist>
```

Load it:

```sh
launchctl load ~/Library/LaunchAgents/com.ccusage-cloud.sync.plist
```

`StartInterval` is in seconds; `1800` = every 30 minutes.

---

## What data leaves your machine

Every `sync` sends only hourly usage totals to your private Worker. Each bucket covers one hour, session, model, speed and project, with these fields:

| Field | Notes |
|---|---|
| Hour | The UTC hour, e.g. `2026-11-28T09` |
| Token counts | Input, cache read, cache write (5-minute and 1-hour), output, and reasoning tokens |
| Request count | Model calls in the bucket |
| Model name | e.g. `claude-opus-4-5` |
| Speed | `standard`, `fast` or `ultrafast` (the service tier) |
| Source name | `claude`, `codex`, `pi` or `opencode` |
| Session ID | The tool's session identifier, plus the ids an earlier ccusage-based sync used for it, so the Worker can replace that older copy |
| `projectPath` | The session's working directory, encoded the way Claude Code names its project folders — **see below** |

The CLI also sends, per log file, an opaque key, a revision number and a hash of its buckets, so the Worker can mirror each file exactly. Cost is not sent; the Worker computes it from public list prices.

**No prompt text, no response text, no file contents** ever leave the device. The CLI reads only the usage metadata recorded in each log line and discards everything else.

### `projectPath` and `--redact-projects`

By default `projectPath` is sent as plain text, encoded the way Claude Code names its project folders: every character other than a letter or digit becomes `-` (so `/home/you/my_project` is sent as `-home-you-my-project`), and Codex, Pi and OpenCode sessions are encoded the same way so all tools group together.

Pass `--redact-projects` on `login` to persist the setting, or on any `sync`/`status` invocation to apply it for that run. When enabled, each `projectPath` is replaced with the **SHA-256 hex digest** of that encoded path before it leaves the device. The digest is deterministic, so the dashboard can still group sessions by project without knowing the actual path; only you can reverse it by hashing the encoded path locally.

The setting is stored in `~/.config/ccusage-cloud/config.json` so scheduled `sync` runs respect it without extra flags.

### Personal workspace

All analytics are private to the authenticated account. Group mode and sharing controls have been removed; legacy `scope=group` URLs return only your own data. The old database column remains solely for migration compatibility.

The dashboard uses lightweight native React components, responsive navigation, accessible charts with data tables, sortable/searchable analytics, inclusive UTC date filters, and device management with explicit failure feedback.

### Local preview

Use pnpm through mise:

```sh
mise exec pnpm@10 -- pnpm install
mise exec pnpm@10 -- pnpm --filter dashboard build
mise exec pnpm@10 -- pnpm --filter dashboard preview --host 127.0.0.1 --port 4321
```

The preview requires the normal backend and authentication to access account data. Archived redesign videos, screenshots, and step-by-step verification logs are linked from [PR #18](https://github.com/echung32/ccusage-cloud/pull/18), pinned to the verification commit. Recording tools and generated artifacts are not included in the final application tree.
