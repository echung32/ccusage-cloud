import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import * as v from "valibot";
import type { AppBindings } from "./env";
import { deviceAuth } from "./auth";
import {
  IngestSchema,
  IngestDailySchema,
  IngestUsageSchema,
  MAX_USAGE_BODY_BYTES,
} from "./schema";
import { upsertSessions, upsertDaily } from "./db";
import { ingestUsageFiles, usageState } from "./usage_ingest";
import { apiRoutes } from "./api";
import { readApiRoutes } from "./read_api";
import { bootstrapRoutes } from "./bootstrap";
import { rateLimit } from "./ratelimit";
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

app.post("/ingest", deviceAuth, async (c) => {
  const rl = await rateLimit(
    c.env.RATE_LIMITS,
    `ingest:${c.var.device.deviceId}`,
    600,
    60,
  );
  if (!rl.ok) return c.json({ error: "rate limited" }, 429);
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
  const rl = await rateLimit(
    c.env.RATE_LIMITS,
    `ingest-daily:${c.var.device.deviceId}`,
    600,
    60,
  );
  if (!rl.ok) return c.json({ error: "rate limited" }, 429);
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

// The CLI's own reader: per-file, rev-tagged hourly buckets (R31).
app.post("/ingest/usage", deviceAuth, async (c) => {
  const rl = await rateLimit(
    c.env.RATE_LIMITS,
    `ingest-usage:${c.var.device.deviceId}`,
    600,
    60,
  );
  if (!rl.ok) return c.json({ error: "rate limited" }, 429);
  // R35: the body is bound to D1 as one string, so cap it before reading, then by its real size.
  const declared = Number(c.req.header("content-length"));
  if (declared > MAX_USAGE_BODY_BYTES) {
    return c.json({ error: "payload too large" }, 413);
  }
  const raw = await c.req.arrayBuffer();
  if (raw.byteLength > MAX_USAGE_BODY_BYTES) {
    return c.json({ error: "payload too large" }, 413);
  }
  let body: unknown = null;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    // Invalid JSON fails validation below.
  }
  const parsed = v.safeParse(IngestUsageSchema, body);
  if (!parsed.success) {
    return c.json({ error: "invalid payload" }, 400);
  }
  const { userId, deviceId } = c.var.device;
  const { files } = await ingestUsageFiles(
    c.env.DB,
    userId,
    deviceId,
    parsed.output.files,
  );
  return c.json({ files });
});

app.get("/ingest/state", deviceAuth, async (c) => {
  const rl = await rateLimit(
    c.env.RATE_LIMITS,
    `ingest-state:${c.var.device.deviceId}`,
    600,
    60,
  );
  if (!rl.ok) return c.json({ error: "rate limited" }, 429);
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

export default app;
