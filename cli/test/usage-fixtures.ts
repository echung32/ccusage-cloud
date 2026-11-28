import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Test log roots: pass `env` to ScanOptions, or stub these variables for the CLI. */
export function logEnv(home: string): {
  CLAUDE_CONFIG_DIR: string;
  CODEX_HOME: string;
  PI_CODING_AGENT_DIR: string;
  OPENCODE_DATA_DIR: string;
} {
  return {
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    OPENCODE_DATA_DIR: join(home, '.local', 'share', 'opencode'),
  };
}

export interface ClaudeFileOpts {
  /** One record per hour, starting at 2026-07-01T00. */
  hours: number;
  sessionId?: string;
  cwd?: string;
  /** The project directory's name; defaults to the encoded cwd (set it for a cwd too long for one). */
  projectDir?: string;
  eol?: string;
}

/** Writes a Claude transcript with one assistant message per hour, so `hours` buckets. */
export function writeClaudeFile(home: string, name: string, o: ClaudeFileOpts): string {
  const cwd = o.cwd ?? '/Users/x/repo';
  const dir = join(home, '.claude', 'projects', o.projectDir ?? cwd.replace(/[^A-Za-z0-9]/g, '-'));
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

export interface PiFileOpts {
  cwd?: string;
  /** One assistant reply each; `ts` is the reply's time in ms. */
  replies: Array<{ responseId?: string; ts: number; output?: number }>;
  /** Write the `session` header line first (default true). */
  header?: boolean;
  /** End the last line with a newline (default true). */
  trailingNewline?: boolean;
}

/** Writes a Pi session with one assistant reply per entry, under `<home>/.pi/agent/sessions/--<cwd>--/`. */
export function writePiFile(home: string, name: string, o: PiFileOpts): string {
  const cwd = o.cwd ?? '/w/repo';
  const dir = join(home, '.pi', 'agent', 'sessions', `--${cwd.replace(/^[/\\]+/, '').replace(/[/\\:]/g, '-')}--`);
  mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  if (o.header !== false) {
    const started = new Date(o.replies[0]?.ts ?? 0).toISOString();
    lines.push(JSON.stringify({ type: 'session', version: 3, id: name, timestamp: started, cwd }));
  }
  for (const r of o.replies) {
    lines.push(
      JSON.stringify({
        type: 'message',
        timestamp: new Date(r.ts).toISOString(),
        message: {
          role: 'assistant',
          model: 'pi-model',
          ...(r.responseId === undefined ? {} : { responseId: r.responseId }),
          timestamp: r.ts,
          usage: { input: 1, output: r.output ?? 10, cacheRead: 0, cacheWrite: 0 },
        },
      }),
    );
  }
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, lines.join('\n') + (o.trailingNewline === false ? '' : '\n'));
  return path;
}

export type WireBucket =Record<string, unknown> & {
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
  rev: number;
  hash: string;
  seg: number;
  segs: number;
  buckets: WireBucket[];
}

export interface StateFile {
  fileKey: string;
  rev: number;
  hash: string;
  complete: boolean;
}

const wireKey = (b: WireBucket) => [b.hour, b.sessionId, b.model, b.speed, b.projectPath].join('\t');

/**
 * What the server holds under R31/R32: per file, its rows tagged with the rev that wrote them, the
 * latest rev with its hash and segment count, and the (rev, seg) segments received.
 * - `rev` < stored, or `rev` == stored with another hash or segs (R32, R33): rejected, nothing touched.
 * - Otherwise: rows and segments of an older rev are deleted, this segment's rows are upserted at
 *   its rev, and the file's rev, hash and segs are set. A same-rev duplicate deletes nothing.
 */
export class SimServer {
  private rows = new Map<string, Map<string, { rev: number; bucket: WireBucket }>>();
  private files = new Map<string, { rev: number; hash: string; segs: number }>();
  private segments = new Map<string, Array<{ rev: number; seg: number }>>();

