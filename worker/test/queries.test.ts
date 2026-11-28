import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { seedBucket, seedDevice, seedSession, type Bucket } from './seed';
import { sessionsPage, type SessionRow } from '../src/queries';
import { usageQuery } from '../src/usage_query';
import type { UsageFilter } from '../src/usage_types';
import { parseRateTable } from '../src/pricing';
import sample from './fixtures/litellm-sample.json';

const M = 1_000_000;
const rates = parseRateTable(sample);

let counter = 0;
async function owner(label = 'laptop') {
  counter += 1;
  return seedDevice(env, `sq${counter}@example.com`, label);
}

async function addDevice(userId: string, label: string): Promise<string> {
  counter += 1;
  const deviceId = `dev_sq${counter}`;
  await env.DB.prepare('INSERT INTO devices (id, user_id, token_sha256, label, created_at) VALUES (?, ?, ?, ?, 0)')
    .bind(deviceId, userId, `hash_${deviceId}`, label)
    .run();
  return deviceId;
}

const bucket = (userId: string, deviceId: string, b: Bucket, fileRev?: number) => seedBucket(env, userId, deviceId, b, fileRev);

async function supersede(userId: string, sessionId: string) {
  await env.DB.prepare('UPDATE sessions SET superseded_at = 1 WHERE user_id = ? AND session_id = ?').bind(userId, sessionId).run();
}

function f(over: Partial<UsageFilter> = {}): UsageFilter {
  return { devices: [], sources: [], ...over };
}

async function allPages(userId: string, limit: number, filter = f()): Promise<SessionRow[][]> {
  const pages: SessionRow[][] = [];
  let cursor: string | null = null;
  do {
    const page = await sessionsPage(env.DB, rates, userId, filter, cursor, limit);
    pages.push(page.sessions);
    cursor = page.nextCursor;
  } while (cursor !== null && pages.length < 20);
  return pages;
}

