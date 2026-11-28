// Ported from pingdotgg/t3code apps/server/src/provider/Drivers/codexUsage.ts@d0717f7 (MIT, Copyright (c) T3 Tools Inc.)
import { createHash } from 'node:crypto';
import { isObject, parseTimestampMs } from './parse-helpers.js';
import type { Speed, UsageRecord } from './types.js';

interface CodexTokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
}

const CODEX_USAGE_FIELDS: readonly (keyof CodexTokenUsage)[] = [
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens',
];

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCodexTokenUsage(usage: Record<keyof CodexTokenUsage, unknown>): usage is CodexTokenUsage {
  if (!CODEX_USAGE_FIELDS.every((key) => isTokenCount(usage[key]))) return false;
  const valid = usage as CodexTokenUsage;
  return (
    valid.cached_input_tokens + valid.cache_write_input_tokens <= valid.input_tokens &&
    valid.reasoning_output_tokens <= valid.output_tokens &&
    valid.total_tokens >= valid.input_tokens + valid.output_tokens
  );
}

function readCodexTokenUsage(value: unknown): CodexTokenUsage | null {
  if (!isObject(value) || Array.isArray(value)) return null;
  const input = value['input_tokens'];
  const output = value['output_tokens'];
  if (typeof input !== 'number' || typeof output !== 'number') return null;
  const usage = {
    input_tokens: input,
    cached_input_tokens: value['cached_input_tokens'] === undefined ? 0 : value['cached_input_tokens'],
    cache_write_input_tokens:
      value['cache_write_input_tokens'] === undefined ? 0 : value['cache_write_input_tokens'],
    output_tokens: output,
    reasoning_output_tokens:
      value['reasoning_output_tokens'] === undefined ? 0 : value['reasoning_output_tokens'],
    total_tokens: value['total_tokens'] === undefined ? input + output : value['total_tokens'],
  };
  return isCodexTokenUsage(usage) ? usage : null;
}

function combineCodexUsage(
  a: CodexTokenUsage | null,
  b: CodexTokenUsage,
  sign: 1 | -1,
): CodexTokenUsage | null {
  return readCodexTokenUsage(
    Object.fromEntries(CODEX_USAGE_FIELDS.map((key) => [key, (a?.[key] ?? 0) + sign * b[key]])),
  );
}

// Every move of the baseline dates it, so an older snapshot re-emitted later is never a rewind.
function dateCodexBaseline(state: CodexState, timestampMs: number) {
  state.latestCumulativeAtMs = Math.max(state.latestCumulativeAtMs ?? timestampMs, timestampMs);
}

// A zeroed baseline rebases the counters, so the sequence starts measured against it are forgotten.
function rebaseCodexUsage(state: CodexState, cumulative: CodexTokenUsage, timestampMs: number) {
  state.lastCumulativeUsage = cumulative;
  dateCodexBaseline(state, timestampMs);
  state.unreportedRequests = null;
  if (cumulative.input_tokens + cumulative.output_tokens === 0) state.seenSequenceStarts = [];
}

// Restarts are few between resets, so every one is kept; a short digest keeps the persisted state compact.
function sequenceStartId(timestampMs: number, last: CodexTokenUsage): string {
  return createHash('sha256').update(JSON.stringify([timestampMs, last])).digest('hex').slice(0, 16);
}

// A repeated identified request is billed once; a short digest keeps the persisted state compact.
function responseDigest(sessionId: string, responseId: string): string {
  return createHash('sha256').update(JSON.stringify([sessionId, responseId])).digest('hex').slice(0, 16);
}

function advanceCodexUsage(previous: CodexTokenUsage | null, last: CodexTokenUsage) {
  return combineCodexUsage(previous, last, 1);
}

// What a request is billed as is fixed when it is read, not when a later snapshot reconciles it.
interface CodexRequestAttribution {
  timestampMs: number;
  model: string;
  speed: Speed;
}

interface CodexUnreportedRequest extends CodexRequestAttribution {
  usage: CodexTokenUsage;
}

