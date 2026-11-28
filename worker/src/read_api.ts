import { Hono, type Context } from "hono";
import * as v from "valibot";
import type { AppBindings } from "./env";
import { requireUser } from "./viewer";
import { viewerRateLimit } from "./viewer_ratelimit";
import { sessionsPage, clampLimit } from "./queries";
import { loadRateTable } from "./prices";
import { usageQuery } from "./usage_query";
import type { UsageFilter, UsageQuery } from "./usage_types";

export const readApiRoutes = new Hono<AppBindings>();

readApiRoutes.use("/api/*", requireUser);
readApiRoutes.use("/api/*", viewerRateLimit);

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

/** The filter fields shared by `/api/usage` and `/api/sessions`. */
const FilterEntries = {
  from: Bound("from"),
  to: Bound("to"),
  devices: v.array(v.string()),
  sources: v.array(v.string()),
};

/** The raw filter fields of a request; `device` and `source` may repeat. */
function rawFilter(c: Context<AppBindings>) {
  const raw = c.req.query();
  return {
    from: raw.from || undefined,
    to: raw.to || undefined,
    devices: c.req.queries("device") ?? [],
    sources: c.req.queries("source") ?? [],
  };
}

const SessionsQuerySchema = v.object(FilterEntries);

readApiRoutes.get("/api/sessions", async (c) => {
  const parsed = v.safeParse(SessionsQuerySchema, rawFilter(c));
  if (!parsed.success) return c.json({ error: "invalid query" }, 400);
  const filter: UsageFilter = parsed.output;
  const raw = c.req.query();
  const limit = clampLimit(raw.limit ? Number(raw.limit) : undefined);
  const cursor = raw.cursor || null;
  const rates = await loadRateTable(c.env.DB);
  return c.json(
    await sessionsPage(c.env.DB, rates, c.var.viewer.userId, filter, cursor, limit),
  );
});

const UsageQuerySchema = v.object({
  ...FilterEntries,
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
});

readApiRoutes.get("/api/usage", async (c) => {
  const raw = c.req.query();
  const parsed = v.safeParse(UsageQuerySchema, {
    ...rawFilter(c),
    resolution: raw.resolution || undefined,
    tzOffset: raw.tzOffset || undefined,
  });
  if (!parsed.success) return c.json({ error: "invalid query" }, 400);
  const q: UsageQuery = parsed.output;
  const rates = await loadRateTable(c.env.DB);
  return c.json(await usageQuery(c.env.DB, rates, c.var.viewer.userId, q));
});
