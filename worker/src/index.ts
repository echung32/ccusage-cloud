import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import * as v from "valibot";
import type { AppBindings, Env } from "./env";
import { deviceAuth } from "./auth";
import {
  IngestSchema,
  IngestDailySchema,
  IngestUsageSchema,
  MAX_USAGE_BODY_BYTES,
} from "./schema";
import { upsertSessions, upsertDaily } from "./db";
import { ingestUsageFiles, usageState } from "./usage_ingest";
import { maybeRefreshForModels, refreshPrices } from "./prices";
import { apiRoutes } from "./api";
import { readApiRoutes } from "./read_api";
import { bootstrapRoutes } from "./bootstrap";
import { allow } from "./ratelimit";
import { safeLog } from "./log";
import { redeemEnrollCode } from "./enroll";

const app = new Hono<AppBindings>();

// Security headers on every response (API + dashboard assets). Registered first
// so it also wraps the asset fallback below. The four options below pin the
// headers we care about; hono also ships its other secure-headers defaults
// (COOP/CORP same-origin, Origin-Agent-Cluster, X-DNS-Prefetch-Control, etc.),
// which are intentionally accepted — all are safe for a same-origin dashboard,
// and the breaking COEP (require-corp) is off by default.
// NOTE: Content-Security-Policy is intentionally omitted — Astro/React
// islands need a tuned policy (inline styles / nonces); a strict CSP shipped blind
// breaks the dashboard. Tracked as separate future work.
app.use(
  "*",
  secureHeaders({
    strictTransportSecurity: "max-age=31536000; includeSubDomains",
    xContentTypeOptions: "nosniff",
    xFrameOptions: "DENY",
    referrerPolicy: "strict-origin-when-cross-origin",
  }),
);

app.get("/health", (c) => c.json({ ok: true }));

// Device endpoints are limited per device and endpoint by DEVICE_RATE_LIMIT (600 requests a
// minute, wrangler.jsonc), which fails open (ratelimit.ts).

app.post("/ingest", deviceAuth, async (c) => {
  if (!(await allow(c.env.DEVICE_RATE_LIMIT, `ingest:${c.var.device.deviceId}`))) {
    return c.json({ error: "rate limited" }, 429);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = v.safeParse(IngestSchema, body);
  if (!parsed.success) {
    return c.json({ error: "invalid payload" }, 400);
  }
  const { userId, deviceId } = c.var.device;
  const upserted = await upsertSessions(
    c.env.DB,
    userId,
    deviceId,
    parsed.output.sessions,
  );
  safeLog("ingest", { deviceId, upserted });
  await c.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
    .bind(Date.now(), deviceId)
    .run();
  return c.json({ upserted, skipped: 0 });
});

app.post("/ingest/daily", deviceAuth, async (c) => {
  if (!(await allow(c.env.DEVICE_RATE_LIMIT, `ingest-daily:${c.var.device.deviceId}`))) {
    return c.json({ error: "rate limited" }, 429);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = v.safeParse(IngestDailySchema, body);
  if (!parsed.success) {
    return c.json({ error: "invalid payload" }, 400);
  }
  const { userId, deviceId } = c.var.device;
  const upserted = await upsertDaily(
    c.env.DB,
    userId,
    deviceId,
    parsed.output.days,
  );
  await c.env.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
    .bind(Date.now(), deviceId)
    .run();
  return c.json({ upserted });
});

/**
 * Reads a request body as UTF-8 text, or returns null as soon as it passes `max` bytes. The
 * stream is then cancelled, so an oversized upload is never buffered whole.
 *
 * Each chunk is copied into one growable buffer as it arrives and then dropped, so the memory
 * held depends only on the byte count, never on how many chunks the body came in. The buffer
 * starts at `sizeHint` (the declared Content-Length) when that is within the cap, otherwise at
 * 64 KiB, and doubles up to `max + 1` bytes.
 */
async function readCapped(
  stream: ReadableStream<Uint8Array> | null,
  max: number,
  sizeHint: number,
): Promise<string | null> {
  if (stream === null) return "";
  const limit = max + 1;
  const initial =
    Number.isSafeInteger(sizeHint) && sizeHint > 0 && sizeHint <= max
      ? sizeHint
      : 64 * 1024;
  let buffer = new Uint8Array(Math.min(initial, limit));
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > max) {
      await reader.cancel();
      return null;
    }
    if (total + value.byteLength > buffer.length) {
      let size = buffer.length;
      while (size < total + value.byteLength) size = Math.min(size * 2, limit);
      const grown = new Uint8Array(size);
      grown.set(buffer.subarray(0, total));
      buffer = grown;
    }
    buffer.set(value, total);
    total += value.byteLength;
  }
  return new TextDecoder().decode(buffer.subarray(0, total));
}

// The CLI's own reader: per-file, rev-tagged hourly buckets (R31).
app.post("/ingest/usage", deviceAuth, async (c) => {
  if (!(await allow(c.env.DEVICE_RATE_LIMIT, `ingest-usage:${c.var.device.deviceId}`))) {
    return c.json({ error: "rate limited" }, 429);
  }
  // R35: the body is bound to D1 as one string, so cap it by its declared size before reading,
  // and by its real size while reading.
  const declared = Number(c.req.header("content-length"));
  if (declared > MAX_USAGE_BODY_BYTES) {
    return c.json({ error: "payload too large" }, 413);
  }
  const text = await readCapped(
    c.req.raw.body,
    MAX_USAGE_BODY_BYTES,
    declared,
  );
  if (text === null) return c.json({ error: "payload too large" }, 413);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Invalid JSON fails validation below.
  }
  const parsed = v.safeParse(IngestUsageSchema, body);
  if (!parsed.success) {
    return c.json({ error: "invalid payload" }, 400);
  }
  const { userId, deviceId } = c.var.device;
  const { files, models } = await ingestUsageFiles(
    c.env.DB,
    userId,
    deviceId,
    parsed.output.files,
  );
  // A model the price table doesn't list may be newer than the last daily refresh. The refresh
  // runs after the response and never throws, so it can't delay or fail the ingest.
  c.executionCtx.waitUntil(maybeRefreshForModels(c.env.DB, models));
  return c.json({ files });
});

app.get("/ingest/state", deviceAuth, async (c) => {
  if (!(await allow(c.env.DEVICE_RATE_LIMIT, `ingest-state:${c.var.device.deviceId}`))) {
    return c.json({ error: "rate limited" }, 429);
  }
  const { userId, deviceId } = c.var.device;
  return c.json({ files: await usageState(c.env.DB, userId, deviceId) });
});

app.post("/api/enroll", redeemEnrollCode);

app.route("/", apiRoutes);
app.route("/", readApiRoutes);
app.route("/", bootstrapRoutes);

// Non-API paths are served by the static dashboard via the Assets binding.
// Registered last so /health, /ingest, and /api/* always win.
// With `not_found_handling: "none"`, unknown paths come back as 404 from the
// asset layer and that status is propagated as-is (no SPA index.html shell).
app.all("/api/*", (c) => c.json({ error: "not found" }, 404));
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

// The daily cron (wrangler.jsonc `triggers`) refreshes the LiteLLM price table.
async function scheduled(
  _controller: ScheduledController,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  await refreshPrices(env.DB);
}

export default { fetch: app.fetch, scheduled } satisfies ExportedHandler<Env>;