// An interrupted turn can end before a snapshot reports its last request. Bill those requests only
// when the `token_usage_record`s since the previous snapshot explain the whole gap; `last` is the
// final one.
function unreportedRequests(
  previous: CodexTokenUsage | null,
  cumulative: CodexTokenUsage,
  last: CodexTokenUsage,
  pending: readonly CodexUnreportedRequest[] | null,
): CodexUnreportedRequest[] | null {
  if (
    previous === null ||
    pending === null ||
    CODEX_USAGE_FIELDS.some(
      (key) =>
        cumulative[key] - previous[key] !==
        pending.reduce((sum, request) => sum + request.usage[key], 0),
    )
  ) {
    return null;
  }
  const final = pending.at(-1)!;
  const remainder = combineCodexUsage(final.usage, last, -1);
  if (remainder === null) return null;
  return [...pending.slice(0, -1), { ...final, usage: remainder }].filter(
    (request) => request.usage.input_tokens + request.usage.output_tokens > 0,
  );
}

// A rewound snapshot vouches only for the request it reports, so the anonymous requests read before
// it can be neither billed nor ruled out as that request's prefix.
function discardedRequests(pending: readonly CodexUnreportedRequest[] | null, last: CodexTokenUsage) {
  const final = pending?.at(-1);
  if (pending === null || final === undefined) return 0;
  const reported = CODEX_USAGE_FIELDS.every((key) => final.usage[key] === last[key]);
  return pending.length - (reported ? 1 : 0);
}

/**
 * Per-rollout scan state, carried across lines and persisted between incremental reads, so every
 * field is plain JSON. Codex `token_count` events carry no model or service tier, so both are
 * carried forward: the model from the most recent `turn_context`, the tier from the most recent
 * `thread_settings_applied`.
 */
export interface CodexState {
  sessionId: string;
  /** Raw working directory from the first `session_meta`, '' if unknown. */
  cwd: string;
  model: string;
  speed: Speed;
  sawSessionMeta: boolean;
  lastUsageSignature: string | null;
  lastCumulativeUsage: CodexTokenUsage | null;
  /** Digests of the counter restarts (`[timestampMs, last]`) billed since the last zero reset. */
  seenSequenceStarts: string[];
  /** Digests of the identified requests (`[sessionId, response_id]`) already billed in this rollout. */
  seenResponses: string[];
  /** null when no baseline move has been dated yet. */
  latestCumulativeAtMs: number | null;
  /** `token_usage_record` usage since the last cumulative snapshot, one entry per record. */
  unreportedRequests: CodexUnreportedRequest[] | null;
  requestLedgerActive: boolean;
  /** Malformed or inconsistent usage records skipped so far. */
  malformedRecords: number;
  suppressingForkCopies: boolean;
  forkCopyAnchorMs: number;
}

export function initialCodexState(): CodexState {
  return {
    sessionId: '',
    cwd: '',
    model: '',
    speed: 'standard',
    sawSessionMeta: false,
    lastUsageSignature: null,
    lastCumulativeUsage: null,
    seenSequenceStarts: [],
    seenResponses: [],
    latestCumulativeAtMs: null,
    unreportedRequests: null,
    requestLedgerActive: false,
    malformedRecords: 0,
    suppressingForkCopies: false,
    forkCopyAnchorMs: 0,
  };
}

/** Forks copy and restamp parent history in a burst (0-40ms gaps); genuine child usage follows a model turn (5s+ observed). */
const FORK_COPY_MAX_GAP_MS = 1000;

function isForkedSessionMeta(payload: Record<string, unknown>): boolean {
  if (typeof payload['forked_from_id'] === 'string') return true;
  const source = payload['source'];
  if (!isObject(source)) return false;
  const subagent = source['subagent'];
  if (!isObject(subagent)) return false;
  const spawn = subagent['thread_spawn'];
  if (!isObject(spawn)) return false;
  return typeof spawn['parent_thread_id'] === 'string';
}

// The first usage line past the copied burst ends suppression for the rest of the rollout.
function isForkCopy(state: CodexState, timestampMs: number): boolean {
  if (!state.suppressingForkCopies) return false;
  if (timestampMs - state.forkCopyAnchorMs < FORK_COPY_MAX_GAP_MS) {
    state.forkCopyAnchorMs = timestampMs;
    return true;
  }
  state.suppressingForkCopies = false;
  state.lastUsageSignature = null;
  return false;
}