describe('sessionsPage: new and legacy', () => {
  it('lists new sessions and unsuperseded legacy ones, not superseded ones', async () => {
    const { userId, deviceId } = await owner();
    // New session N1 across two files, two projects and two models.
    await bucket(userId, deviceId, { sessionId: 'N1', hour: '2026-09-10T10', model: 'claude-opus-4-8', projectPath: '/w/a', output: M });
    await bucket(userId, deviceId, {
      fileKey: 'f000000000000002', sessionId: 'N1', hour: '2026-09-10T12', model: 'claude-sonnet-4-6', projectPath: '/w/b', input: 2 * M, output: M,
    });
    // A stale row of an older rev never counts.
    await bucket(userId, deviceId, { fileKey: 'f000000000000003', rev: 1, sessionId: 'N1', hour: '2026-09-10T13', output: 9 * M }, 2);
    await seedSession(env, {
      userId, deviceId, sessionId: 'L1', totalCost: 1, inputTokens: 100, outputTokens: 50,
      firstActivity: '2026-09-11T00:00:00.000Z', lastActivity: '2026-09-11T01:00:00.000Z', projectPath: '/w/legacy',
      modelsUsed: ['claude-opus-4'],
    });
    await seedSession(env, { userId, deviceId, sessionId: 'L2', lastActivity: '2026-09-12T00:00:00.000Z' });
    await supersede(userId, 'L2');

    const page = await sessionsPage(env.DB, rates, userId, f(), null, 50);
    expect(page.nextCursor).toBeNull();
    expect(page.sessions).toEqual([
      {
        source: 'claude', sessionId: 'L1', deviceId, legacy: true, tokens: 150, costUsd: 1,
        firstActivity: '2026-09-11T00:00:00.000Z', lastActivity: '2026-09-11T01:00:00.000Z',
        modelsUsed: ['claude-opus-4'], projectPath: '/w/legacy',
      },
      {
        source: 'claude', sessionId: 'N1', deviceId, legacy: false, tokens: 4 * M,
        // opus 1M output ($25) + sonnet 2M input ($6) and 1M output ($15).
        costUsd: expect.closeTo(46, 9),
        firstActivity: '2026-09-10T10:00:00Z', lastActivity: '2026-09-10T12:59:59Z',
        modelsUsed: ['claude-opus-4-8', 'claude-sonnet-4-6'],
        // The project with the most tokens.
        projectPath: '/w/b',
      },
    ]);
  });

  it('prices each (model, speed, tier) group of a session on its own', async () => {
    const { userId, deviceId } = await owner();
    // 300k prompt above gpt-5.5's 272k tier ($3), 100k at base ($0.50); one group would bill $2.
    await bucket(userId, deviceId, { source: 'codex', sessionId: 'C1', model: 'gpt-5.5', hour: '2026-09-10T01', input: 300_000 });
    await bucket(userId, deviceId, { source: 'codex', sessionId: 'C1', model: 'gpt-5.5', hour: '2026-09-10T02', input: 100_000 });
    // An unpriced model adds tokens but no cost.
    await bucket(userId, deviceId, { source: 'codex', sessionId: 'C1', model: 'brand-new-model', hour: '2026-09-10T02', input: 5 });
    const page = await sessionsPage(env.DB, rates, userId, f(), null, 50);
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]!.costUsd).toBeCloseTo(3.5, 9);
    expect(page.sessions[0]!.tokens).toBe(400_005);
  });

  it('agrees with /api/usage on tokens, cost and sessions', async () => {
    const { userId, deviceId } = await owner();
    const d2 = await addDevice(userId, 'desktop');
    await bucket(userId, deviceId, { sessionId: 'A', hour: '2026-09-10T03', input: 3 * M, cacheRead: M, cacheWrite1h: M, output: M });
    await bucket(userId, deviceId, { sessionId: 'A', hour: '2026-09-10T04', model: 'claude-sonnet-4-6', speed: 'fast', output: M });
    await bucket(userId, d2, { source: 'codex', sessionId: 'B', model: 'gpt-5.5', hour: '2026-09-10T05', input: 300_000, output: 10 });
    await seedSession(env, {
      userId, deviceId, sessionId: 'L', totalCost: 2, lastActivity: '2026-09-09T00:00:00.000Z',
      modelBreakdowns: [
        { modelName: 'claude-opus-4', inputTokens: 10, outputTokens: 5, cacheCreationTokens: 1, cacheReadTokens: 2, cost: 1.5 },
        { modelName: 'claude-sonnet-4', inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0, cost: 0.5 },
        'junk',
      ],
    });
    await seedSession(env, { userId, deviceId, sessionId: 'Lx', totalCost: 0.25, modelBreakdowns: 'not json' });
    // Two legacy rows of one session id on one device, under two worktrees: listed and counted apart.
    await seedSession(env, { userId, deviceId, sessionId: 'W', totalCost: 0.5, projectPath: '/w/main' });
    await seedSession(env, { userId, deviceId, sessionId: 'W', totalCost: 0.75, projectPath: '/w/feat' });

    const page = await sessionsPage(env.DB, rates, userId, f(), null, 50);
    const usage = await usageQuery(env.DB, rates, userId, { ...f(), resolution: 'day', tzOffset: 0 });
    expect(page.sessions).toHaveLength(usage.totals.sessions);
    expect(page.sessions.reduce((a, s) => a + s.tokens, 0)).toBe(usage.totals.processed);
    expect(page.sessions.reduce((a, s) => a + s.costUsd, 0)).toBeCloseTo(usage.totals.costUsd, 9);
    expect(page.sessions.find((s) => s.sessionId === 'L')).toMatchObject({ legacy: true, tokens: 20, costUsd: 2 });
    expect(page.sessions.filter((s) => s.sessionId === 'W').map((s) => s.projectPath).sort()).toEqual(['/w/feat', '/w/main']);
    expect(usage.totals.sessions).toBe(6);
    const sum = (key: 'source' | 'deviceId', value: string) =>
      page.sessions.filter((s) => s[key] === value).length;
    expect(usage.providers.find((p) => p.source === 'claude')!.sessions).toBe(sum('source', 'claude'));
    expect(usage.devices.find((d) => d.deviceId === deviceId)!.sessions).toBe(sum('deviceId', deviceId));
  });

  it('pages through a new and a legacy row that share every other key', async () => {
    const { userId, deviceId } = await owner();
    await bucket(userId, deviceId, { sessionId: 'T', hour: '2026-09-10T10', projectPath: '/w/app', output: 1 });
    await seedSession(env, { userId, deviceId, sessionId: 'T', projectPath: '/w/app', lastActivity: '2026-09-10T10:59:59.000Z' });
    const pages = await allPages(userId, 1);
    expect(pages).toHaveLength(2);
    expect(pages.flat().map((s) => s.legacy).sort()).toEqual([false, true]);
  });

  it('continues a current cursor from its exact sort key, even an odd stored hour', async () => {
    const { userId, deviceId } = await owner();
    // Stored before ingest validated hours; its key isn't a parseable timestamp.
    await bucket(userId, deviceId, { sessionId: 'odd', hour: '2026-11-28T99', output: 1 });
    await bucket(userId, deviceId, { sessionId: 'n', hour: '2026-11-28T10', output: 1 });
    await seedSession(env, { userId, deviceId, sessionId: 'l', lastActivity: '2026-11-27T00:00:00.000Z' });
    const pages = await allPages(userId, 1);
    expect(pages.map((p) => p.map((s) => s.sessionId))).toEqual([['odd'], ['n'], ['l']]);
  });

  it('pages through non-ASCII project paths', async () => {
    const { userId, deviceId } = await owner();
    await bucket(userId, deviceId, { sessionId: 'u1', hour: '2026-09-10T10', projectPath: '/東京', output: 1 });
    await seedSession(env, { userId, deviceId, sessionId: 'u2', projectPath: '/café/😀', lastActivity: '2026-09-10T09:00:00.000Z' });
    await seedSession(env, { userId, deviceId, sessionId: 'u3', projectPath: '/plain', lastActivity: '2026-09-10T08:00:00.000Z' });
    const pages = await allPages(userId, 1);
    expect(pages.map((p) => p.map((s) => [s.sessionId, s.projectPath]))).toEqual([
      [['u1', '/東京']],
      [['u2', '/café/😀']],
      [['u3', '/plain']],
    ]);
  });

  it('paginates the union without duplicates or gaps (3 pages of 2)', async () => {
    const { userId, deviceId } = await owner();
    await bucket(userId, deviceId, { sessionId: 'n1', hour: '2026-09-10T01', output: 1 });
    await bucket(userId, deviceId, { sessionId: 'n2', hour: '2026-09-10T03', output: 1 });
    await bucket(userId, deviceId, { sessionId: 'n3', hour: '2026-09-10T05', output: 1 });
    await seedSession(env, { userId, deviceId, sessionId: 'l1', lastActivity: '2026-09-10T02:30:00.000Z' });
    // 04:30 UTC written with an offset: by instant it sorts between n2 and n3, not by its text.
    await seedSession(env, { userId, deviceId, sessionId: 'l2', lastActivity: '2026-09-10T13:30:00.000+09:00' });
    await seedSession(env, { userId, deviceId, sessionId: 'l3', lastActivity: '2026-09-10T06:00:00Z' });
    await seedSession(env, { userId, deviceId, sessionId: 'gone', lastActivity: '2026-09-10T07:00:00Z' });
    await supersede(userId, 'gone');

    const pages = await allPages(userId, 2);
    expect(pages.map((p) => p.map((s) => s.sessionId))).toEqual([
      ['l3', 'n3'],
      ['l2', 'n2'],
      ['l1', 'n1'],
    ]);
  });

  it('applies device, source and range filters to both inputs', async () => {
    const { userId, deviceId } = await owner();
    const d2 = await addDevice(userId, 'desktop');
    await bucket(userId, deviceId, { sessionId: 'n-early', hour: '2026-09-10T01', output: 1 });
    await bucket(userId, deviceId, { sessionId: 'n-late', hour: '2026-09-10T08', output: 2 });
    await bucket(userId, deviceId, { sessionId: 'n-late', hour: '2026-09-10T09', output: 3 });
    await bucket(userId, d2, { source: 'codex', sessionId: 'n-codex', model: 'gpt-5.5', hour: '2026-09-10T08', output: 1 });
    await seedSession(env, { userId, deviceId, sessionId: 'l-early', lastActivity: '2026-09-10T00:30:00.000Z' });
    await seedSession(env, { userId, deviceId: d2, source: 'codex', sessionId: 'l-codex', lastActivity: '2026-09-10T08:30:00.000Z' });

    const ids = async (filter: UsageFilter) =>
      (await sessionsPage(env.DB, rates, userId, filter, null, 50)).sessions.map((s) => s.sessionId).sort();
    expect(await ids(f({ sources: ['codex'] }))).toEqual(['l-codex', 'n-codex']);
    expect(await ids(f({ devices: [deviceId] }))).toEqual(['l-early', 'n-early', 'n-late']);
    expect(await ids(f({ from: '2026-09-10T08:00:00.000Z' }))).toEqual(['l-codex', 'n-codex', 'n-late']);
    expect(await ids(f({ to: '2026-09-10T01:00:00.000Z' }))).toEqual(['l-early', 'n-early']);

    // A range counts a session's buckets in range, as /api/usage does.
    const late = (await sessionsPage(env.DB, rates, userId, f({ from: '2026-09-10T09:00:00.000Z' }), null, 50)).sessions;
    expect(late.find((s) => s.sessionId === 'n-late')).toMatchObject({ tokens: 3, firstActivity: '2026-09-10T09:00:00Z' });
  });

  it('does not leak other users rows', async () => {
    const { userId, deviceId } = await owner();
    await bucket(userId, deviceId, { sessionId: 'mine' });
    await seedSession(env, { userId, deviceId, sessionId: 'mine-legacy' });
    const other = await owner('other');
    await bucket(other.userId, other.deviceId, { sessionId: 'theirs' });
    await seedSession(env, { userId: other.userId, deviceId: other.deviceId, sessionId: 'theirs-legacy' });
    const page = await sessionsPage(env.DB, rates, userId, f(), null, 50);
    expect(page.sessions.map((s) => s.sessionId).sort()).toEqual(['mine', 'mine-legacy']);
  });
});

