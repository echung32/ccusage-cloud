import { describe, expect, it } from 'vitest';
import { initialCodexState, parseCodexLine, type CodexState } from '../../src/usage/codex.js';
import type { UsageRecord } from '../../src/usage/types.js';

const T0 = Date.parse('2026-11-01T10:00:00.000Z');
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
}

function usage(input: number, cached: number, output: number, reasoning = 0, cacheWrite = 0): Usage {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output,
  };
}

function add(a: Usage, b: Usage): Usage {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
    cache_write_input_tokens: a.cache_write_input_tokens + b.cache_write_input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    reasoning_output_tokens: a.reasoning_output_tokens + b.reasoning_output_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
  };
}

const sessionMeta = (payload: Record<string, unknown>, offsetMs = 0) =>
  JSON.stringify({
    timestamp: at(offsetMs),
    type: 'session_meta',
    payload: { id: 'S1', cwd: '/w/repo', ...payload },
  });

const turnContext = (model: string, offsetMs = 0) =>
  JSON.stringify({ timestamp: at(offsetMs), type: 'turn_context', payload: { model, turn_id: 't1' } });

const threadSettings = (serviceTier: string, offsetMs = 0) =>
  JSON.stringify({
    timestamp: at(offsetMs),
    type: 'event_msg',
    payload: { type: 'thread_settings_applied', thread_settings: { service_tier: serviceTier } },
  });

const tokenCount = (last: Usage, total: Usage | undefined, offsetMs = 0) =>
  JSON.stringify({
    timestamp: at(offsetMs),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { last_token_usage: last, ...(total === undefined ? {} : { total_token_usage: total }) },
    },
  });

const usageRecord = (u: Usage, offsetMs = 0, responseId?: string) =>
  JSON.stringify({
    timestamp: at(offsetMs),
    type: 'token_usage_record',
    payload: { usage: u, ...(responseId === undefined ? {} : { response_id: responseId }) },
  });

function feed(lines: string[], state: CodexState = initialCodexState()): UsageRecord[][] {
  return lines.map((line) => parseCodexLine(line, state));
}

const U1 = usage(1000, 800, 50, 10);