/**
 * Parses one rollout line, mutating `state`. Identified request-ledger entries report spending
 * independently of context snapshots; legacy snapshots validate request deltas against cumulative
 * counters.
 */
export function parseCodexLine(line: string, state: CodexState): UsageRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(parsed)) return [];

  const record = parsed;
  const payloadRecord = record['payload'];
  if (!isObject(payloadRecord)) return [];
  const payloadType = payloadRecord['type'];

  if (record['type'] === 'session_meta') {
    // Only the first meta identifies this session; copied ancestor metas would misattribute later records.
    if (state.sawSessionMeta) return [];
    state.sawSessionMeta = true;
    const id = payloadRecord['id'] ?? payloadRecord['session_id'];
    if (typeof id === 'string') state.sessionId = id;
    if (typeof payloadRecord['cwd'] === 'string') state.cwd = payloadRecord['cwd'];
    const metaTimestampMs = parseTimestampMs(record['timestamp']);
    if (metaTimestampMs !== null && isForkedSessionMeta(payloadRecord)) {
      state.suppressingForkCopies = true;
      state.forkCopyAnchorMs = metaTimestampMs;
    }
    return [];
  }

  if (record['type'] === 'turn_context') {
    state.requestLedgerActive = false;
    if (typeof payloadRecord['model'] === 'string') state.model = payloadRecord['model'];
    return [];
  }

  // Request ledgers include spending that context snapshots can omit.
  if (record['type'] === 'token_usage_record') {
    const timestampMs = parseTimestampMs(record['timestamp']);
    const usage = readCodexTokenUsage(payloadRecord['usage']);
    if (timestampMs === null || usage === null || state.model.length === 0) return [];
    // Copied history is already billed in the parent.
    if (isForkCopy(state, timestampMs)) return [];
    const responseId = payloadRecord['response_id'];
    if (typeof responseId === 'string' && responseId.length > 0) {
      // Codex can write the same request twice; only its first record moves the baseline (R48).
      const digest = responseDigest(state.sessionId, responseId);
      if (state.seenResponses.includes(digest)) return [];
      state.seenResponses.push(digest);
      const pending = state.unreportedRequests ?? [];
      state.requestLedgerActive = true;
      for (const request of pending) {
        state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, request.usage);
      }
      state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, usage);
      dateCodexBaseline(state, timestampMs);
      state.unreportedRequests = null;
      return [
        ...pending.map((request) => codexRequestRecord(state, request.usage, request)),
        {
          ...codexRequestRecord(state, usage, codexAttribution(state, timestampMs)),
          dedupeKey: JSON.stringify(['codex', state.sessionId, responseId]),
        },
      ];
    }
    state.requestLedgerActive = false;
    (state.unreportedRequests ??= []).push({ ...codexAttribution(state, timestampMs), usage });
    return [];
  }

  if (payloadType === 'thread_settings_applied') {
    const settings = payloadRecord['thread_settings'];
    if (isObject(settings)) state.speed = codexSpeed(settings['service_tier']);
    return [];
  }

  if (payloadType !== 'token_count') return [];

  const info = payloadRecord['info'];
  if (!isObject(info)) return [];

  // Codex may re-emit these counters after the model or timestamp becomes available.
  const timestampMs = parseTimestampMs(record['timestamp']);
  if (timestampMs === null || state.model.length === 0) return [];

  const last = readCodexTokenUsage(info['last_token_usage']);
  const rawCumulative = info['total_token_usage'];
  const hasCumulative = rawCumulative !== undefined && rawCumulative !== null;
  const cumulative = hasCumulative ? readCodexTokenUsage(rawCumulative) : null;

  if (isForkCopy(state, timestampMs)) {
    // Copied history is already billed in the parent, but establishes the child's baseline.
    const signature = last === null ? null : JSON.stringify(last);
    if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);
    else if (!hasCumulative && last !== null && signature !== state.lastUsageSignature) {
      state.lastCumulativeUsage = advanceCodexUsage(state.lastCumulativeUsage, last);
      dateCodexBaseline(state, timestampMs);
    }
    state.lastUsageSignature = signature;
    return [];
  }

  // Context snapshots can rewind on resume and omit compaction spending; identified requests are authoritative.
  if (state.requestLedgerActive) {
    if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);
    return [];
  }

  const previous = state.lastCumulativeUsage;
  const latestCumulativeAtMs = state.latestCumulativeAtMs;
  const pending = state.unreportedRequests;
  const seenSequenceStarts = state.seenSequenceStarts;
  // A replayed snapshot is not the next baseline, and the requests read since it stay unexplained.
  // Nor is it a reset, so the starts a zeroed replay cleared are still known.
  const keepBaseline = () => {
    state.lastCumulativeUsage = previous;
    state.latestCumulativeAtMs = latestCumulativeAtMs;
    state.unreportedRequests = pending;
    state.seenSequenceStarts = seenSequenceStarts;
  };
  // A valid snapshot remains the next baseline even when its paired request is malformed.
  if (cumulative !== null) rebaseCodexUsage(state, cumulative, timestampMs);
  if (last === null || (hasCumulative && cumulative === null)) {
    noteMalformedRecord(state);
    return [];
  }

  // Zero-component counters report context size, not a request: fill_to_context_window, or the
  // post-compaction marker whose total is the new context size (its cumulative may reset to zero).
  if (last.input_tokens + last.output_tokens === 0) {
    state.lastUsageSignature = null;
    return [];
  }

  if (
    cumulative !== null &&
    previous !== null &&
    CODEX_USAGE_FIELDS.every((key) => cumulative[key] === previous[key])
  ) {
    // An unchanged snapshot reports none of the requests read since the last one.
    state.unreportedRequests = pending;
    return [];
  }

  if (last.total_tokens !== last.input_tokens + last.output_tokens) {
    noteMalformedRecord(state);
    return [];
  }

  const signature = JSON.stringify(last);
  let unreported: readonly CodexUnreportedRequest[] = [];
  if (cumulative !== null) {
    // A session resumed in a new Codex process restarts its cumulative counters at this request.
    const restarted = CODEX_USAGE_FIELDS.every((key) => cumulative[key] === last[key]);
    const sequenceStart = sequenceStartId(timestampMs, last);
    // Only an already-billed start event is a replay, whatever its timestamp; an unseen one is a
    // genuine restart, and a later request can restart with identical counters. A replay keeps the
    // current baseline, its age and the requests still pending against it.
    if (restarted && state.seenSequenceStarts.includes(sequenceStart)) {
      keepBaseline();
      return [];
    }
    // Forks and paginated continuations can inherit totals without copying a counter snapshot, and
    // a later request can continue from an earlier snapshot; a re-emitted old snapshot is not later.
    // Only bill the latest request, and require the unseen prefix to be valid usage too. A baseline
    // of unknown age cannot order the snapshot.
    const lowered =
      previous !== null && CODEX_USAGE_FIELDS.some((key) => cumulative[key] < previous[key]);
    const rewound = lowered && latestCumulativeAtMs !== null && timestampMs > latestCumulativeAtMs;
    const reconciled =
      previous === null || rewound
        ? combineCodexUsage(cumulative, last, -1) !== null
        : CODEX_USAGE_FIELDS.every((key) => cumulative[key] - previous[key] === last[key]);
    if (!restarted && !reconciled) {
      const bridged = unreportedRequests(previous, cumulative, last, pending);
      if (bridged === null) {
        // A rejected snapshot from before the baseline's time is a replay, not the next baseline.
        // At the baseline's own time only lower counters are one; zeroed counters still rebase.
        const replayed =
          latestCumulativeAtMs !== null &&
          (timestampMs < latestCumulativeAtMs ||
            (timestampMs === latestCumulativeAtMs &&
              lowered &&
              cumulative.input_tokens + cumulative.output_tokens > 0));
        if (replayed) keepBaseline();
        noteMalformedRecord(state);
        return [];
      }
      unreported = bridged;
    } else if (!restarted && rewound) {
      noteMalformedRecord(state, discardedRequests(pending, last));
    }
    if (restarted) state.seenSequenceStarts.push(sequenceStart);
  } else {
    if (signature === state.lastUsageSignature) return [];
    // Advance expected totals for billed legacy requests so a cumulative re-emission is stale.
    const advanced = advanceCodexUsage(previous, last);
    if (advanced === null) {
      noteMalformedRecord(state);
      return [];
    }
    state.lastCumulativeUsage = advanced;
    dateCodexBaseline(state, timestampMs);
  }
  state.lastUsageSignature = signature;

  return [
    ...unreported.map((request) => codexRequestRecord(state, request.usage, request)),
    codexRequestRecord(state, last, codexAttribution(state, timestampMs)),
  ];
}

