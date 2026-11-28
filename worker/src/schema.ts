import * as v from 'valibot';

export const SessionSchema = v.object({
  // M1 restricts sources to 'claude' on the CLI side (M1_SOURCES). The worker
  // accepts any string here; a server-side source allow-list (v.picklist) is
  // deferred to M2, which broadens the supported source set.
  source: v.string(),
  sessionId: v.string(),
  inputTokens: v.number(),
  outputTokens: v.number(),
  cacheCreationTokens: v.number(),
  cacheReadTokens: v.number(),
  totalTokens: v.number(),
  totalCost: v.number(),
  credits: v.optional(v.number()),
  firstActivity: v.nullish(v.string()),
  lastActivity: v.nullish(v.string()),
  modelsUsed: v.optional(v.array(v.string()), []),
  modelBreakdowns: v.optional(v.unknown()),
  projectPath: v.nullish(v.string()),
});

export const IngestSchema = v.object({
  sessions: v.pipe(v.array(SessionSchema), v.maxLength(1000)),
});

export type SessionPayload = v.InferOutput<typeof SessionSchema>;

export const DailyRowSchema = v.object({
  source: v.string(),
  day: v.string(),
  totalTokens: v.number(),
  totalCost: v.number(),
});

export const IngestDailySchema = v.object({
  days: v.pipe(v.array(DailyRowSchema), v.maxLength(1000)),
});

export type DailyPayload = v.InferOutput<typeof DailyRowSchema>;

/** The server's cap on buckets per `POST /ingest/usage`, summed over all entries. */
export const MAX_USAGE_BUCKETS = 500;

const Count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

export const UsageBucketSchema = v.object({
  // A real UTC hour: the shape, then a round trip through Date (rejects T99 and Feb 30).
  hour: v.pipe(
    v.string(),
    v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}$/),
    v.check((h) => {
      const ms = Date.parse(`${h}:00:00.000Z`);
      return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 13) === h;
    }, 'hour must be a real UTC hour'),
  ),
  sessionId: v.string(),
  model: v.string(),
  speed: v.picklist(['standard', 'fast', 'ultrafast']),
  projectPath: v.string(),
  input: Count,
  cacheRead: Count,
  cacheWrite5m: Count,
  cacheWrite1h: Count,
  output: Count,
  reasoning: Count,
  requests: Count,
  /** The ids ccusage used for this session, whose legacy `sessions` rows it supersedes. */
  legacyIds: v.pipe(v.array(v.string()), v.maxLength(4)),
});

/** Segment `seg` of the `segs` that a file's bucket set at `rev` was split into (R31). */
export const UsageFileSchema = v.pipe(
  v.object({
    fileKey: v.pipe(v.string(), v.regex(/^[0-9a-f]{16}$/)),
    source: v.picklist(['claude', 'codex', 'pi', 'opencode']),
    rev: Count,
    hash: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
    seg: Count,
    segs: v.pipe(Count, v.minValue(1)),
    buckets: v.pipe(v.array(UsageBucketSchema), v.maxLength(MAX_USAGE_BUCKETS)),
  }),
  v.check((f) => f.seg < f.segs, 'seg must be below segs'),
);

export const IngestUsageSchema = v.pipe(
  v.object({ files: v.array(UsageFileSchema) }),
  // R34: one weighted cap, where an entry with no buckets counts as one.
  v.check(
    (b) => b.files.reduce((n, f) => n + Math.max(1, f.buckets.length), 0) <= MAX_USAGE_BUCKETS,
    `at most ${MAX_USAGE_BUCKETS} buckets per request, an empty entry counting as one`,
  ),
  // R34: one entry per file, so each entry's accept decision is made against that file's stored state.
  v.check((b) => new Set(b.files.map((f) => f.fileKey)).size === b.files.length, 'duplicate fileKey'),
);

/** R35: the largest `POST /ingest/usage` body accepted, below D1's 2 MB limit on a bound string. */
export const MAX_USAGE_BODY_BYTES = 1_500_000;

export type UsageFilePayload = v.InferOutput<typeof UsageFileSchema>;
