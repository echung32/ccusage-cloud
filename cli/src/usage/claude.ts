// Ported from pingdotgg/t3code apps/server/src/provider/Drivers/claudeUsage.ts@d0717f7 (MIT, Copyright (c) T3 Tools Inc.)
import type { Speed, TokenTotals, UsageRecord } from './types.js';

// Claude Code uses this model for local placeholders that never reached the API.
const CLAUDE_SYNTHETIC_MODEL = '<synthetic>';

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function claudeTokens(usage: Record<string, unknown>): TokenTotals {
  const cacheCreation = tokenCount(usage['cache_creation_input_tokens']);
  const split = usage['cache_creation'];
  const cacheWrite1h = Math.min(
    cacheCreation,
    isObject(split) ? tokenCount(split['ephemeral_1h_input_tokens']) : 0,
  );
  const details = usage['output_tokens_details'];
  return {
    input: tokenCount(usage['input_tokens']),
    cacheRead: tokenCount(usage['cache_read_input_tokens']),
    cacheWrite5m: cacheCreation - cacheWrite1h,
    cacheWrite1h,
    output: tokenCount(usage['output_tokens']),
    // Informational only: already included in `output`.
    reasoning: isObject(details) ? tokenCount(details['thinking_tokens']) : 0,
  };
}

/**
 * Claude Code repeats a message's `dedupeKey` for each assistant content block.
 * Subagent blocks can progress from stream-start to final usage, so callers
 * must count each key once using the maximum of each token channel.
 */
export function parseClaudeLine(line: string): UsageRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObject(parsed) || parsed['type'] !== 'assistant') return [];

  const message = parsed['message'];
  if (!isObject(message)) return [];
  const usage = message['usage'];
  if (!isObject(usage)) return [];

  const timestampMs = parseTimestampMs(parsed['timestamp']);
  if (timestampMs === null) return [];

  const model = typeof message['model'] === 'string' ? message['model'] : '';
  if (model.length === 0 || model === CLAUDE_SYNTHETIC_MODEL) return [];

  const messageId = typeof message['id'] === 'string' ? message['id'] : null;
  const requestId = typeof parsed['requestId'] === 'string' ? parsed['requestId'] : null;
  const dedupeKey =
    messageId === null && requestId === null ? null : `${messageId ?? ''}:${requestId ?? ''}`;

  const speed: Speed = usage['speed'] === 'fast' ? 'fast' : 'standard';
  const sessionId = typeof parsed['sessionId'] === 'string' ? parsed['sessionId'] : '';
  const cwd = typeof parsed['cwd'] === 'string' ? parsed['cwd'] : '';

  const records: UsageRecord[] = [
    {
      source: 'claude',
      timestampMs,
      sessionId,
      model,
      speed,
      cwd,
      tokens: claudeTokens(usage),
      requests: 1,
      dedupeKey,
    },
  ];

  // Top-level `usage` is the executor's alone. Advisor calls run on another model at its own rates
  // and appear only in `iterations`, so each one is its own record under that model.
  const iterations: unknown[] = Array.isArray(usage['iterations']) ? usage['iterations'] : [];
  for (const [index, advisor] of iterations.entries()) {
    if (!isObject(advisor) || advisor['type'] !== 'advisor_message') continue;
    const advisorModel = typeof advisor['model'] === 'string' ? advisor['model'] : '';
    if (advisorModel.length === 0 || advisorModel === CLAUDE_SYNTHETIC_MODEL) continue;
    records.push({
      source: 'claude',
      timestampMs,
      sessionId,
      model: advisorModel,
      speed,
      cwd,
      tokens: claudeTokens(advisor),
      requests: 1,
      dedupeKey: dedupeKey === null ? null : `${dedupeKey}:advisor:${index}`,
    });
  }
  return records;
}
