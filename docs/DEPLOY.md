# ccusage-cloud Deployment Runbook

This runbook is **owner-run** and touches the live Cloudflare account + DNS.
Each step is intentionally manual — no CI pipeline executes these commands.
Run them in order the first time you deploy to `ethanchung.dev`.

> **Note on resource IDs:** `worker/wrangler.jsonc` contains the configured D1
> and KV resource IDs. Reuse existing resources for subsequent deployments;
> only create new resources and replace their IDs when provisioning a new environment.

> **Where to run commands:** run everything from the repository root. Every
> `wrangler` command passes `-c worker/wrangler.jsonc` (or runs after an explicit
> `cd worker`); without it wrangler looks for a config in the current directory
> and finds none.

---

## Prerequisites

- `wrangler` authenticated: `wrangler login`
- `pnpm` installed (matches the version in `package.json`)
- DNS for `ethanchung.dev` managed via Cloudflare (zone must exist in your account)
- The shared auth gateway at `https://auth.ethanchung.dev` is operational and
  permits the intended users and dashboard redirect URL. Viewer login uses this
  gateway, not email magic links. The Worker verification configuration is in
  `worker/src/auth_config.ts` (JWKS URL, issuer, and `fleet` audience).

---

## Step 1 — Create the D1 database

```sh
wrangler d1 create ccusage-cloud -c worker/wrangler.jsonc
```

Copy the `database_id` from the output and update the ID in
`worker/wrangler.jsonc` under `d1_databases`:

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "ccusage-cloud",
    "database_id": "<paste-real-id-here>",
    "migrations_dir": "migrations"
  }
]
```

---

## Step 2 — Create the rate-limit KV namespace

The enroll endpoint's limiter uses KV. Run the command and paste the returned
`id` into `worker/wrangler.jsonc`:

```sh
wrangler kv namespace create RATE_LIMITS -c worker/wrangler.jsonc
```

Update `kv_namespaces`:

```jsonc
"kv_namespaces": [
  { "binding": "RATE_LIMITS", "id": "<rate-limits-real-id>" }
]
```

The read APIs and the device endpoints use Workers Rate Limiting bindings
instead (`ratelimits` in `wrangler.jsonc`: `VIEWER_RATE_LIMIT`, 300 requests a
minute per viewer, and `DEVICE_RATE_LIMIT`, 600 a minute per device and
endpoint). There is nothing to create for them: each `namespace_id` is a
positive integer you choose, unique within the account. A limiter that errors
lets requests through.

---

## Step 3 — Build the dashboard

```sh
pnpm --filter ccusage-cloud build:bundle   # emits dashboard/public/cli.js
pnpm --filter dashboard build
```

This produces `dashboard/dist`, which the `assets` binding in `wrangler.jsonc`
serves as the static frontend. `build:bundle` first emits
`dashboard/public/cli.js`, which `astro build` folds into `dashboard/dist` so the
Worker also serves it at `/cli.js`; if you build the dashboard without running
`build:bundle` first, `/cli.js` won't be served. (The actual deploy happens in
Step 6.)

---

## Step 4 — Apply D1 migrations

```sh
wrangler d1 migrations apply ccusage-cloud --remote -c worker/wrangler.jsonc
```

This runs all SQL files under `worker/migrations/` against the production
database in the order they are numbered, including `0004_usage_hourly.sql`
(the CLI's hourly usage, the per-file revision tables, the price table, and
`sessions.superseded_at`) and `0005_legacy_superseded.sql` (the legacy
sessions the new reader replaced). Apply them **before** deploying a Worker
that serves `POST /ingest/usage`; see [Upgrading to the own-usage reader](#upgrading-to-the-own-usage-reader).

---

## Step 5 — Enable the custom domain

Add a `routes` entry in `worker/wrangler.jsonc` and set your desired pattern:

```jsonc
"routes": [{ "pattern": "ccusage.ethanchung.dev", "custom_domain": true }],
```

Or to serve from the apex domain:

```jsonc
"routes": [{ "pattern": "ethanchung.dev", "custom_domain": true }],
```

`workers_dev` and `preview_urls` remain `false` — do not change them.

The Cloudflare zone for `ethanchung.dev` must already exist in your account.
Cloudflare will automatically provision an SSL certificate for the custom domain
on first deploy.

---

## Step 6 — Deploy

```sh
wrangler deploy -c worker/wrangler.jsonc
```

This bundles `worker/src/index.ts`, uploads the built `dashboard/dist` assets,
and publishes the Worker to the custom domain configured in Step 5. It also
registers the daily price-refresh cron from `wrangler.jsonc` (`triggers.crons`:
`17 4 * * *`, 04:17 UTC).

---

## Step 7 — End-to-end verification

1. **Sign in and mint a device token** — open `https://ccusage.ethanchung.dev`
   (or your chosen domain), sign in through the auth gateway, then go to
   Settings → create a new device token. Copy the token value.
   The Worker automatically provisions the user record on first authenticated
   access; no local email allowlist or email-sending setup is required.

