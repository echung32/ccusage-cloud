import { Hono } from "hono";
import * as v from "valibot";
import type { AppBindings } from "./env";
import { requireUser } from "./viewer";
import { viewerRateLimit } from "./viewer_ratelimit";
import {
  summaryQuery,
  sessionsPage,
  clampLimit,
  type SummaryFilters,
} from "./queries";
import { loadRateTable } from "./prices";
import { usageQuery } from "./usage_query";
import type { UsageQuery } from "./usage_types";

export const readApiRoutes = new Hono<AppBindings>();

readApiRoutes.use("/api/*", requireUser);
readApiRoutes.use("/api/*", viewerRateLimit);

const FiltersSchema = v.object({
  from: v.optional(v.string()),
  to: v.optional(v.string()),
  source: v.optional(v.string()),
  device: v.optional(v.string()),
});

function parseFilters(c: {
  req: { query: () => Record<string, string> };
}): SummaryFilters {
  const raw = c.req.query();
  const parsed = v.safeParse(FiltersSchema, {
    from: raw.from || undefined,
    to: raw.to || undefined,
    source: raw.source || undefined,
    device: raw.device || undefined,
  });
  return parsed.success ? parsed.output : {};
}

readApiRoutes.get("/api/summary", async (c) => {
  const filters = parseFilters(c);
  const summary = await summaryQuery(c.env.DB, c.var.viewer.userId, filters);
  return c.json(summary);
});

readApiRoutes.get("/api/sessions", async (c) => {
  const { userId } = c.var.viewer;
  const filters = parseFilters(c);
  const raw = c.req.query();
  const limit = clampLimit(raw.limit ? Number(raw.limit) : undefined);
  const cursor = raw.cursor || null;
  const page = await sessionsPage(c.env.DB, userId, filters, cursor, limit);
  return c.json(page);
});

// UTC ISO: a date, or a date and time ending in Z.
const ISO_UTC = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A range bound as `YYYY-MM-DDTHH:MM:SS.sssZ`, the form the hourly and daily filters slice as
 * text; null if invalid. A date alone is the start of that UTC day for `from` and its last millisecond for `to`.
 */
function normalizeBound(s: string, edge: "from" | "to"): string | null {
  if (!ISO_UTC.test(s)) return null;
  const dateOnly = s.length === 10;
  const ms = Date.parse(dateOnly ? `${s}T00:00:00.000Z` : s);
  // Rejects out-of-range fields, including a day that would roll into the next month.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s.slice(0, 10)) return null;
  return new Date(dateOnly && edge === "to" ? ms + DAY_MS - 1 : ms).toISOString();
}

const Bound = (edge: "from" | "to") =>
  v.optional(
    v.pipe(
      v.string(),
      v.transform((s) => normalizeBound(s, edge)),
      v.string(),
    ),
  );

const UsageQuerySchema = v.object({
  from: Bound("from"),
  to: Bound("to"),
  resolution: v.optional(v.picklist(["hour", "day"]), "day"),
  tzOffset: v.optional(
    v.pipe(
      v.string(),
      v.regex(/^-?\d{1,3}$/),
      v.transform(Number),
      v.minValue(-840),
      v.maxValue(840),
    ),
    "0",
  ),
  devices: v.array(v.string()),
  sources: v.array(v.string()),
});

readApiRoutes.get("/api/usage", async (c) => {
  const raw = c.req.query();
  const parsed = v.safeParse(UsageQuerySchema, {
    from: raw.from || undefined,
    to: raw.to || undefined,
    resolution: raw.resolution || undefined,
    tzOffset: raw.tzOffset || undefined,
    devices: c.req.queries("device") ?? [],
    sources: c.req.queries("source") ?? [],
  });
  if (!parsed.success) return c.json({ error: "invalid query" }, 400);
  const q: UsageQuery = parsed.output;
  const rates = await loadRateTable(c.env.DB);
  return c.json(await usageQuery(c.env.DB, rates, c.var.viewer.userId, q));
});
