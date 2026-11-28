import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { ingestUsageFiles, INGEST_STATEMENTS } from '../src/usage_ingest';
import type { UsageFilePayload } from '../src/schema';
import { seedDevice, seedSession } from './seed';
import { callWorker, recordingLimiter } from './worker-env';

// These tests ingest the unlisted model `claude-x`. A price refresh attempted just now keeps the
// route's background refresh (tested in prices.test.ts) from firing in every one of them.
beforeEach(async () => {
  await env.DB.prepare(
    `INSERT INTO price_table (id, json, fetched_at, attempted_at) VALUES (1, '{"v":1,"m":{}}', 0, ?1)
     ON CONFLICT (id) DO UPDATE SET attempted_at = ?1`,
  )
    .bind(Date.now())
    .run();
});

let keyCounter = 0;
/** A fresh 16-hex file key. */
function fileKey(): string {
  keyCounter += 1;
  return keyCounter.toString(16).padStart(16, '0');
}

function bucket(overrides: Record<string, unknown> = {}) {
  return {
    hour: '2026-07-01T00',
    sessionId: 'S1',
    model: 'claude-x',
    speed: 'standard',
    projectPath: '/w/repo',
    input: 1,
    cacheRead: 2,
    cacheWrite5m: 3,
    cacheWrite1h: 4,
    output: 10,
    reasoning: 0,
    requests: 1,
    legacyIds: [] as string[],
    ...overrides,
  };
}

/** `n` buckets in consecutive hours of 2026-07-01..; `output` is 10 + i. */
function hours(n: number, from = 0, overrides: Record<string, unknown> = {}) {
  return Array.from({ length: n }, (_, i) => {
    const h = from + i;
    const day = String(1 + Math.floor(h / 24)).padStart(2, '0');
    return bucket({ hour: `2026-07-${day}T${String(h % 24).padStart(2, '0')}`, output: 10 + h, ...overrides });
  });
}

function entry(overrides: Record<string, unknown> = {}) {
  return {
    fileKey: '00000000000000ff',
    source: 'claude',
    rev: 100,
    hash: 'aaaaaaaaaaaaaaaa',
    seg: 0,
    segs: 1,
    buckets: [bucket()],
    ...overrides,
  };
}

type Accepted = { fileKey: string; seg: number; accepted: boolean };
type State = { fileKey: string; rev: number; hash: string; complete: boolean };

