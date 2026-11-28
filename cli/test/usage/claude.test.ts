import { describe, expect, it } from 'vitest';
import { parseClaudeLine } from '../../src/usage/claude.js';

const usage = {
  input_tokens: 2,
  cache_read_input_tokens: 27146,
  cache_creation_input_tokens: 25652,
  cache_creation: { ephemeral_1h_input_tokens: 25000, ephemeral_5m_input_tokens: 652 },
  output_tokens: 350,
  output_tokens_details: { thinking_tokens: 292 },
  speed: 'standard',
};

function line(over: Record<string, unknown> = {}, usageOver?: Record<string, unknown> | null) {
  const u = usageOver === null ? undefined : { ...usage, ...usageOver };
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-11-01T10:00:00.000Z',
    sessionId: 's1',
    cwd: '/work/proj',
    requestId: 'req_1',
    message: { id: 'msg_1', model: 'claude-opus-4-5', usage: u },
    ...over,
  });
}

describe('parseClaudeLine', () => {
  it('maps usage channels', () => {
    expect(parseClaudeLine(line())).toEqual([
      {
        source: 'claude',
        timestampMs: Date.parse('2026-11-01T10:00:00.000Z'),
        sessionId: 's1',
        model: 'claude-opus-4-5',
        speed: 'standard',
        cwd: '/work/proj',
        tokens: {
          input: 2,
          cacheRead: 27146,
          cacheWrite5m: 652,
          cacheWrite1h: 25000,
          output: 350,
          reasoning: 292,
        },
        requests: 1,
        dedupeKey: 'msg_1:req_1',
      },
    ]);
  });

  it('speed fast', () => {
    expect(parseClaudeLine(line({}, { speed: 'fast' }))[0]!.speed).toBe('fast');
  });

  it('missing cache_creation split', () => {
    const recs = parseClaudeLine(
      line({}, { cache_creation_input_tokens: 100, cache_creation: undefined }),
    );
    expect(recs[0]!.tokens.cacheWrite5m).toBe(100);
    expect(recs[0]!.tokens.cacheWrite1h).toBe(0);
  });

  it('skips non-assistant, synthetic, invalid json, no usage', () => {
    expect(parseClaudeLine(line({ type: 'user' }))).toEqual([]);
    expect(
      parseClaudeLine(line({ message: { id: 'm', model: '<synthetic>', usage } })),
    ).toEqual([]);
    expect(parseClaudeLine('{not json')).toEqual([]);
    expect(parseClaudeLine(line({}, null))).toEqual([]);
  });

  it('strips CRLF', () => {
    expect(parseClaudeLine(line() + '\r')).toEqual(parseClaudeLine(line()));
  });

  it('emits advisor iterations as separate records under their own model', () => {
    const recs = parseClaudeLine(
      line(
        {},
        {
          iterations: [
            { type: 'message', model: 'claude-opus-4-5', input_tokens: 9, output_tokens: 9 },
            {
              type: 'advisor_message',
              model: 'claude-sonnet-4-5',
              input_tokens: 10,
              cache_read_input_tokens: 20,
              cache_creation_input_tokens: 30,
              cache_creation: { ephemeral_1h_input_tokens: 5 },
              output_tokens: 40,
            },
            { type: 'advisor_message', model: '<synthetic>', input_tokens: 1 },
          ],
        },
      ),
    );
    expect(recs).toHaveLength(2);
    expect(recs[0]!.model).toBe('claude-opus-4-5');
    expect(recs[0]!.tokens.input).toBe(2);
    expect(recs[1]).toMatchObject({
      model: 'claude-sonnet-4-5',
      sessionId: 's1',
      speed: 'standard',
      requests: 1,
      dedupeKey: 'msg_1:req_1:advisor:1',
      tokens: {
        input: 10,
        cacheRead: 20,
        cacheWrite5m: 25,
        cacheWrite1h: 5,
        output: 40,
        reasoning: 0,
      },
    });
  });
});
