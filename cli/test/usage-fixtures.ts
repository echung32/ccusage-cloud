import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Test log roots: pass `env` to ScanOptions, or stub these variables for the CLI. */
export function logEnv(home: string): { CLAUDE_CONFIG_DIR: string; CODEX_HOME: string } {
  return { CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex') };
}

export interface ClaudeFileOpts {
  /** One record per hour, starting at 2026-07-01T00. */
  hours: number;
  sessionId?: string;
  cwd?: string;
  eol?: string;
}

/** Writes a Claude transcript with one assistant message per hour, so `hours` buckets. */
export function writeClaudeFile(home: string, name: string, o: ClaudeFileOpts): string {
  const cwd = o.cwd ?? '/Users/x/repo';
  const dir = join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const start = Date.parse('2026-07-01T00:05:00.000Z');
  const lines = Array.from({ length: o.hours }, (_, i) =>
    JSON.stringify({
      type: 'assistant',
      timestamp: new Date(start + i * 3_600_000).toISOString(),
      sessionId: o.sessionId ?? name,
      cwd,
      requestId: `req-${name}-${i}`,
      message: {
        id: `msg-${name}-${i}`,
        model: 'claude-x',
        usage: { input_tokens: 1 + i, output_tokens: 10 + i, cache_read_input_tokens: 2 },
      },
    }),
  );
  const eol = o.eol ?? '\n';
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, lines.map((l) => l + eol).join(''));
  return path;
}

const CODEX_UUID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

/** Writes a Codex rollout with `turns` token counts in one hour. */
export function writeCodexFile(home: string, o: { turns: number; cwd?: string; eol?: string }): string {
  const dir = join(home, '.codex', 'sessions', '2026', '07', '24');
  mkdirSync(dir, { recursive: true });
  const usage = (input: number, output: number) => ({
    input_tokens: input,
    cached_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: input + output,
  });
  const lines = [
    JSON.stringify({
      timestamp: '2026-07-24T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: CODEX_UUID, cwd: o.cwd ?? '/w/repo' },
    }),
    JSON.stringify({ timestamp: '2026-07-24T10:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-x' } }),
  ];
  for (let i = 1; i <= o.turns; i++) {
    lines.push(
      JSON.stringify({
        timestamp: `2026-07-24T10:0${i}:00.000Z`,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: usage(100, 10), total_token_usage: usage(100 * i, 10 * i) },
        },
      }),
    );
  }
  const eol = o.eol ?? '\n';
  const path = join(dir, `rollout-2026-07-24T10-00-00-${CODEX_UUID}.jsonl`);
  writeFileSync(path, lines.map((l) => l + eol).join(''));
  return path;
}

export type WireBucket = Record<string, unknown> & {
  hour: string;
  sessionId: string;
  model: string;
  speed: string;
  projectPath: string;
  legacyIds: string[];
};

export interface WireFile {
  fileKey: string;
  source: string;
  replace: boolean;
  buckets: WireBucket[];
}

const wireKey = (b: WireBucket) => [b.hour, b.sessionId, b.model, b.speed, b.projectPath].join('\t');

export interface Recorded {
  fetchFn: typeof fetch;
  urls: string[];
  bodies: Array<{ files: WireFile[] }>;
  headers: Array<Record<string, string>>;
  /**
   * What the server holds (R8 + R26): `replace: true` deletes the file's rows, then inserts;
   * `replace: false` upserts by bucket key.
   */
  server: Map<string, Map<string, WireBucket>>;
}

/** Applies an acknowledged request to a simulated server. */
export function applyToServer(server: Recorded['server'], body: { files: WireFile[] }): void {
  for (const f of body.files) {
    const rows = f.replace ? new Map<string, WireBucket>() : (server.get(f.fileKey) ?? new Map<string, WireBucket>());
    for (const b of f.buckets) rows.set(wireKey(b), b);
    server.set(f.fileKey, rows);
  }
}

/** A fake fetch that records every call. `statuses` are returned in order, then 200. */
export function recordingFetch(statuses: number[] = [], server: Recorded['server'] = new Map()): Recorded {
  const rec: Omit<Recorded, 'fetchFn'> = { urls: [], bodies: [], headers: [], server };
  let call = 0;
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    rec.urls.push(String(url));
    rec.headers.push({ ...(init?.headers as Record<string, string>) });
    const body = JSON.parse(String(init?.body)) as { files: WireFile[] };
    rec.bodies.push(body);
    const status = statuses[call++] ?? 200;
    if (status === 200) applyToServer(rec.server, body);
    return new Response(status === 200 ? '{}' : 'error', { status });
  }) as unknown as typeof fetch;
  return { ...rec, fetchFn };
}

/** A server map in a canonical order, for comparing two runs. */
export function canonical(server: Recorded['server']): [string, string[]][] {
  return [...server.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, rows]) => [k, [...rows.values()].map((b) => JSON.stringify(b)).sort()]);
}