describe('parseCodexLine', () => {
  it('session_meta sets id and cwd', () => {
    const state = initialCodexState();
    expect(parseCodexLine(sessionMeta({}), state)).toEqual([]);
    expect(state.sessionId).toBe('S1');
    expect(state.cwd).toBe('/w/repo');
    expect(parseCodexLine(sessionMeta({ id: 'S2', cwd: '/w/other' }, 5), state)).toEqual([]);
    expect(state.sessionId).toBe('S1');
    expect(state.cwd).toBe('/w/repo');
  });

  it('token_count after turn_context', () => {
    const out = feed([sessionMeta({}), turnContext('gpt-6.2-sol'), tokenCount(U1, U1, 2000)]);
    expect(out[2]).toEqual([
      {
        source: 'codex',
        timestampMs: T0 + 2000,
        sessionId: 'S1',
        model: 'gpt-6.2-sol',
        speed: 'standard',
        cwd: '/w/repo',
        tokens: { input: 200, cacheRead: 800, cacheWrite5m: 0, cacheWrite1h: 0, output: 50, reasoning: 10 },
        requests: 1,
        dedupeKey: null,
      },
    ]);
  });

  it('subtracts cache writes from input and maps them to cacheWrite5m', () => {
    const u = usage(1000, 600, 50, 0, 300);
    const records = feed([sessionMeta({}), turnContext('gpt-6.2-sol'), tokenCount(u, u, 2000)])[2]!;
    expect(records[0]!.tokens).toEqual({
      input: 100,
      cacheRead: 600,
      cacheWrite5m: 300,
      cacheWrite1h: 0,
      output: 50,
      reasoning: 0,
    });
  });

  describe('priority tier', () => {
    const speedAfter = (lines: string[]) =>
      feed([sessionMeta({}), turnContext('gpt-6.2-sol'), ...lines, tokenCount(U1, U1, 2000)]).at(-1)![0]!.speed;

    it('priority is fast', () => expect(speedAfter([threadSettings('priority')])).toBe('fast'));
    it('fast is fast', () => expect(speedAfter([threadSettings('fast')])).toBe('fast'));
    it('ultrafast is ultrafast', () => expect(speedAfter([threadSettings('ultrafast')])).toBe('ultrafast'));
    it('default tier is standard', () => expect(speedAfter([threadSettings('default')])).toBe('standard'));
    it('no settings line is standard', () => expect(speedAfter([])).toBe('standard'));
  });

  it('repeated cumulative ignored', () => {
    const out = feed([
      sessionMeta({}),
      turnContext('gpt-6.2-sol'),
      tokenCount(U1, U1, 2000),
      tokenCount(U1, U1, 3000),
    ]);
    expect(out[2]).toHaveLength(1);
    expect(out[3]).toEqual([]);
  });

  it('zero-component counter ignored', () => {
    const zero = usage(0, 0, 0);
    const out = feed([sessionMeta({}), turnContext('gpt-6.2-sol'), tokenCount(zero, U1, 2000)]);
    expect(out[2]).toEqual([]);
  });

  it('fork copies suppressed', () => {
    const U2 = usage(500, 100, 20);
    const U3 = usage(300, 0, 30);
    const out = feed([
      sessionMeta({ forked_from_id: 'PARENT' }, 0),
      turnContext('gpt-6.2-sol', 10),
      tokenCount(U1, U1, 20),
      tokenCount(U2, add(U1, U2), 60),
      tokenCount(U3, add(add(U1, U2), U3), 1060),
    ]);
    expect(out[2]).toEqual([]);
    expect(out[3]).toEqual([]);
    expect(out[4]).toHaveLength(1);
    expect(out[4]![0]!.tokens.input).toBe(300);
    expect(out[4]![0]!.timestampMs).toBe(T0 + 1060);
  });

  it('subagent spawn metas are treated as forks', () => {
    const out = feed([
      sessionMeta({ source: { subagent: { thread_spawn: { parent_thread_id: 'PARENT' } } } }, 0),
      turnContext('gpt-6.2-sol', 10),
      tokenCount(U1, U1, 20),
    ]);
    expect(out[2]).toEqual([]);
  });

  it('no model yet', () => {
    const out = feed([sessionMeta({}), tokenCount(U1, U1, 2000)]);
    expect(out[1]).toEqual([]);
  });

  it('I4: a repeated identified request is billed once, also after its state is persisted', () => {
    const state = initialCodexState();
    const tokens = (rs: UsageRecord[]) => rs.reduce((n, r) => n + r.tokens.input + r.tokens.cacheRead + r.tokens.output, 0);
    const first = feed(
      [sessionMeta({}), turnContext('gpt-x', 1), usageRecord(usage(6, 0, 4), 2, 'resp-1'), usageRecord(usage(6, 0, 4), 3, 'resp-1')],
      state,
    ).flat();
    expect(first).toHaveLength(1);
    expect(tokens(first)).toBe(10);
    // An incremental read resumes from the persisted (JSON) state.
    const resumed = JSON.parse(JSON.stringify(state)) as CodexState;
    const later = feed([usageRecord(usage(6, 0, 4), 4, 'resp-1'), usageRecord(usage(6, 0, 4), 5, 'resp-2')], resumed).flat();
    expect(later).toHaveLength(1);
    expect(later[0]!.dedupeKey).toBe(JSON.stringify(['codex', 'S1', 'resp-2']));
    expect(tokens(later)).toBe(10);
  });

  it('identified ledger records carry a response-id dedupe key and mute snapshots', () => {
    const state = initialCodexState();
    const out = feed(
      [
        sessionMeta({}),
        turnContext('gpt-6.2-sol'),
        usageRecord(U1, 2000, 'resp_1'),
        tokenCount(U1, U1, 2001),
      ],
      state,
    );
    expect(out[2]).toHaveLength(1);
    expect(out[2]![0]!.dedupeKey).toBe(JSON.stringify(['codex', 'S1', 'resp_1']));
    expect(out[2]![0]!.tokens.input).toBe(200);
    expect(out[3]).toEqual([]);
  });

  it('bills anonymous ledger requests that a snapshot leaves out', () => {
    const U2 = usage(500, 100, 20);
    const U3 = usage(300, 0, 30);
    const out = feed([
      sessionMeta({}),
      turnContext('gpt-6.2-sol'),
      tokenCount(U1, U1, 1000),
      usageRecord(U2, 2000),
      usageRecord(U3, 3000),
      tokenCount(U3, add(add(U1, U2), U3), 3001),
    ]);
    expect(out[3]).toEqual([]);
    expect(out[4]).toEqual([]);
    expect(out[5]!.map((r) => [r.timestampMs, r.tokens.input])).toEqual([
      [T0 + 2000, 400],
      [T0 + 3001, 300],
    ]);
  });

  it('counts malformed records', () => {
    const state = initialCodexState();
    const bad = { ...U1, total_tokens: 1 };
    feed([sessionMeta({}), turnContext('gpt-6.2-sol'), tokenCount(bad, undefined, 1000)], state);
    expect(state.malformedRecords).toBe(1);
  });

  it('a repeated snapshot keeps pending ledger usage', () => {
    const U10 = usage(10, 0, 0);
    const U20 = usage(20, 0, 0);
    const U30 = usage(30, 0, 0);
    const state = initialCodexState();
    const out = feed(
      [
        sessionMeta({}),
        turnContext('gpt-6.2-sol'),
        tokenCount(U10, U10, 1000),
        usageRecord(U20, 2000),
        tokenCount(U10, U10, 1000),
        usageRecord(U30, 3000),
        tokenCount(U30, usage(60, 0, 0), 3001),
      ],
      state,
    );
    expect(out.flat().map((r) => [r.timestampMs - T0, r.tokens.input])).toEqual([
      [1000, 10],
      [2000, 20],
      [3001, 30],
    ]);
    expect(state.malformedRecords).toBe(0);
  });

  it('an earlier sequence start replayed after a restart is not billed again', () => {
    const U10 = usage(10, 0, 0);
    const U20 = usage(20, 0, 0);
    const U5 = usage(5, 0, 0);
    const U7 = usage(7, 0, 0);
    const state = initialCodexState();
    const out = feed(
      [
        sessionMeta({}),
        turnContext('gpt-6.2-sol'),
        tokenCount(U10, U10, 1000),
        tokenCount(U20, usage(30, 0, 0), 2000),
        tokenCount(U5, U5, 3000),
        tokenCount(U10, U10, 1000),
        // The replay keeps the restarted baseline, and a genuinely later restart still bills.
        tokenCount(U5, usage(10, 0, 0), 4000),
        tokenCount(U7, U7, 5000),
      ],
      state,
    );
    expect(out.flat().map((r) => [r.timestampMs - T0, r.tokens.input])).toEqual([
      [1000, 10],
      [2000, 20],
      [3000, 5],
      [4000, 5],
      [5000, 7],
    ]);
    expect(state.malformedRecords).toBe(0);
  });

  const billedInputs = (lines: string[], state = initialCodexState()) =>
    feed([sessionMeta({}), turnContext('gpt-6.2-sol'), ...lines], state)
      .flat()
      .map((r) => r.tokens.input);

  it('a replayed start is not billed again when two starts share a millisecond', () => {
    const state = initialCodexState();
    const U10 = usage(10, 0, 0);
    const U5 = usage(5, 0, 0);
    expect(
      billedInputs([tokenCount(U10, U10, 1000), tokenCount(U5, U5, 1000), tokenCount(U10, U10, 1000)], state),
    ).toEqual([10, 5]);
    expect(state.malformedRecords).toBe(0);
  });

  it('bills an unseen restart stamped before the baseline', () => {
    const state = initialCodexState();
    const U10 = usage(10, 0, 0);
    const U5 = usage(5, 0, 0);
    expect(
      billedInputs(
        [
          tokenCount(U10, U10, 1000),
          tokenCount(usage(20, 0, 0), usage(30, 0, 0), 2000),
          tokenCount(U5, U5, 1999),
          tokenCount(usage(3, 0, 0), usage(8, 0, 0), 2001),
        ],
        state,
      ),
    ).toEqual([10, 20, 5, 3]);
    expect(state.malformedRecords).toBe(0);
  });

  it('forgets seen starts once the counters reset to zero', () => {
    const U10 = usage(10, 0, 0);
    const marker = { ...usage(0, 0, 0), total_tokens: 26387 };
    expect(
      billedInputs([
        tokenCount(U10, U10, 1000),
        tokenCount(marker, usage(0, 0, 0), 1500),
        tokenCount(U10, U10, 1000),
        tokenCount(usage(3, 0, 0), usage(13, 0, 0), 2000),
      ]),
    ).toEqual([10, 10, 3]);
  });

  it('remembers every start until a reset, so an early start replayed after 65 restarts bills 0', () => {
    const state = initialCodexState();
    const start = (index: number) => usage(10 + index, 0, 0);
    const starts = Array.from({ length: 65 }, (_, index) => tokenCount(start(index), start(index), 1000 + index));
    const billed = billedInputs([...starts, tokenCount(start(0), start(0), 1000)], state);
    expect(billed).toEqual(Array.from({ length: 65 }, (_, index) => 10 + index));
    expect(state.lastCumulativeUsage).toEqual(start(64));
    expect(state.seenSequenceStarts).toHaveLength(65);
    for (const seen of state.seenSequenceStarts) expect(seen).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a rejected zero-total snapshot keeps the replay history', () => {
    const state = initialCodexState();
    const U10 = usage(10, 0, 0);
    expect(
      billedInputs(
        [
          tokenCount(U10, U10, 1000),
          tokenCount(usage(20, 0, 0), usage(30, 0, 0), 2000),
          // Older than the baseline, so rejected as a replay rather than accepted as a reset.
          tokenCount(usage(1, 0, 0), usage(0, 0, 0), 1500),
          tokenCount(U10, U10, 1000),
          tokenCount(usage(3, 0, 0), usage(33, 0, 0), 3000),
        ],
        state,
      ),
    ).toEqual([10, 20, 3]);
    expect(state.malformedRecords).toBe(1);
  });

  it('skips invalid JSON', () => {
    expect(parseCodexLine('{not json', initialCodexState())).toEqual([]);
  });

  it('state round-trips through JSON', () => {
    const U2 = usage(500, 100, 20);
    const U3 = usage(300, 0, 30);
    const U4 = usage(700, 200, 40, 5);
    const lines = [
      sessionMeta({ forked_from_id: 'PARENT' }, 0),
      turnContext('gpt-6.2-sol', 10),
      threadSettings('priority', 15),
      tokenCount(U1, U1, 20),
      tokenCount(U2, add(U1, U2), 60),
      tokenCount(U3, add(add(U1, U2), U3), 1060),
      usageRecord(U2, 1500),
      usageRecord(U4, 2000),
      tokenCount(U4, add(add(add(add(U1, U2), U3), U2), U4), 2001),
      tokenCount(U4, add(add(add(add(U1, U2), U3), U2), U4), 2002),
      tokenCount({ ...U1, total_tokens: 1 }, undefined, 2500),
      usageRecord(U2, 3000, 'resp_9'),
      tokenCount(U2, U2, 3001),
      tokenCount(U1, undefined, 5000),
      turnContext('gpt-6.2-sol', 6000),
      tokenCount(U3, undefined, 6001),
    ];
    const live = initialCodexState();
    const expected = lines.map((line) => parseCodexLine(line, live));

    let stored: unknown = initialCodexState();
    const resumed = lines.map((line) => {
      const state = JSON.parse(JSON.stringify(stored)) as CodexState;
      const out = parseCodexLine(line, state);
      stored = state;
      return out;
    });

    expect(resumed).toEqual(expected);
    expect(JSON.parse(JSON.stringify(stored))).toEqual(JSON.parse(JSON.stringify(live)));
    expect(expected.flat().map((r) => [r.timestampMs - T0, r.speed, r.dedupeKey !== null])).toEqual([
      [1060, 'fast', false],
      [1500, 'fast', false],
      [2001, 'fast', false],
      [3000, 'fast', true],
      [6001, 'fast', false],
    ]);
    expect(live.malformedRecords).toBe(1);
  });
});
