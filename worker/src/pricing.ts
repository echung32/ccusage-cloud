// Ported from pingdotgg/t3code apps/server/src/usage/usagePricing.ts@d0717f7 (MIT, Copyright (c) T3 Tools Inc.)
//
// Changes from T3: no override tables or provider-reported costs; only `chat` and `responses`
// entries are kept; a missing 1-hour write rate is always that speed and tier's 5-minute rate
// (T3 scales the standard ratio); fast and ultrafast rates are resolved at parse time, so every
// speed always has a rate; and the table serializes to a compact JSON row for D1.

export type Speed = 'standard' | 'fast' | 'ultrafast';

/** USD per token. */
export interface TokenRates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  /** Cache writes with a 1-hour TTL; the 5-minute rate when unpublished. */
  cacheWrite1h: number;
}

/** A request whose average prompt exceeds `thresholdTokens` bills every token at the tier. */
export interface TierRate {
  thresholdTokens: number;
  standard: TokenRates;
  fast: TokenRates;
  ultrafast: TokenRates;
}

export interface ModelRate {
  standard: TokenRates;
  fast: TokenRates;
  ultrafast: TokenRates;
  /** Sorted by ascending threshold; the highest exceeded one applies (R36). Often empty. */
  tiers: TierRate[];
}

export type RateTable = Map<string, ModelRate>;

// --- Parsing: T3's structure, where a missing speed is null rather than resolved. ---

interface SpeedRates {
  standard: TokenRates;
  fast: TokenRates | null;
  ultrafast: TokenRates | null;
}

interface ContextTier {
  thresholdTokens: number;
  rate: SpeedRates;
}

/** Omits LiteLLM's flex and batches variants, which transcripts do not record. */
interface ParsedRate extends SpeedRates {
  /** Sorted by descending threshold. */
  contextTiers: ContextTier[];
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Missing cache rates fall back to input pricing, scaled like the standard rates when this is a
// speed or tier variant. A missing 1-hour write rate is this variant's own 5-minute rate.
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (name: string, field: 'cacheRead' | 'cacheWrite5m') =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.input > 0 ? (standard[field] / standard.input) * input : input);
  const cacheWrite5m = cacheRate('cache_creation_input_token_cost', 'cacheWrite5m');
  return {
    input,
    output,
    cacheRead: cacheRate('cache_read_input_token_cost', 'cacheRead'),
    cacheWrite5m,
    cacheWrite1h: finiteNumber(entry[`cache_creation_input_token_cost_above_1hr${suffix}`]) ?? cacheWrite5m,
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    input: rates.input * multiple,
    output: rates.output * multiple,
    cacheRead: rates.cacheRead * multiple,
    cacheWrite5m: rates.cacheWrite5m * multiple,
    cacheWrite1h: rates.cacheWrite1h * multiple,
  };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry['provider_specific_entry'];
  if (typeof specific !== 'object' || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)['fast']);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ''): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    standard,
    fast: multiple === null ? readTokenRates(entry, `${suffix}_priority`, standard) : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

const CONTEXT_TIER_INPUT_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

// Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base.
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ContextTier[] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) thresholds.add(match[1]!);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base, base.output) ?? base;
      return { thresholdTokens: Number(threshold) * 1_000, rate: readSpeedRates(entry, standard, suffix) };
    })
    .sort((a, b) => b.thresholdTokens - a.thresholdTokens);
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set(['anthropic', 'deepseek', 'gemini', 'meta', 'mistral', 'openai', 'xai']);

// Everything else (embeddings, images, audio, ...) is never in a transcript, and keeping it would
// bloat the stored row.
const PRICED_MODES = new Set(['chat', 'responses']);

/** Drops models missing input or output rates to avoid understating cost. */
export function parseRateTable(litellmDoc: unknown): RateTable {
  const table = new Map<string, ParsedRate>();
  if (typeof litellmDoc !== 'object' || litellmDoc === null) return new Map();

  for (const [name, raw] of Object.entries(litellmDoc as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    if (!PRICED_MODES.has(entry['mode'] as string)) continue;
    const standard = readTokenRates(entry, '');
    if (standard === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    table.set(key, { ...readSpeedRates(entry, standard), contextTiers: readContextTiers(entry, standard) });
  }

  const aliasCandidates = new Map<string, { rate: ParsedRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf('/');
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }

  return new Map([...table].map(([key, rate]) => [key, resolveSpeeds(rate)]));
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite5m === b.cacheWrite5m &&
    a.cacheWrite1h === b.cacheWrite1h
  );
}

// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (
    !sameTokenRates(a.standard, b.standard) ||
    !sameTokenRates(fast, b.fast ?? fast) ||
    !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
  ) {
    return null;
  }
  return { standard: a.standard, fast, ultrafast };
}