async function postRaw(token: string, body: unknown) {
  return SELF.fetch('https://example.com/ingest/usage', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function post(token: string, files: unknown[]): Promise<Accepted[]> {
  const res = await postRaw(token, { files });
  expect(res.status).toBe(200);
  return ((await res.json()) as { files: Accepted[] }).files;
}

async function state(token: string): Promise<State[]> {
  const res = await SELF.fetch('https://example.com/ingest/state', {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { files: State[] }).files;
}

async function fileState(token: string, key: string): Promise<State | undefined> {
  return (await state(token)).find((f) => f.fileKey === key);
}

interface Row {
  hour: string;
  output: number;
  rev: number;
  source: string;
}

async function rowsOf(userId: string, deviceId: string, key: string): Promise<Row[]> {
  const { results } = await env.DB.prepare(
    'SELECT hour, output, rev, source FROM usage_hourly WHERE user_id=? AND device_id=? AND file_key=? ORDER BY hour',
  )
    .bind(userId, deviceId, key)
    .all<Row>();
  return results;
}

describe('POST /ingest/usage: auth & validation', () => {
  it('401s without a device token', async () => {
    const res = await SELF.fetch('https://example.com/ingest/usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: [] }),
    });
    expect(res.status).toBe(401);
  });

  it.each([
    ['an invalid hour', { buckets: [bucket({ hour: '2026-07-01 00' })] }],
    ['an hour past 23', { buckets: [bucket({ hour: '2026-11-28T99' })] }],
    ['a date that does not exist', { buckets: [bucket({ hour: '2026-02-30T10' })] }],
    ['an unknown speed', { buckets: [bucket({ speed: 'warp' })] }],
    ['an unknown source', { source: 'opencode' }],
    ['a negative token count', { buckets: [bucket({ output: -1 })] }],
    ['a fractional token count', { buckets: [bucket({ input: 1.5 })] }],
    ['more than 4 legacy ids', { buckets: [bucket({ legacyIds: ['a', 'b', 'c', 'd', 'e'] })] }],
    ['a malformed fileKey', { fileKey: 'not-hex' }],
    ['seg >= segs', { seg: 1, segs: 1 }],
    ['segs < 1', { seg: 0, segs: 0 }],
    ['a negative rev', { rev: -1 }],
    ['a non-integer rev', { rev: 1.5 }],
  ])('400s on %s', async (_name, overrides) => {
    const { token } = await seedDevice(env);
    const res = await postRaw(token, { files: [entry(overrides)] });
    expect(res.status).toBe(400);
  });

  it('400s on more than 500 buckets in total', async () => {
    const { token } = await seedDevice(env);
    const res = await postRaw(token, {
      files: [entry({ fileKey: fileKey(), buckets: hours(300) }), entry({ fileKey: fileKey(), buckets: hours(201) })],
    });
    expect(res.status).toBe(400);
  });

  it('counts an empty entry as one bucket toward the 500 cap (R34)', async () => {
    const { token } = await seedDevice(env);
    const empties = (n: number) => Array.from({ length: n }, () => entry({ fileKey: fileKey(), buckets: [] }));
    expect((await postRaw(token, { files: empties(500) })).status).toBe(200);
    expect((await postRaw(token, { files: empties(501) })).status).toBe(400);
    const full = entry({ fileKey: fileKey(), buckets: hours(499) });
    expect((await postRaw(token, { files: [full, ...empties(1)] })).status).toBe(200);
    const fuller = entry({ fileKey: fileKey(), buckets: hours(500) });
    expect((await postRaw(token, { files: [fuller, ...empties(1)] })).status).toBe(400);
  });

  it('413s on a body over 1.5 MB, before validating it (R35)', async () => {
    const { token } = await seedDevice(env);
    const res = await postRaw(token, { files: [], pad: 'x'.repeat(1_500_000) });
    expect(res.status).toBe(413);
  });

  /** A POST whose body streams `bytes` in chunks of `chunk` bytes, with no Content-Length. */
  function streamed(token: string, bytes: Uint8Array, chunk = 64 * 1024) {
    let offset = 0;
    const pulled = { bytes: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        const part = bytes.subarray(offset, offset + chunk);
        offset += part.length;
        pulled.bytes = offset;
        controller.enqueue(part);
      },
    });
    const req = new Request('https://example.com/ingest/usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body,
    });
    expect(req.headers.get('content-length')).toBeNull();
    return { send: () => SELF.fetch(req), pulled };
  }

  it('413s on a streamed body over 1.5 MB without Content-Length, without reading it all (R35)', async () => {
    const { token } = await seedDevice(env);
    const total = 16 * 1024 * 1024;
    const { send, pulled } = streamed(token, new Uint8Array(total).fill(0x20));
    const res = await send();
    expect(res.status).toBe(413);
    // Answered once past the cap, with most of the upload never pulled from the client.
    expect(pulled.bytes).toBeLessThan(total / 4);
  });

  it('stores a streamed body under 1.5 MB without Content-Length (R35)', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    const json = JSON.stringify({ files: [entry({ fileKey: key, buckets: hours(300, 0, { projectPath: 'p'.repeat(4000) }) })] });
    const bytes = new TextEncoder().encode(json);
    expect(bytes.length).toBeGreaterThan(1_200_000);
    const res = await streamed(token, bytes).send();
    expect(res.status).toBe(200);
    expect(await rowsOf(userId, deviceId, key)).toHaveLength(300);
  });

  it('stores a body streamed as 50,000 one-byte chunks, multi-byte UTF-8 split across them (R35)', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    const path = `/w/${'é'.repeat(100)}`;
    const buckets = hours(1, 0, { projectPath: path });
    const base = new TextEncoder().encode(JSON.stringify({ files: [entry({ fileKey: key, buckets })] })).length;
    // Pad the session id (default 'S1', 2 bytes) so the body is exactly 50,000 bytes.
    const sessionId = 's'.repeat(2 + 50_000 - base);
    const bytes = new TextEncoder().encode(
      JSON.stringify({ files: [entry({ fileKey: key, buckets: hours(1, 0, { projectPath: path, sessionId }) })] }),
    );
    expect(bytes.length).toBe(50_000);
    const res = await streamed(token, bytes, 1).send();
    expect(res.status).toBe(200);
    const row = await env.DB.prepare(
      'SELECT project_path AS p, session_id AS s FROM usage_hourly WHERE user_id=? AND device_id=? AND file_key=?',
    )
      .bind(userId, deviceId, key)
      .first<{ p: string; s: string }>();
    expect(row).toEqual({ p: path, s: sessionId });
  });

  it('stores a valid body of 1.4 MB (R35)', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    const body = { files: [entry({ fileKey: key, buckets: hours(500, 0, { projectPath: 'p'.repeat(2700) }) })] };
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeGreaterThan(1_400_000);
    const res = await postRaw(token, body);
    expect(res.status).toBe(200);
    expect(await rowsOf(userId, deviceId, key)).toHaveLength(500);
  });

  it('400s on the same fileKey twice in one request (R34)', async () => {
    const { token } = await seedDevice(env);
    const key = fileKey();
    const res = await postRaw(token, {
      files: [entry({ fileKey: key, seg: 0, segs: 2 }), entry({ fileKey: key, seg: 1, segs: 2 })],
    });
    expect(res.status).toBe(400);
  });

  it('429s once the /ingest rate limit is used up', async () => {
    const { token, deviceId } = await seedDevice(env);
    const limiter = recordingLimiter(false);
    const request = new Request('https://example.com/ingest/usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ files: [entry()] }),
    });
    const res = await callWorker(request, { DEVICE_RATE_LIMIT: limiter });
    expect(res.status).toBe(429);
    expect(limiter.keys).toEqual([`ingest-usage:${deviceId}`]);
  });

  it('updates the device last_seen_at', async () => {
    const { token, deviceId } = await seedDevice(env);
    await post(token, [entry({ fileKey: fileKey() })]);
    const row = await env.DB.prepare('SELECT last_seen_at FROM devices WHERE id=?')
      .bind(deviceId)
      .first<{ last_seen_at: number | null }>();
    expect(row?.last_seen_at).not.toBeNull();
  });
});

