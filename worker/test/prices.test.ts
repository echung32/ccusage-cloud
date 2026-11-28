import {
  SELF,
  createExecutionContext,
  createScheduledController,
  env,
  fetchMock,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { LITELLM_URL, loadRateTable, maybeRefreshForModels, refreshPrices } from '../src/prices';
import { lookupRate } from '../src/pricing';
import { seedDevice } from './seed';
import sample from './fixtures/litellm-sample.json';

const HOUR = 60 * 60 * 1000;

/** The sample plus enough filler models to pass the plausibility floor of a real LiteLLM table. */
function litellmDoc(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const doc: Record<string, unknown> = { ...sample, ...extra };
  for (let i = 0; i < 500; i++) {
    doc[`filler-model-${i}`] = { mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
  }
  return doc;
}

/** A stub `fetch` that serves `doc` (or fails) and counts its calls. */
function stubFetch(respond: () => Promise<Response> | Response = () => Response.json(litellmDoc())) {
  const urls: string[] = [];
  const fn = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return respond();
  }) as typeof fetch;
  return { fn, urls };
}

async function row() {
  return env.DB.prepare('SELECT json, fetched_at, attempted_at FROM price_table WHERE id = 1').first<{
    json: string;
    fetched_at: number;
    attempted_at: number;
  }>();
}

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM price_table').run();
});

describe('loadRateTable', () => {
  it('is empty when no table has been fetched', async () => {
    expect((await loadRateTable(env.DB)).size).toBe(0);
  });
});