2. **Log in from a device:**

   ```sh
   ccusage-cloud login --server https://ccusage.ethanchung.dev --token <token>
   ```

3. **Run a sync:**

   ```sh
   ccusage-cloud sync
   ```

4. **Check the verification checklist below.**

---

## Verification Checklist

- [ ] Health endpoint returns `{"ok":true}`:
  ```sh
  curl https://ccusage.ethanchung.dev/health
  ```
- [ ] An unauthenticated dashboard visit redirects to `auth.ethanchung.dev`;
  after signing in as an authorized user, the dashboard loads successfully.
- [ ] After `ccusage-cloud sync`, the dashboard at
  `https://ccusage.ethanchung.dev` shows at least one session row.
- [ ] The price table is seeded (see [Seed the price table](#3-seed-the-price-table)).

---

## Re-deploying / updating

For subsequent deploys (code changes only, resources already provisioned):

```sh
pnpm --filter ccusage-cloud build:bundle   # emits dashboard/public/cli.js
pnpm --filter dashboard build
wrangler deploy -c worker/wrangler.jsonc
```

A release that changes how the CLI uploads, or what the Worker must accept
first, follows the staged order in
[Upgrading to the own-usage reader](#upgrading-to-the-own-usage-reader)
instead: the Worker ships with the previous `cli.js` until it has been
smoke-tested.

No need to re-run resource provisioning (Steps 1–2) unless you are provisioning
a new Cloudflare account or replacing a resource. Apply Step 4 whenever new
migrations are added; repeat Step 5 only when changing the custom domain.

---

## Upgrading to the own-usage reader

The CLI now reads Claude Code, Codex, Pi and OpenCode usage itself instead of running
ccusage and uploads hourly buckets to `POST /ingest/usage`; the Worker prices
them from a LiteLLM price table. Do these once, in order, when deploying this
version over an existing installation.

Devices update themselves from the `/cli.js` the Worker serves, after their
next successful sync. So the new Worker first goes out with the **previous
release's** `cli.js`: no device can pick up the new CLI until the new ingest has
passed its smoke test on production D1 (step 4) and step 5 publishes it.

### 1. Apply migrations 0004 and 0005

```sh
wrangler d1 migrations apply ccusage-cloud --remote -c worker/wrangler.jsonc
```

Both only add tables, indexes and the nullable `sessions.superseded_at`
column (0005 also copies already-superseded session ids into its new table);
no existing row is changed or deleted.

### 2. Deploy the new Worker with the previous release's `cli.js`

Build the bundle from the previous release (the commit production runs now)
in a separate worktree, and check it is the `cli.js` production serves:

```sh
PREV=<the commit production runs now>
git worktree add ../ccusage-cloud-prev "$PREV"
(cd ../ccusage-cloud-prev && pnpm install --frozen-lockfile && pnpm --filter ccusage-cloud build:bundle)
curl -fsS https://ccusage.ethanchung.dev/cli.js | cmp - ../ccusage-cloud-prev/dashboard/public/cli.js && echo "same as production"
```

If `cmp` reports a difference, the commit is not the deployed one; find the
right commit before going on. Then build this release's dashboard around that
`cli.js` and deploy:

```sh
cp ../ccusage-cloud-prev/dashboard/public/cli.js dashboard/public/cli.js
pnpm --filter dashboard build
wrangler deploy -c worker/wrangler.jsonc
curl -fsS https://ccusage.ethanchung.dev/cli.js | cmp - dashboard/public/cli.js && echo "still the previous cli.js"
```

Do **not** run `build:bundle` here: it would overwrite `dashboard/public/cli.js`
with the new CLI.

Confirm the deploy output lists the schedule `17 4 * * *` (or check the
Worker's **Settings → Triggers** in the Cloudflare dashboard). The cron
refreshes the price table daily at 04:17 UTC.

### 3. Seed the price table

Until the table holds prices, new usage shows its tokens at $0 cost (legacy
sessions keep their stored ccusage cost). The table is filled by whichever
comes first:

- the first cron run, at the next 04:17 UTC;
- the first `POST /ingest/usage` that names a model the table doesn't list (an
  empty table lists none), which starts a background refresh at most once an
  hour;
- a manual run of the scheduled handler with wrangler's scheduled-trigger
  testing:

  ```sh
  cd worker && wrangler dev --remote --test-scheduled
  # in another shell:
  curl "http://localhost:8787/__scheduled?cron=17+4+*+*+*"
  ```

  With `--remote`, the handler runs on Cloudflare against the binding's
  `database_id`, the production database (a `preview_database_id`, if one is
  ever added to `wrangler.jsonc`, would take its place). Without `--remote` it
  only seeds the local D1.

Check it:

```sh
wrangler d1 execute ccusage-cloud --remote -c worker/wrangler.jsonc \
  --command "SELECT fetched_at, attempted_at, length(json) AS bytes FROM price_table"
```

A seeded table has `fetched_at > 0` and a `json` of a few hundred KB.

**CPU limit.** A refresh downloads and parses LiteLLM's
`model_prices_and_context_window.json`, about 5 MB. That can exceed the
Workers **free plan's** 10 ms CPU limit per invocation, so the **paid plan is
recommended**. A refresh that fails for any reason, the CPU limit included,
keeps the previous price table. On the free plan the table may then never be
seeded, and new usage stays at $0 cost. Failures are logged as
`prices_refresh_failed` or `prices_refresh_error` in the Worker's logs.

### 4. Smoke-test the new ingest on production D1

The ingest's CTE-prefixed `DELETE`s (which drop a file's older-revision rows),
its row-value `(source, session_id) IN (…)` `UPDATE` (which marks legacy
sessions superseded) and its `legacy_superseded` record (which supersedes a
legacy row that arrives later) have only been tested in miniflare. Before
devices can update, send one upload at a higher revision with a matching legacy
session to production, then a late legacy row for it, from a throwaway device
so its rows are easy to find and remove.

1. In **Settings → Devices**, create a device named `smoke-test` and copy its
   token. Then capture that device's immutable `id` by the token's SHA-256.
   `devices.token_sha256` is unique, so this matches only the device just
   created. Labels are not unique; never select a device by its label.

   ```sh
   TOKEN=<smoke-test token>
   HASH=$(printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1)
   wrangler d1 execute ccusage-cloud --remote -c worker/wrangler.jsonc \
     --command "SELECT id, user_id, label, created_at FROM devices WHERE token_sha256 = '$HASH'"
   DEVICE=<the id printed above>
   ```

   Check that exactly one row came back, labelled `smoke-test` and created a
   moment ago. Every query below selects by `DEVICE` alone.

2. Post a legacy session through the old endpoint, then revision 1 of a file
   with no legacy ids, then revision 2 of the same file naming that session,
   then (as a delayed old client would) another legacy row of that session
   under a new project. The subshell runs under `set -e`, so it stops at the
   first failed request:

   ```sh
   (
     set -e
     SERVER=https://ccusage.ethanchung.dev
     post() { curl -fsS "$SERVER$1" -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$2" && echo; }
     # bucket <hour> <legacy ids>; each revision uses another hour, so a revision-1 row that
     # survives shows up instead of being overwritten in place.
     bucket() { echo '{"hour":"2026-01-01T0'"$1"'","sessionId":"smoke-0000","model":"claude-sonnet-4-5","speed":"standard","projectPath":"","input":1,"cacheRead":0,"cacheWrite5m":0,"cacheWrite1h":0,"output":0,"reasoning":0,"requests":1,"legacyIds":['"$2"']}'; }
     file() { echo '{"files":[{"fileKey":"00000000000000aa","source":"claude","rev":'"$1"',"hash":"smoke'"$1"'","seg":0,"segs":1,"buckets":['"$2"']}]}'; }

     post /ingest '{"sessions":[{"source":"claude","sessionId":"smoke-0000","inputTokens":1,"outputTokens":0,"cacheCreationTokens":0,"cacheReadTokens":0,"totalTokens":1,"totalCost":0,"lastActivity":"2026-01-01T00:30:00.000Z"}]}'
     post /ingest/usage "$(file 1 "$(bucket 0 '')")"
     post /ingest/usage "$(file 2 "$(bucket 1 '"smoke-0000"')")"
     post /ingest '{"sessions":[{"source":"claude","sessionId":"smoke-0000","inputTokens":1,"outputTokens":0,"cacheCreationTokens":0,"cacheReadTokens":0,"totalTokens":1,"totalCost":0,"lastActivity":"2026-01-01T00:30:00.000Z","projectPath":"/smoke/late"}]}'
   )
   ```

   Both `/ingest/usage` calls must answer
   `{"files":[{"fileKey":"00000000000000aa","seg":0,"accepted":true}]}`.

3. Check the result:

   ```sh
   wrangler d1 execute ccusage-cloud --remote -c worker/wrangler.jsonc --command "
     SELECT 'hourly' AS what, rev AS value FROM usage_hourly WHERE device_id = '$DEVICE'
     UNION ALL SELECT 'segment', rev FROM usage_file_segments WHERE device_id = '$DEVICE'
     UNION ALL SELECT 'superseded', superseded_at IS NOT NULL FROM sessions WHERE device_id = '$DEVICE'
     UNION ALL SELECT 'recorded', COUNT(*) FROM legacy_superseded WHERE device_id = '$DEVICE'"
   ```

   Expect exactly five rows: `hourly 2`, `segment 2`, `superseded 1` twice
   and `recorded 1`. The revision-1 rows are gone, and both legacy rows are
   marked, the late one too. Anything else means a statement behaves
   differently on production D1; stop and investigate. Devices still run the
   previous CLI, so nothing has changed for them yet.

4. Clean up. Revoke the device in **Settings → Devices**, then remove its test
   rows. First confirm that `DEVICE` still holds the id captured in step 1;
   the deletes touch only that device's rows:

   ```sh
   echo "$DEVICE"
   wrangler d1 execute ccusage-cloud --remote -c worker/wrangler.jsonc --command "
     DELETE FROM usage_hourly WHERE device_id = '$DEVICE';
     DELETE FROM usage_file_segments WHERE device_id = '$DEVICE';
     DELETE FROM usage_files WHERE device_id = '$DEVICE';
     DELETE FROM legacy_superseded WHERE device_id = '$DEVICE';
     DELETE FROM sessions WHERE device_id = '$DEVICE';"
   ```

### 5. Deploy the new `cli.js`

Only after the smoke test passed: rebuild with this release's CLI and deploy
again, then check the Worker serves it.

```sh
pnpm --filter ccusage-cloud build:bundle   # this release's cli.js
pnpm --filter dashboard build
wrangler deploy -c worker/wrangler.jsonc
curl -fsS https://ccusage.ethanchung.dev/cli.js | cmp - dashboard/public/cli.js && echo "new cli.js is live"
git worktree remove ../ccusage-cloud-prev
```

### 6. Let devices update

Old CLIs keep posting to the legacy `/ingest` and `/ingest/daily` endpoints,
which stay in place, until they self-update; their rows count in full because
nothing supersedes them. Each old CLI self-updates after its next successful
sync, and the sync after that uses the new reader: it reads all local logs once
(slow on a large history) and supersedes that device's matching legacy
sessions.

The new CLI needs Node.js ≥ 22.15 to read Codex's `.jsonl.zst` archives. On
older Node it still syncs but warns and skips those files, so upgrade Node on
such devices.

`GET /api/summary` has been removed; the dashboard reads `GET /api/usage` and
`GET /api/sessions`.