describe('GET /ingest/state', () => {
  it('401s without a device token', async () => {
    const res = await SELF.fetch('https://example.com/ingest/state');
    expect(res.status).toBe(401);
  });

  it('429s once the /ingest rate limit is used up', async () => {
    const { token, deviceId } = await seedDevice(env);
    const limiter = recordingLimiter(false);
    const request = new Request('https://example.com/ingest/state', { headers: { authorization: `Bearer ${token}` } });
    const res = await callWorker(request, { DEVICE_RATE_LIMIT: limiter });
    expect(res.status).toBe(429);
    expect(limiter.keys).toEqual([`ingest-state:${deviceId}`]);
  });

  it('lists only this device’s files', async () => {
    const a = await seedDevice(env);
    const b = await seedDevice(env);
    const key = fileKey();
    await post(a.token, [entry({ fileKey: key, rev: 7, hash: 'h7' })]);
    expect(await state(a.token)).toEqual([{ fileKey: key, rev: 7, hash: 'h7', complete: true }]);
    expect(await state(b.token)).toEqual([]);
  });
});

describe('POST /ingest/usage: rev-tagged segments (R31)', () => {
  it('stores a file and reports it complete', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    expect(await post(token, [entry({ fileKey: key, buckets: hours(2) })])).toEqual([
      { fileKey: key, seg: 0, accepted: true },
    ]);
    expect(await rowsOf(userId, deviceId, key)).toEqual([
      { hour: '2026-07-01T00', output: 10, rev: 100, source: 'claude' },
      { hour: '2026-07-01T01', output: 11, rev: 100, source: 'claude' },
    ]);
    expect(await fileState(token, key)).toEqual({ fileKey: key, rev: 100, hash: 'aaaaaaaaaaaaaaaa', complete: true });
  });

  it('stores every channel', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    await post(token, [
      entry({
        fileKey: key,
        source: 'codex',
        buckets: [
          bucket({
            sessionId: 'sess',
            model: 'gpt-x',
            speed: 'fast',
            projectPath: '',
            input: 1,
            cacheRead: 2,
            cacheWrite5m: 3,
            cacheWrite1h: 4,
            output: 5,
            reasoning: 6,
            requests: 7,
          }),
        ],
      }),
    ]);
    const row = await env.DB.prepare(
      `SELECT source, hour, session_id, model, speed, project_path, input, cache_read, cache_write_5m,
              cache_write_1h, output, reasoning, requests, rev
       FROM usage_hourly WHERE user_id=? AND device_id=? AND file_key=?`,
    )
      .bind(userId, deviceId, key)
      .first();
    expect(row).toEqual({
      source: 'codex',
      hour: '2026-07-01T00',
      session_id: 'sess',
      model: 'gpt-x',
      speed: 'fast',
      project_path: '',
      input: 1,
      cache_read: 2,
      cache_write_5m: 3,
      cache_write_1h: 4,
      output: 5,
      reasoning: 6,
      requests: 7,
      rev: 100,
    });
  });

  it('a 2-segment file is incomplete until its last segment arrives', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    await post(token, [entry({ fileKey: key, seg: 0, segs: 2, buckets: hours(2) })]);
    expect((await fileState(token, key))?.complete).toBe(false);
    await post(token, [entry({ fileKey: key, seg: 1, segs: 2, buckets: hours(1, 2) })]);
    expect((await fileState(token, key))?.complete).toBe(true);
    expect((await rowsOf(userId, deviceId, key)).map((r) => r.hour)).toEqual([
      '2026-07-01T00',
      '2026-07-01T01',
      '2026-07-01T02',
    ]);
  });

  it('a delayed duplicate of seg 0 after seg 1 keeps both segments’ rows', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    const seg0 = entry({ fileKey: key, seg: 0, segs: 2, buckets: hours(2) });
    const seg1 = entry({ fileKey: key, seg: 1, segs: 2, buckets: hours(2, 2) });
    await post(token, [seg0]);
    await post(token, [seg1]);
    expect(await post(token, [seg0])).toEqual([{ fileKey: key, seg: 0, accepted: true }]);
    expect((await rowsOf(userId, deviceId, key)).map((r) => r.hour)).toEqual([
      '2026-07-01T00',
      '2026-07-01T01',
      '2026-07-01T02',
      '2026-07-01T03',
    ]);
    expect((await fileState(token, key))?.complete).toBe(true);
  });

  it('a retried segment whose response was lost leaves rows and totals unchanged', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    const seg1 = entry({ fileKey: key, seg: 1, segs: 2, buckets: hours(2, 2) });
    await post(token, [entry({ fileKey: key, seg: 0, segs: 2, buckets: hours(2) })]);
    await post(token, [seg1]);
    const before = await rowsOf(userId, deviceId, key);
    expect(await post(token, [seg1])).toEqual([{ fileKey: key, seg: 1, accepted: true }]);
    expect(await rowsOf(userId, deviceId, key)).toEqual(before);
    const total = await env.DB.prepare(
      'SELECT COUNT(*) AS n, SUM(output) AS out FROM usage_hourly WHERE user_id=? AND device_id=? AND file_key=?',
    )
      .bind(userId, deviceId, key)
      .first<{ n: number; out: number }>();
    expect(total).toEqual({ n: 4, out: 10 + 11 + 12 + 13 });
    const segs = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM usage_file_segments WHERE user_id=? AND device_id=? AND file_key=?',
    )
      .bind(userId, deviceId, key)
      .first<{ n: number }>();
    expect(segs?.n).toBe(2);
  });

  it('a lower rev is rejected and touches nothing', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    await post(token, [entry({ fileKey: key, rev: 200, hash: 'new', buckets: hours(2) })]);
    const before = await rowsOf(userId, deviceId, key);
    expect(await post(token, [entry({ fileKey: key, rev: 100, hash: 'old', buckets: hours(1, 5) })])).toEqual([
      { fileKey: key, seg: 0, accepted: false },
    ]);
    expect(await rowsOf(userId, deviceId, key)).toEqual(before);
    expect(await fileState(token, key)).toEqual({ fileKey: key, rev: 200, hash: 'new', complete: true });
  });

  it('an equal rev with a different hash is rejected (R32)', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    await post(token, [entry({ fileKey: key, rev: 300, hash: 'one', seg: 0, segs: 2, buckets: hours(2) })]);
    const before = await rowsOf(userId, deviceId, key);
    expect(
      await post(token, [entry({ fileKey: key, rev: 300, hash: 'two', seg: 1, segs: 2, buckets: hours(1, 9) })]),
    ).toEqual([{ fileKey: key, seg: 1, accepted: false }]);
    expect(await rowsOf(userId, deviceId, key)).toEqual(before);
    expect(await fileState(token, key)).toEqual({ fileKey: key, rev: 300, hash: 'one', complete: false });
  });

  it('an equal rev with a different segs is rejected (R33)', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    await post(token, [entry({ fileKey: key, rev: 300, seg: 0, segs: 2, buckets: hours(2) })]);
    const before = await rowsOf(userId, deviceId, key);
    // Same rev and hash, but chunked into 1 segment: accepting it would mark a partial file complete.
    expect(await post(token, [entry({ fileKey: key, rev: 300, seg: 0, segs: 1, buckets: hours(1) })])).toEqual([
      { fileKey: key, seg: 0, accepted: false },
    ]);
    expect(await rowsOf(userId, deviceId, key)).toEqual(before);
    expect((await fileState(token, key))?.complete).toBe(false);
  });

  it('a higher rev with only seg 0 deletes older-rev rows and is incomplete', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    await post(token, [entry({ fileKey: key, rev: 100, buckets: hours(3) })]);
    expect(
      await post(token, [entry({ fileKey: key, rev: 101, hash: 'next', seg: 0, segs: 2, buckets: hours(1, 1) })]),
    ).toEqual([{ fileKey: key, seg: 0, accepted: true }]);
    expect(await rowsOf(userId, deviceId, key)).toEqual([
      { hour: '2026-07-01T01', output: 11, rev: 101, source: 'claude' },
    ]);
    expect(await fileState(token, key)).toEqual({ fileKey: key, rev: 101, hash: 'next', complete: false });
    const segs = await env.DB.prepare(
      'SELECT rev, seg FROM usage_file_segments WHERE user_id=? AND device_id=? AND file_key=?',
    )
      .bind(userId, deviceId, key)
      .all<{ rev: number; seg: number }>();
    expect(segs.results).toEqual([{ rev: 101, seg: 0 }]);
  });

  it('an empty-file entry stores no rows and is complete', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    expect(await post(token, [entry({ fileKey: key, buckets: [] })])).toEqual([
      { fileKey: key, seg: 0, accepted: true },
    ]);
    expect(await rowsOf(userId, deviceId, key)).toEqual([]);
    expect((await fileState(token, key))?.complete).toBe(true);
  });

  it('an empty-file entry at a higher rev deletes the file’s rows', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    await post(token, [entry({ fileKey: key, rev: 100, buckets: hours(2) })]);
    await post(token, [entry({ fileKey: key, rev: 101, hash: 'empty', buckets: [] })]);
    expect(await rowsOf(userId, deviceId, key)).toEqual([]);
    expect(await fileState(token, key)).toEqual({ fileKey: key, rev: 101, hash: 'empty', complete: true });
  });

  it('two files with the same bucket key both count', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const [k1, k2] = [fileKey(), fileKey()];
    await post(token, [
      entry({ fileKey: k1, buckets: [bucket({ output: 10 })] }),
      entry({ fileKey: k2, buckets: [bucket({ output: 32 })] }),
    ]);
    const sum = await env.DB.prepare(
      'SELECT COUNT(*) AS n, SUM(output) AS out FROM usage_hourly WHERE user_id=? AND device_id=? AND file_key IN (?, ?)',
    )
      .bind(userId, deviceId, k1, k2)
      .first<{ n: number; out: number }>();
    expect(sum).toEqual({ n: 2, out: 42 });
  });

  it('answers per entry, in request order, applying only the accepted ones', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const [k1, k2, k3] = [fileKey(), fileKey(), fileKey()];
    await post(token, [entry({ fileKey: k2, rev: 500, buckets: hours(1) })]);
    const res = await post(token, [
      entry({ fileKey: k1, rev: 400, buckets: hours(1) }),
      entry({ fileKey: k2, rev: 400, buckets: hours(1, 7) }),
      entry({ fileKey: k3, rev: 400, seg: 1, segs: 3, buckets: hours(1) }),
    ]);
    expect(res).toEqual([
      { fileKey: k1, seg: 0, accepted: true },
      { fileKey: k2, seg: 0, accepted: false },
      { fileKey: k3, seg: 1, accepted: true },
    ]);
    expect((await rowsOf(userId, deviceId, k2)).map((r) => r.rev)).toEqual([500]);
    expect((await rowsOf(userId, deviceId, k1)).map((r) => r.rev)).toEqual([400]);
  });

  it('compares CLI-sized revs (now×1000 + random) exactly', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    const rev = 1_795_000_000_000 * 1000 + 999;
    await post(token, [entry({ fileKey: key, rev: rev + 1, buckets: hours(1) })]);
    expect(await post(token, [entry({ fileKey: key, rev, buckets: hours(2) })])).toEqual([
      { fileKey: key, seg: 0, accepted: false },
    ]);
    expect(await fileState(token, key)).toMatchObject({ rev: rev + 1 });
    expect((await rowsOf(userId, deviceId, key)).map((r) => r.rev)).toEqual([rev + 1]);
  });

  it('concurrent requests for one file converge on the highest rev', async () => {
    const { token, userId, deviceId } = await seedDevice(env);
    const key = fileKey();
    const revs = [101, 105, 103, 102, 104];
    const answers = await Promise.all(
      revs.map((rev) => post(token, [entry({ fileKey: key, rev, hash: `h${rev}`, buckets: hours(rev - 100) })])),
    );
    expect(answers.flat().some((a) => a.accepted)).toBe(true);
    expect(await fileState(token, key)).toEqual({ fileKey: key, rev: 105, hash: 'h105', complete: true });
    expect((await rowsOf(userId, deviceId, key)).map((r) => r.rev)).toEqual([105, 105, 105, 105, 105]);
  });

  it('keeps devices apart', async () => {
    const a = await seedDevice(env);
    const b = await seedDevice(env);
    const key = fileKey();
    await post(a.token, [entry({ fileKey: key, rev: 900, buckets: hours(1) })]);
    // A lower rev from another device is its own file, not a rejection.
    expect(await post(b.token, [entry({ fileKey: key, rev: 1, buckets: hours(2) })])).toEqual([
      { fileKey: key, seg: 0, accepted: true },
    ]);
    expect(await rowsOf(a.userId, a.deviceId, key)).toHaveLength(1);
    expect(await rowsOf(b.userId, b.deviceId, key)).toHaveLength(2);
  });
});

