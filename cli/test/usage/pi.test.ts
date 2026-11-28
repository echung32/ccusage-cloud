import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { piRoots } from '../../src/usage/files.js';
import { createPiParser, piSessionId } from '../../src/usage/pi.js';
import { legacyIdsFor } from '../../src/usage/project.js';

const TS = '2026-10-08T11:55:49.652Z';
const USAGE = { input: 9879, output: 207, cacheRead: 24960, cacheWrite: 3, reasoning: 8 };

function reply(
  over: Record<string, unknown> = {},
  msg: Record<string, unknown> = {},
  line: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: 'message',
    timestamp: TS,
    message: {
      role: 'assistant',
      model: 'gpt-6.1-sol',
      responseId: 'resp_1',
      timestamp: 1791460549663,
      usage: { ...USAGE, ...over },
      ...msg,
    },
    ...line,
  });
}
const header = JSON.stringify({ type: 'session', cwd: '/w' });

describe('piSessionId', () => {
  it('takes the part after the first underscore', () => {
    expect(
      piSessionId('/x/--a--/2026-10-08T11-44-32-796Z_01a11b54-501b-7667-a4f2-7c59ee5b6f82.jsonl'),
    ).toBe('01a11b54-501b-7667-a4f2-7c59ee5b6f82');
    expect(piSessionId('/x/plain.jsonl')).toBe('plain');
  });
});

describe('createPiParser', () => {
  it('parses an assistant reply', () => {
    const parse = createPiParser('sid');
    expect(parse(header)).toEqual([]);
    expect(parse(reply())).toEqual([
      {
        source: 'pi',
        timestampMs: Date.parse(TS),
        sessionId: 'sid',
        model: 'gpt-6.1-sol',
        speed: 'standard',
        cwd: '/w',
        tokens: { input: 9879, cacheRead: 24960, cacheWrite5m: 3, cacheWrite1h: 0, output: 207, reasoning: 8 },
        requests: 1,
        dedupeKey: 'pi:resp_1:1791460549663',
      },
    ]);
  });

  it('falls back to message.timestamp', () => {
    const line = JSON.parse(reply());
    delete line.timestamp;
    expect(createPiParser('s')(JSON.stringify(line))[0]?.timestampMs).toBe(1791460549663);
  });

  it('hashes a key when there is no responseId', () => {
    const parse = createPiParser('s');
    const a = parse(reply({}, { responseId: undefined }))[0]!.dedupeKey!;
    const b = parse(reply({}, { responseId: undefined }))[0]!.dedupeKey!;
    const c = parse(reply({ output: 208 }, { responseId: undefined }))[0]!.dedupeKey!;
    expect(a.startsWith('pi:h:')).toBe(true);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });

  it('ignores non-reply lines', () => {
    const parse = createPiParser('s');
    for (const role of ['user', 'system', 'toolResult']) {
      expect(parse(reply({}, { role }))).toEqual([]);
    }
    for (const type of ['model_change', 'thinking_level_change', 'context_edit']) {
      expect(parse(JSON.stringify({ type }))).toEqual([]);
    }
  });

  it('is robust to bad input', () => {
    const parse = createPiParser('s');
    expect(parse('not json')).toEqual([]);
    expect(parse('')).toEqual([]);
    expect(parse(reply({}, { usage: null }))).toEqual([]);
    expect(parse(reply({}, { model: undefined }))).toEqual([]);
    expect(parse(reply({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }))).toEqual([]);
    const rec = parse(reply({ input: '5', output: 10, cacheRead: -4 }))[0]!;
    expect(rec.tokens.input).toBe(0);
    expect(rec.tokens.cacheRead).toBe(0);
    expect(rec.tokens.output).toBe(10);
    expect(rec.cwd).toBe('');
  });
});

describe('pi paths', () => {
  it('piRoots', () => {
    expect(piRoots({ PI_CODING_AGENT_DIR: '/p' }, '/h')).toEqual([join('/p', 'sessions')]);
    expect(piRoots({ PI_CODING_AGENT_DIR: '  ' }, '/h')).toEqual([join('/h', '.pi', 'agent', 'sessions')]);
    expect(piRoots({ PI_CODING_AGENT_DIR: '/tmp/pi ' }, '/h')).toEqual([join('/tmp/pi ', 'sessions')]);
    expect(piRoots({}, '/h')).toEqual([join('/h', '.pi', 'agent', 'sessions')]);
  });
  it('legacyIdsFor pi', () => {
    expect(legacyIdsFor('pi', 'abc', '/x/t_abc.jsonl')).toEqual(['abc']);
    expect(legacyIdsFor('pi', '', '/x/t_.jsonl')).toEqual([]);
  });
});
