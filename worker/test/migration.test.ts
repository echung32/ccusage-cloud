import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('migration 0001', () => {
  it('creates the expected tables', async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).all<{ name: string }>();
    const names = results.map((r) => r.name);
    expect(names).toEqual(
      expect.arrayContaining(['devices', 'sessions', 'users']),
    );
    const userCols = await env.DB.prepare('PRAGMA table_info(users)').all<{ name: string }>();
    expect(userCols.results.map((c) => c.name)).toEqual(expect.arrayContaining(['name']));
  });

  it('enforces the sessions composite primary key including project_path', async () => {
    const cols = await env.DB.prepare('PRAGMA table_info(sessions)').all<{ name: string; pk: number; notnull: number }>();
    const pkCols = cols.results.filter((c) => c.pk > 0).map((c) => c.name);
    expect(pkCols).toEqual(
      expect.arrayContaining(['user_id', 'device_id', 'source', 'session_id', 'project_path']),
    );
    const pp = cols.results.find((c) => c.name === 'project_path');
    expect(pp?.notnull).toBe(1);
  });
});

describe('migration 0004', () => {
  async function columns(table: string) {
    const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string; pk: number }>();
    return {
      names: results.map((c) => c.name),
      pk: results.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
    };
  }

  it('creates usage_hourly keyed by file, with a rev', async () => {
    const { names, pk } = await columns('usage_hourly');
    expect(names).toEqual(
      expect.arrayContaining([
        'source', 'input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output', 'reasoning',
        'requests', 'rev', 'updated_at',
      ]),
    );
    expect(pk).toEqual(['user_id', 'device_id', 'file_key', 'hour', 'session_id', 'model', 'speed', 'project_path']);
  });

  it('creates usage_files and usage_file_segments', async () => {
    const files = await columns('usage_files');
    expect(files.names).toEqual(expect.arrayContaining(['source', 'rev', 'hash', 'segs', 'updated_at']));
    expect(files.pk).toEqual(['user_id', 'device_id', 'file_key']);
    const segs = await columns('usage_file_segments');
    expect(segs.pk).toEqual(['user_id', 'device_id', 'file_key', 'rev', 'seg']);
  });

  it('creates price_table, sessions.superseded_at and the indexes', async () => {
    expect((await columns('price_table')).names).toEqual(['id', 'json', 'fetched_at', 'attempted_at']);
    expect((await columns('sessions')).names).toContain('superseded_at');
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='index'").all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual(
      expect.arrayContaining([
        'idx_usage_hourly_user_hour',
        'idx_usage_hourly_user_dev_src',
        'idx_usage_hourly_file',
        'idx_sessions_supersede',
      ]),
    );
  });
});

describe('migration 0005', () => {
  it('creates legacy_superseded keyed by user, device, source and session', async () => {
    const { results } = await env.DB.prepare('PRAGMA table_info(legacy_superseded)').all<{ name: string; pk: number }>();
    expect(results.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)).toEqual([
      'user_id',
      'device_id',
      'source',
      'session_id',
    ]);
  });
});
