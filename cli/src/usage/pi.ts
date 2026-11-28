import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { isObject, parseTimestampMs, tokenCount } from './parse-helpers.js';
import type { UsageRecord } from './types.js';

/** The session id ccusage used: the file stem after the first `_`, or the whole stem. */
export function piSessionId(path: string): string {
  const stem = basename(path).replace(/\.jsonl$/, '');
  const i = stem.indexOf('_');
  return i === -1 ? stem : stem.slice(i + 1);
}

/**
 * Stateful for one whole-file read: the `session` header line sets the cwd
 * used by the replies after it.
 */
export function createPiParser(sessionId: string): (line: string) => UsageRecord[] {
  let cwd = '';
  return (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isObject(parsed)) return [];
    if (parsed['type'] === 'session') {
      if (typeof parsed['cwd'] === 'string') cwd = parsed['cwd'];
      return [];
    }
    if (parsed['type'] !== 'message') return [];
    const message = parsed['message'];
    if (!isObject(message) || message['role'] !== 'assistant') return [];
    const usage = message['usage'];
    if (!isObject(usage)) return [];
    const model = message['model'];
    if (typeof model !== 'string' || model === '') return [];

    const input = tokenCount(usage['input']);
    const output = tokenCount(usage['output']);
    const cacheRead = tokenCount(usage['cacheRead']);
    const cacheWrite = tokenCount(usage['cacheWrite']);
    if (input + output + cacheRead + cacheWrite === 0) return [];

    const messageTs =
      typeof message['timestamp'] === 'number' && Number.isFinite(message['timestamp'])
        ? message['timestamp']
        : null;
    const timestampMs = parseTimestampMs(parsed['timestamp']) ?? messageTs;
    if (timestampMs === null) return [];

    const keyTs = messageTs ?? timestampMs;
    const responseId = message['responseId'];
    const dedupeKey =
      typeof responseId === 'string' && responseId !== ''
        ? `pi:${responseId}:${keyTs}`
        : `pi:h:${createHash('sha256')
            .update(JSON.stringify([keyTs, model, input, output, cacheRead, cacheWrite]))
            .digest('hex')
            .slice(0, 32)}`;

    return [
      {
        source: 'pi',
        timestampMs,
        sessionId,
        model,
        speed: 'standard',
        cwd,
        tokens: {
          input,
          cacheRead,
          cacheWrite5m: cacheWrite,
          cacheWrite1h: 0,
          output,
          // Informational only: already included in `output`.
          reasoning: tokenCount(usage['reasoning']),
        },
        requests: 1,
        dedupeKey,
      },
    ];
  };
}