describe('refreshPrices', () => {
  it('stores the table', async () => {
    const fetch = stubFetch();
    const before = Date.now();
    expect(await refreshPrices(env.DB, fetch.fn)).toBe(true);
    expect(fetch.urls).toEqual([LITELLM_URL]);
    const t = await loadRateTable(env.DB);
    expect(lookupRate(t, 'claude-opus-4-8')?.standard.input).toBe(5e-6);
    const r = (await row())!;
    expect(r.fetched_at).toBeGreaterThanOrEqual(before);
    expect(r.attempted_at).toBe(r.fetched_at);
  });

  it('stays well under the D1 row limit for a real-sized table', async () => {
    // Shaped like the real document: ~5,700 priced keys once bare aliases are added, a quarter
    // with priority rates and a few with a context tier. (The real one serializes to ~560 KB.)
    const doc = litellmDoc();
    for (let i = 0; i < 2_600; i++) {
      doc[`provider-${i % 40}/sized-model-${i}`] = {
        mode: 'chat',
        input_cost_per_token: (1 + (i % 50)) * 1.25e-7,
        output_cost_per_token: (1 + (i % 50)) * 6.25e-7,
        cache_read_input_token_cost: (1 + (i % 50)) * 1.25e-8,
        cache_creation_input_token_cost: (1 + (i % 50)) * 1.5625e-7,
        ...(i % 4 === 0 ? { input_cost_per_token_priority: 2.5e-6, output_cost_per_token_priority: 2e-5 } : {}),
        ...(i % 20 === 0 ? { input_cost_per_token_above_200k_tokens: 2.5e-6, output_cost_per_token_above_200k_tokens: 2e-5 } : {}),
        supports_function_calling: true,
        supports_vision: true,
        litellm_provider: 'provider',
        max_input_tokens: 200_000,
      };
    }
    expect(await refreshPrices(env.DB, stubFetch(() => Response.json(doc)).fn)).toBe(true);
    expect((await row())!.json.length).toBeLessThan(1_500_000);
  });

  it('measures the size cap in UTF-8 bytes, keeping the old table', async () => {
    await refreshPrices(env.DB, stubFetch().fn);
    const old = (await row())!;
    // 300 names of 2,500 CJK characters: 750k UTF-16 code units, but 2.25 MB of UTF-8.
    const doc = litellmDoc();
    for (let i = 0; i < 300; i++) {
      doc[`${i}-${'模'.repeat(2_500)}`] = { mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
    }
    expect(await refreshPrices(env.DB, stubFetch(() => Response.json(doc)).fn)).toBe(false);
    const r = (await row())!;
    expect(r.json).toBe(old.json);
    expect(r.fetched_at).toBe(old.fetched_at);
  });

  it('an older attempt finishing late does not overwrite a newer table', async () => {
    let release!: (r: Response) => void;
    const slow = refreshPrices(env.DB, stubFetch(() => new Promise<Response>((r) => (release = r))).fn);
    await new Promise((r) => setTimeout(r, 5));
    expect(await refreshPrices(env.DB, stubFetch(() => Response.json(litellmDoc({ 'newer-model': sample['claude-sonnet-4-6'] }))).fn)).toBe(true);
    const newer = (await row())!;
    release(Response.json(litellmDoc({ 'older-model': sample['claude-sonnet-4-6'] })));
    expect(await slow).toBe(false);
    const r = (await row())!;
    expect(r.json).toBe(newer.json);
    expect(r.fetched_at).toBe(newer.fetched_at);
    expect(lookupRate(await loadRateTable(env.DB), 'newer-model')).not.toBeNull();
  });

  it('a fetch failure leaves the old table and updates attempted_at', async () => {
    await refreshPrices(env.DB, stubFetch().fn);
    const old = (await row())!;
    await env.DB.prepare('UPDATE price_table SET attempted_at = ?').bind(old.attempted_at - 2 * HOUR).run();

    const failures: Array<() => Promise<Response> | Response> = [
      () => Promise.reject(new Error('network down')),
      () => new Response('nope', { status: 503 }),
      () => new Response('{not json', { status: 200 }),
    ];
    for (const failure of failures) {
      const before = Date.now();
      expect(await refreshPrices(env.DB, stubFetch(failure).fn)).toBe(false);
      const r = (await row())!;
      expect(r.json).toBe(old.json);
      expect(r.fetched_at).toBe(old.fetched_at);
      expect(r.attempted_at).toBeGreaterThanOrEqual(before);
    }
  });

  it('rejects an empty or implausibly small table, keeping the old one', async () => {
    await refreshPrices(env.DB, stubFetch().fn);
    const old = (await row())!;
    for (const doc of [{}, sample, { error: 'rate limited' }]) {
      expect(await refreshPrices(env.DB, stubFetch(() => Response.json(doc)).fn)).toBe(false);
      expect((await row())!.json).toBe(old.json);
    }
  });

  it('records the attempt even when there was no table before', async () => {
    expect(await refreshPrices(env.DB, stubFetch(() => Promise.reject(new Error('down'))).fn)).toBe(false);
    expect((await row())!.attempted_at).toBeGreaterThan(0);
    expect((await loadRateTable(env.DB)).size).toBe(0);
  });
});

describe('maybeRefreshForModels', () => {
  it('fetches once for an unlisted model, and not again within the hour', async () => {
    const fetch = stubFetch();
    await maybeRefreshForModels(env.DB, ['new-model'], fetch.fn);
    expect(fetch.urls).toHaveLength(1);
    // Still unlisted after the refresh, but the last attempt was under an hour ago.
    await maybeRefreshForModels(env.DB, ['new-model'], fetch.fn);
    expect(fetch.urls).toHaveLength(1);
  });

  it('concurrent calls claim the refresh atomically: one fetch', async () => {
    const fetch = stubFetch();
    await Promise.all([
      maybeRefreshForModels(env.DB, ['new-model'], fetch.fn),
      maybeRefreshForModels(env.DB, ['new-model'], fetch.fn),
      maybeRefreshForModels(env.DB, ['other-model'], fetch.fn),
    ]);
    expect(fetch.urls).toHaveLength(1);

    // The same once a stored table's last attempt has expired.
    await env.DB.prepare('UPDATE price_table SET attempted_at = ?').bind(Date.now() - 2 * HOUR).run();
    await Promise.all([
      maybeRefreshForModels(env.DB, ['new-model'], fetch.fn),
      maybeRefreshForModels(env.DB, ['new-model'], fetch.fn),
    ]);
    expect(fetch.urls).toHaveLength(2);
  });

  it('fetches again once the last attempt is over an hour old', async () => {
    const fetch = stubFetch();
    await maybeRefreshForModels(env.DB, ['new-model'], fetch.fn);
    await env.DB.prepare('UPDATE price_table SET attempted_at = ?').bind(Date.now() - HOUR - 1000).run();
    await maybeRefreshForModels(env.DB, ['new-model'], fetch.fn);
    expect(fetch.urls).toHaveLength(2);
  });

  it('does not fetch when every model is listed or unpriceable', async () => {
    const fetch = stubFetch();
    await refreshPrices(env.DB, fetch.fn);
    await env.DB.prepare('UPDATE price_table SET attempted_at = 0').run();
    await maybeRefreshForModels(env.DB, ['claude-opus-4-8', 'CLAUDE-SONNET-4-6[1m]', '<synthetic>', 'opus'], fetch.fn);
    await maybeRefreshForModels(env.DB, [], fetch.fn);
    expect(fetch.urls).toHaveLength(1);
  });

  it('never throws', async () => {
    const broken = { prepare: () => { throw new Error('db down'); } } as unknown as D1Database;
    await expect(maybeRefreshForModels(broken, ['new-model'], stubFetch().fn)).resolves.toBeUndefined();
  });
});

const LITELLM = new URL(LITELLM_URL);

function mockLitellm() {
  fetchMock.activate();
  fetchMock
    .get(LITELLM.origin)
    .intercept({ path: LITELLM.pathname })
    .reply(200, litellmDoc(), { headers: { 'content-type': 'application/json' } });
}

describe('scheduled', () => {
  it('refreshes the prices', async () => {
    mockLitellm();
    const stubEnv = { DB: env.DB } as Env;
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: '17 4 * * *' }), stubEnv, ctx);
    await waitOnExecutionContext(ctx);
    expect(lookupRate(await loadRateTable(env.DB), 'gpt-5.5')).not.toBeNull();
  });
});