function mergeContextTiers(a: ContextTier[], b: ContextTier[]): ContextTier[] | null {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length !== b.length) return null;
  const merged: ContextTier[] = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;
    merged.push({ thresholdTokens: tier.thresholdTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ParsedRate, b: ParsedRate): ParsedRate | null {
  const speeds = mergeSpeedRates(a, b);
  const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);
  return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers };
}

// T3's `ratesAt`, resolved ahead of time: no fast or ultrafast rate means standard, and a tier
// without the requested speed keeps the base rate for that speed, else the tier's standard rate.
function resolveSpeeds(rate: ParsedRate): ModelRate {
  return {
    standard: rate.standard,
    fast: rate.fast ?? rate.standard,
    ultrafast: rate.ultrafast ?? rate.standard,
    tiers: rate.contextTiers
      .map((tier) => ({
        thresholdTokens: tier.thresholdTokens,
        standard: tier.rate.standard,
        fast: tier.rate.fast ?? rate.fast ?? tier.rate.standard,
        ultrafast: tier.rate.ultrafast ?? rate.ultrafast ?? tier.rate.standard,
      }))
      .reverse(),
  };
}

// --- Lookup ---

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf('/');
  return slash === -1 ? key : key.slice(slash + 1);
}

// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
function bedrockBaseModelName(key: string): string {
  return key.startsWith('anthropic.') ? key.slice('anthropic.'.length) : key;
}

// Price Claude's bracketed context variants at the base tier, the only name the rate table knows.
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf('[');
  return bracket === -1 ? key : key.slice(0, bracket);
}

// Synthetic messages are unbilled; bare family names are generation-ambiguous and remain unpriced.
const UNPRICEABLE_MODELS = new Set(['<synthetic>', 'synthetic', 'opus', 'sonnet', 'haiku', 'fable']);

// Tables are not mutated after parsing, so resolved lookups can be cached per table.
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

export function lookupRate(t: RateTable, model: string): ModelRate | null {
  let resolved = resolvedRates.get(t);
  if (resolved === undefined) {
    resolved = new Map();
    resolvedRates.set(t, resolved);
  }
  let rate = resolved.get(model);
  if (rate === undefined) {
    rate = resolveRate(t, model);
    resolved.set(model, rate);
  }
  return rate;
}

function resolveRate(t: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  return t.get(key) ?? null;
}

/** A priceable model the table has no rate for; a newer table may list it. */
export function isUnlistedModel(t: RateTable, model: string): boolean {
  const bareName = bareModelName(stripVariantSuffix(normalizeRateKey(model)));
  return bareName.length > 0 && !UNPRICEABLE_MODELS.has(bareName) && lookupRate(t, model) === null;
}

// --- Pricing ---

export interface PricedGroup {
  costUsd: number;
  byType: { input: number; cacheRead: number; cacheWrite: number; output: number };
  /** Cost at the group's speed minus its cost at standard. */
  premiumUsd: number;
  /** What the cache reads would have cost as uncached input, at the group's speed. */
  cacheSavingsUsd: number;
}

export interface GroupTokens {
  input: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
  /** Model calls in the group; context tiers apply per request, so compare the average prompt. */
  requests: number;
}

function ratesAt(rate: ModelRate, speed: Speed, t: GroupTokens): TokenRates {
  const prompt = (t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h) / Math.max(1, t.requests);
  let tiered: ModelRate | TierRate = rate;
  for (const tier of rate.tiers) if (prompt > tier.thresholdTokens) tiered = tier;
  return tiered[speed];
}

function costByType(t: GroupTokens, r: TokenRates): PricedGroup['byType'] {
  return {
    input: t.input * r.input,
    cacheRead: t.cacheRead * r.cacheRead,
    cacheWrite: t.cacheWrite5m * r.cacheWrite5m + t.cacheWrite1h * r.cacheWrite1h,
    output: t.output * r.output,
  };
}

function sum(c: PricedGroup['byType']): number {
  return c.input + c.cacheRead + c.cacheWrite + c.output;
}