describe('sessionsPage: legacy only', () => {
  async function seedN(userId: string, deviceId: string, n: number) {
    for (let i = 0; i < n; i++) {
      const day = String(10 + i).padStart(2, '0');
      await seedSession(env, {
        userId, deviceId, source: 'claude', sessionId: `p${i}`,
        totalTokens: i, totalCost: i / 10,
        lastActivity: `2026-06-${day}T10:00:00.000Z`,
      });
    }
  }

  it('paginates descending with a stable cursor', async () => {
    const { userId, deviceId } = await owner();
    await seedN(userId, deviceId, 5);
    const pages = await allPages(userId, 2);
    expect(pages.map((p) => p.map((s) => s.sessionId))).toEqual([['p4', 'p3'], ['p2', 'p1'], ['p0']]);
  });

  it('keeps an old cursor working', async () => {
    const { userId, deviceId } = await owner();
    await seedN(userId, deviceId, 3);
    // A cursor issued before the union: the raw legacy last_activity of p2.
    const cursor = btoa(JSON.stringify(['2026-06-12T10:00:00.000Z', 'claude', 'p2', deviceId, '/work/app']));
    const page = await sessionsPage(env.DB, rates, userId, f(), cursor, 50);
    expect(page.sessions.map((s) => s.sessionId)).toEqual(['p1', 'p0']);
  });

  it('continues an old cursor at the same instant whatever its timestamp form', async () => {
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, sessionId: 'q0', lastActivity: '2026-06-10T10:00:00.000Z' });
    await seedSession(env, { userId, deviceId, sessionId: 'q1', lastActivity: '2026-06-11T10:00:00Z' });
    // 2026-06-12T10:00Z, stored with an offset.
    await seedSession(env, { userId, deviceId, sessionId: 'q2', lastActivity: '2026-06-12T19:00:00+09:00' });
    await seedSession(env, { userId, deviceId, sessionId: 'q3', lastActivity: '2026-06-13T10:00:00Z' });
    const after = async (raw: string, id: string) => {
      const cursor = btoa(JSON.stringify([raw, 'claude', id, deviceId, '/work/app']));
      return (await sessionsPage(env.DB, rates, userId, f(), cursor, 50)).sessions.map((s) => s.sessionId);
    };
    // Raw stored values, as pre-union cursors carry them.
    expect(await after('2026-06-13T10:00:00Z', 'q3')).toEqual(['q2', 'q1', 'q0']);
    expect(await after('2026-06-12T19:00:00+09:00', 'q2')).toEqual(['q1', 'q0']);
    expect(await after('2026-06-11T10:00:00Z', 'q1')).toEqual(['q0']);
  });

  it('lists null last_activity rows last', async () => {
    const { userId, deviceId } = await owner();
    await seedSession(env, { userId, deviceId, sessionId: 'null-a', lastActivity: null });
    await seedSession(env, { userId, deviceId, sessionId: 'dated', lastActivity: '2026-01-01T00:00:00.000Z' });
    const pages = await allPages(userId, 1);
    expect(pages.flat().map((s) => s.sessionId)).toEqual(['dated', 'null-a']);
    expect(pages.flat()[1]!.lastActivity).toBeNull();
  });
});