describe('POST /ingest/usage price refresh', () => {
  function body(model: string) {
    return {
      files: [
        {
          fileKey: '00000000000000aa',
          source: 'claude',
          rev: 1,
          hash: 'bbbbbbbbbbbbbbbb',
          seg: 0,
          segs: 1,
          buckets: [
            {
              hour: '2026-07-01T00', sessionId: 'S1', model, speed: 'standard', projectPath: '/w/repo',
              input: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 1, reasoning: 0, requests: 1, legacyIds: [],
            },
          ],
        },
      ],
    };
  }

  async function ingest(model: string) {
    const { token } = await seedDevice(env);
    return SELF.fetch('https://example.com/ingest/usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body(model)),
    });
  }

  async function until(done: () => boolean | Promise<boolean>, what: string) {
    for (let i = 0; i < 200; i++) {
      if (await done()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  /**
   * Holds the worker's LiteLLM fetch open until `release`, so a test can see the ingest answer
   * while the refresh is still in flight. The worker shares the test isolate's global `fetch`.
   * The Response is built inside the worker's request: a body made in the test's context can't
   * be read there.
   */
  function holdLitellm() {
    let release!: (r: { status: number; body: unknown }) => void;
    const held = new Promise<{ status: number; body: unknown }>((r) => (release = r));
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      expect(String(input instanceof Request ? input.url : input)).toBe(LITELLM_URL);
      const { status, body } = await held;
      return Response.json(body, { status });
    });
    return { spy, release };
  }

  const logs = () => logSpy.mock.calls.map((c) => String(c[0]));
  let logSpy: MockInstance<typeof console.log>;
  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log');
  });
  afterEach(() => vi.restoreAllMocks());

  it('answers the ingest while the refresh is still in flight, then stores the table', async () => {
    const { spy, release } = holdLitellm();
    const res = await Promise.race([
      ingest('claude-opus-4-8'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the ingest waited for the refresh')), 2_000)),
    ]);
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ files: [{ fileKey: '00000000000000aa', seg: 0, accepted: true }] });
    await until(() => spy.mock.calls.length === 1, 'the refresh fetch');
    expect((await row())!.fetched_at).toBe(0);

    release({ status: 200, body: litellmDoc() });
    await until(async () => ((await row())?.fetched_at ?? 0) > 0, 'the stored table');
    expect(lookupRate(await loadRateTable(env.DB), 'claude-opus-4-8')).not.toBeNull();
  });

  it('a failing refresh does not fail the ingest', async () => {
    const { spy, release } = holdLitellm();
    const res = await ingest('brand-new-model');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { files: unknown[] }).files).toHaveLength(1);
    await until(() => spy.mock.calls.length === 1, 'the refresh fetch');

    release({ status: 503, body: 'down' });
    await until(() => logs().some((l) => l.includes('prices_refresh_failed')), 'the refresh to finish');
    const r = (await row())!;
    expect(r.fetched_at).toBe(0);
    expect(r.attempted_at).toBeGreaterThan(0);
  });
});