/** Reasoning tokens are already included in `output`; do not charge twice. */
export function priceGroup(rate: ModelRate, speed: Speed, t: GroupTokens): PricedGroup {
  const rates = ratesAt(rate, speed, t);
  const byType = costByType(t, rates);
  const costUsd = sum(byType);
  return {
    costUsd,
    byType,
    premiumUsd: speed === 'standard' ? 0 : costUsd - sum(costByType(t, ratesAt(rate, 'standard', t))),
    cacheSavingsUsd: t.cacheRead * (rates.input - rates.cacheRead),
  };
}

// --- Storage: one compact JSON row ---
//
// { "v": 1, "m": { "<key>": { "s": R, "f"?: R, "u"?: R, "t"?: [{ "k": threshold, "s": R, "f"?: R, "u"?: R }, ...] } } }
// where R is [input, output, cacheRead, cacheWrite5m, cacheWrite1h] and "t" lists the tiers in
// ascending threshold order. "f" and "u" are left out when equal to that block's "s", and "t"
// when there are no tiers.

const FORMAT_VERSION = 1;

type Packed = [number, number, number, number, number];
interface PackedSpeeds {
  s: Packed;
  f?: Packed;
  u?: Packed;
}
interface PackedRate extends PackedSpeeds {
  t?: Array<PackedSpeeds & { k: number }>;
}

function pack(r: TokenRates): Packed {
  return [r.input, r.output, r.cacheRead, r.cacheWrite5m, r.cacheWrite1h];
}

function packSpeeds(speeds: { standard: TokenRates; fast: TokenRates; ultrafast: TokenRates }): PackedSpeeds {
  const packed: PackedSpeeds = { s: pack(speeds.standard) };
  if (!sameTokenRates(speeds.fast, speeds.standard)) packed.f = pack(speeds.fast);
  if (!sameTokenRates(speeds.ultrafast, speeds.standard)) packed.u = pack(speeds.ultrafast);
  return packed;
}

export function serializeRateTable(t: RateTable): string {
  const m: Record<string, PackedRate> = {};
  for (const [key, rate] of t) {
    const packed: PackedRate = packSpeeds(rate);
    if (rate.tiers.length > 0) packed.t = rate.tiers.map((tier) => ({ k: tier.thresholdTokens, ...packSpeeds(tier) }));
    m[key] = packed;
  }
  return JSON.stringify({ v: FORMAT_VERSION, m });
}

function unpack(value: unknown): TokenRates | null {
  if (!Array.isArray(value) || value.length !== 5 || !value.every((n) => finiteNumber(n) !== null)) return null;
  const [input, output, cacheRead, cacheWrite5m, cacheWrite1h] = value as Packed;
  return { input, output, cacheRead, cacheWrite5m, cacheWrite1h };
}

function unpackSpeeds(value: unknown): { standard: TokenRates; fast: TokenRates; ultrafast: TokenRates } | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const standard = unpack(v['s']);
  const fast = v['f'] === undefined ? standard : unpack(v['f']);
  const ultrafast = v['u'] === undefined ? standard : unpack(v['u']);
  if (standard === null || fast === null || ultrafast === null) return null;
  return { standard, fast, ultrafast };
}

/** The stored tiers, or null if malformed or out of ascending order. */
function unpackTiers(value: unknown): TierRate[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const tiers: TierRate[] = [];
  for (const raw of value) {
    const speeds = unpackSpeeds(raw);
    if (speeds === null) return null;
    const k = finiteNumber((raw as Record<string, unknown>)['k']);
    const previous = tiers[tiers.length - 1];
    if (k === null || (previous !== undefined && k <= previous.thresholdTokens)) return null;
    tiers.push({ thresholdTokens: k, ...speeds });
  }
  return tiers;
}

/** A malformed row reads as an empty table (everything unpriced) until the next refresh. */
export function deserializeRateTable(s: string): RateTable {
  const table: RateTable = new Map();
  let doc: unknown;
  try {
    doc = JSON.parse(s);
  } catch {
    return table;
  }
  if (typeof doc !== 'object' || doc === null) return table;
  const { v, m } = doc as Record<string, unknown>;
  if (v !== FORMAT_VERSION || typeof m !== 'object' || m === null) return table;
  for (const [key, raw] of Object.entries(m as Record<string, unknown>)) {
    // A non-object entry fails here, before its fields are read; it is skipped, not fatal.
    const speeds = unpackSpeeds(raw);
    if (speeds === null) continue;
    const tiers = unpackTiers((raw as Record<string, unknown>)['t']);
    if (tiers === null) continue;
    table.set(key, { ...speeds, tiers });
  }
  return table;
}