describe('POST /ingest/usage: legacy supersede', () => {
  async function superseded(userId: string) {
    const { results } = await env.DB.prepare(
      'SELECT device_id, source, session_id, superseded_at FROM sessions WHERE user_id=? ORDER BY device_id, source, session_id',
    )
      .bind(userId)
      .all<{ device_id: string; source: string; session_id: string; superseded_at: number | null }>();
    return results.map((r) => [r.device_id, r.source, r.session_id, r.superseded_at !== null]);
  }

  it('supersedes matching legacy sessions only', async () => {
    const dev1 = await seedDevice(env);
    const dev2 = await seedDevice(env);
    const userId = dev1.userId;
    const codexStem = 'rollout-2026-07-24T10-00-00-u';
    const codexPath = `2026/07/24/${codexStem}`;
    await seedSession(env, { userId, deviceId: dev1.deviceId, source: 'claude', sessionId: 'S1' });
    await seedSession(env, { userId, deviceId: dev1.deviceId, source: 'codex', sessionId: codexPath });
    await seedSession(env, { userId, deviceId: dev2.deviceId, source: 'claude', sessionId: 'S1' });
    await seedSession(env, { userId, deviceId: dev1.deviceId, source: 'claude', sessionId: 'S9' });
    // A codex session named S1 must not match the claude id S1.
    await seedSession(env, { userId, deviceId: dev1.deviceId, source: 'codex', sessionId: 'S1' });

    await post(dev1.token, [
      entry({ fileKey: fileKey(), source: 'claude', buckets: [bucket({ legacyIds: ['S1'] })] }),
      entry({ fileKey: fileKey(), source: 'codex', buckets: [bucket({ legacyIds: [codexStem, codexPath] })] }),
    ]);
    expect(await superseded(userId)).toEqual([
      [dev1.deviceId, 'claude', 'S1', true],
      [dev1.deviceId, 'claude', 'S9', false],
      [dev1.deviceId, 'codex', codexPath, true],
      [dev1.deviceId, 'codex', 'S1', false],
      [dev2.deviceId, 'claude', 'S1', false],
    ]);
  });

  it('a rejected entry supersedes nothing', async () => {
    const dev = await seedDevice(env);
    const key = fileKey();
    await seedSession(env, { userId: dev.userId, deviceId: dev.deviceId, source: 'claude', sessionId: 'L1' });
    await post(dev.token, [entry({ fileKey: key, rev: 50, buckets: [] })]);
    await post(dev.token, [entry({ fileKey: key, rev: 49, buckets: [bucket({ legacyIds: ['L1'] })] })]);
    expect(await superseded(dev.userId)).toEqual([[dev.deviceId, 'claude', 'L1', false]]);
  });

  it('keeps an existing superseded_at', async () => {
    const dev = await seedDevice(env);
    await seedSession(env, { userId: dev.userId, deviceId: dev.deviceId, source: 'claude', sessionId: 'L2' });
    await env.DB.prepare('UPDATE sessions SET superseded_at = 1 WHERE user_id=? AND session_id=?')
      .bind(dev.userId, 'L2')
      .run();
    await post(dev.token, [entry({ fileKey: fileKey(), buckets: [bucket({ legacyIds: ['L2'] })] })]);
    const row = await env.DB.prepare('SELECT superseded_at AS s FROM sessions WHERE user_id=? AND session_id=?')
      .bind(dev.userId, 'L2')
      .first<{ s: number }>();
    expect(row?.s).toBe(1);
  });
});