function noteMalformedRecord(state: CodexState, count = 1) {
  state.malformedRecords += count;
}

function codexAttribution(state: CodexState, timestampMs: number): CodexRequestAttribution {
  return { timestampMs, model: state.model, speed: state.speed };
}

function codexRequestRecord(
  state: CodexState,
  usage: CodexTokenUsage,
  { timestampMs, model, speed }: CodexRequestAttribution,
): UsageRecord {
  return {
    source: 'codex',
    timestampMs,
    sessionId: state.sessionId,
    model,
    speed,
    cwd: state.cwd,
    tokens: {
      // Codex reports `input_tokens` inclusive of the cached and cache-write portions.
      input: usage.input_tokens - usage.cached_input_tokens - usage.cache_write_input_tokens,
      cacheRead: usage.cached_input_tokens,
      // Codex has no 1-hour cache-write split.
      cacheWrite5m: usage.cache_write_input_tokens,
      cacheWrite1h: 0,
      output: usage.output_tokens,
      // Reported inside output_tokens, surfaced separately for the token mix.
      reasoning: usage.reasoning_output_tokens,
    },
    requests: 1,
    dedupeKey: null,
  };
}

/** Missing, default and standard tiers bill as standard; fast aliases priority. */
function codexSpeed(serviceTier: unknown): Speed {
  if (serviceTier === 'priority' || serviceTier === 'fast') return 'fast';
  if (serviceTier === 'ultrafast') return 'ultrafast';
  return 'standard';
}