  apply(body: { files: WireFile[] }): { files: Array<{ fileKey: string; seg: number; accepted: boolean }> } {
    return {
      files: body.files.map((f) => {
        const stored = this.files.get(f.fileKey);
        // A lower rev, or the same rev from another run with another set (R32) or split (R33), is rejected.
        if (stored && (f.rev < stored.rev || (f.rev === stored.rev && (f.hash !== stored.hash || f.segs !== stored.segs)))) {
          return { fileKey: f.fileKey, seg: f.seg, accepted: false };
        }
        const rows = this.rows.get(f.fileKey) ?? new Map<string, { rev: number; bucket: WireBucket }>();
        for (const [k, r] of rows) if (r.rev < f.rev) rows.delete(k);
        for (const b of f.buckets) rows.set(wireKey(b), { rev: f.rev, bucket: b });
        this.rows.set(f.fileKey, rows);
        const segs = (this.segments.get(f.fileKey) ?? []).filter((s) => s.rev >= f.rev);
        if (!segs.some((s) => s.rev === f.rev && s.seg === f.seg)) segs.push({ rev: f.rev, seg: f.seg });
        this.segments.set(f.fileKey, segs);
        this.files.set(f.fileKey, { rev: f.rev, hash: f.hash, segs: f.segs });
        return { fileKey: f.fileKey, seg: f.seg, accepted: true };
      }),
    };
  }

  /** `GET /ingest/state`: a file is complete once every segment of its current rev has arrived. */
  state(): { files: StateFile[] } {
    return {
      files: [...this.files].map(([fileKey, f]) => ({
        fileKey,
        rev: f.rev,
        hash: f.hash,
        complete: (this.segments.get(fileKey) ?? []).filter((s) => s.rev === f.rev).length === f.segs,
      })),
    };
  }

  fileState(fileKey: string): StateFile | undefined {
    return this.state().files.find((f) => f.fileKey === fileKey);
  }

  /** A file's rows, as read queries see them. */
  rowsOf(fileKey: string): WireBucket[] {
    return [...(this.rows.get(fileKey)?.values() ?? [])].map((r) => r.bucket);
  }

  fileKeys(): string[] {
    return [...this.rows.keys()];
  }

  /** Every current row's billed tokens, summed over all files: what the dashboard's total shows. */
  totalTokens(): number {
    const channels = ['input', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'output'];
    return this.fileKeys()
      .flatMap((k) => this.rowsOf(k))
      .reduce((n, b) => n + channels.reduce((m, c) => m + Number(b[c] ?? 0), 0), 0);
  }
}

export interface Recorded {
  fetchFn: typeof fetch;
  urls: string[];
  /** Bodies of `POST /ingest/usage`, in order. */
  bodies: Array<{ files: WireFile[] }>;
  headers: Array<Record<string, string>>;
  server: SimServer;
}

/**
 * Per upload, in order (then 200): a status that fails without applying, or `'lost'`, which
 * applies the request and then answers 503 (the response never arrived).
 */
export type FakeStatus = number | 'lost';

export interface FetchOpts {
  /** Runs before the server sees each upload, e.g. to interleave another sync. */
  before?: (body: { files: WireFile[] }, call: number) => void | Promise<void>;
  /** Runs after the server applied an upload and before its response returns. */
  after?: (body: { files: WireFile[] }, call: number) => void | Promise<void>;
  /** Statuses for `GET /ingest/state`, per call (then 200). */
  stateStatuses?: number[];
}

/** A fake fetch that records every call and answers like the server would. */
export function recordingFetch(statuses: FakeStatus[] = [], server = new SimServer(), opts: FetchOpts = {}): Recorded {
  const rec: Omit<Recorded, 'fetchFn'> = { urls: [], bodies: [], headers: [], server };
  let call = 0;
  let stateCall = 0;
  const fetchFn = (async (url: string | URL, init?: RequestInit) => {
    rec.urls.push(String(url));
    rec.headers.push({ ...(init?.headers as Record<string, string>) });
    if (new URL(String(url)).pathname === '/ingest/state') {
      if ((init?.method ?? 'GET') !== 'GET') return new Response('method not allowed', { status: 405 });
      const status = opts.stateStatuses?.[stateCall++] ?? 200;
      if (status !== 200) return new Response('error', { status });
      return new Response(JSON.stringify(rec.server.state()), { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as { files: WireFile[] };
    rec.bodies.push(body);
    const n = call++;
    await opts.before?.(body, n);
    const status = statuses[n] ?? 200;
    if (status === 'lost') {
      rec.server.apply(body);
      return new Response('lost', { status: 503 });
    }
    if (status !== 200) return new Response('error', { status });
    const res = rec.server.apply(body);
    await opts.after?.(body, n);
    return new Response(JSON.stringify(res), { status: 200 });
  }) as unknown as typeof fetch;
  return { ...rec, fetchFn };
}

/** A server's rows in a canonical order, for comparing two runs. */
export function canonical(server: SimServer): [string, string[]][] {
  return server
    .fileKeys()
    .sort()
    .map((k) => [k, server.rowsOf(k).map((b) => JSON.stringify(b)).sort()]);
}