describe('ingestUsageFiles: statement budget', () => {
  /** Wraps a D1Database, counting prepare() calls and the size of each batch. */
  function spyDb(db: D1Database) {
    const calls = { prepare: 0, batches: [] as number[], other: 0 };
    const spy = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            calls.prepare += 1;
            return target.prepare(sql);
          };
        }
        if (prop === 'batch') {
          return (stmts: D1PreparedStatement[]) => {
            calls.batches.push(stmts.length);
            return target.batch(stmts);
          };
        }
        if (prop === 'exec' || prop === 'dump') calls.other += 1;
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { db: spy, calls };
  }

  it('uses one batch of a fixed statement count, whatever the request size', async () => {
    const { userId, deviceId } = await seedDevice(env);
    const big: UsageFilePayload[] = [
      entry({ fileKey: fileKey(), buckets: hours(250, 0, { legacyIds: ['a', 'b', 'c', 'd'] }) }),
      entry({ fileKey: fileKey(), buckets: hours(249) }),
      entry({ fileKey: fileKey(), buckets: hours(1) }),
    ] as UsageFilePayload[];
    const bigSpy = spyDb(env.DB);
    const out = await ingestUsageFiles(bigSpy.db, userId, deviceId, big);
    expect(out.files.every((f) => f.accepted)).toBe(true);
    expect(bigSpy.calls).toEqual({ prepare: INGEST_STATEMENTS, batches: [INGEST_STATEMENTS], other: 0 });
    expect(INGEST_STATEMENTS).toBeLessThanOrEqual(10);
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM usage_hourly WHERE user_id=? AND device_id=?')
      .bind(userId, deviceId)
      .first<{ n: number }>();
    expect(count?.n).toBe(500);

    const smallSpy = spyDb(env.DB);
    await ingestUsageFiles(smallSpy.db, userId, deviceId, [entry({ fileKey: fileKey() })] as UsageFilePayload[]);
    expect(smallSpy.calls).toEqual(bigSpy.calls);
  });

  it('returns the distinct models of the request', async () => {
    const { userId, deviceId } = await seedDevice(env);
    const out = await ingestUsageFiles(env.DB, userId, deviceId, [
      entry({ fileKey: fileKey(), buckets: [bucket({ model: 'm1' }), bucket({ model: 'm2', hour: '2026-07-01T01' })] }),
      entry({ fileKey: fileKey(), buckets: [bucket({ model: 'm1' })] }),
    ] as UsageFilePayload[]);
    expect(out.models.sort()).toEqual(['m1', 'm2']);
  });
});