const SPEEDS: readonly unknown[] = ['standard', 'fast', 'ultrafast'];
/** The largest |ms| a JS Date can hold. */
const MAX_TIME_MS = 8.64e15;

function isTimeMs(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_TIME_MS;
}

function isStoredUsage(value: unknown): value is CodexTokenUsage {
  return (
    isObject(value) &&
    !Array.isArray(value) &&
    isCodexTokenUsage(value as Record<keyof CodexTokenUsage, unknown>)
  );
}

function isStoredRequest(value: unknown): boolean {
  return (
    isObject(value) &&
    isTimeMs(value['timestampMs']) &&
    typeof value['model'] === 'string' &&
    SPEEDS.includes(value['speed']) &&
    isStoredUsage(value['usage'])
  );
}

/** Whether a persisted value has every field `parseCodexLine` reads, so an append can resume from it. */
export function isCodexState(value: unknown): value is CodexState {
  if (!isObject(value)) return false;
  const s = value;
  const starts = s['seenSequenceStarts'];
  const responses = s['seenResponses'];
  const pending = s['unreportedRequests'];
  return (
    typeof s['sessionId'] === 'string' &&
    typeof s['cwd'] === 'string' &&
    typeof s['model'] === 'string' &&
    SPEEDS.includes(s['speed']) &&
    typeof s['sawSessionMeta'] === 'boolean' &&
    (s['lastUsageSignature'] === null || typeof s['lastUsageSignature'] === 'string') &&
    (s['lastCumulativeUsage'] === null || isStoredUsage(s['lastCumulativeUsage'])) &&
    Array.isArray(starts) &&
    starts.every((x) => typeof x === 'string') &&
    Array.isArray(responses) &&
    responses.every((x) => typeof x === 'string') &&
    (s['latestCumulativeAtMs'] === null || isTimeMs(s['latestCumulativeAtMs'])) &&
    (pending === null || (Array.isArray(pending) && pending.every(isStoredRequest))) &&
    typeof s['requestLedgerActive'] === 'boolean' &&
    Number.isSafeInteger(s['malformedRecords']) &&
    typeof s['suppressingForkCopies'] === 'boolean' &&
    isTimeMs(s['forkCopyAnchorMs'])
  );
}
