// Ported from pingdotgg/t3code packages/provider-core/src/server/usage.ts@d0717f7 (MIT, Copyright (c) T3 Tools Inc.)

export function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
