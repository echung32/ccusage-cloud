import { describe, expect, it } from 'vitest';
import {
  deserializeRateTable,
  isUnlistedModel,
  lookupRate,
  parseRateTable,
  priceGroup,
  serializeRateTable,
  type ModelRate,
} from '../src/pricing';
import sample from './fixtures/litellm-sample.json';

const M = 1_000_000;
const table = parseRateTable(sample);

function tokens(t: Partial<{ input: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number; output: number; requests: number }>) {
  return { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0, requests: 1, ...t };
}

function rate(model: string): ModelRate {
  const r = lookupRate(table, model);
  if (r === null) throw new Error(`no rate for ${model}`);
  return r;
}

describe('priceGroup', () => {
  it('opus standard', () => {
    const opus = rate('claude-opus-4-8');
    expect(priceGroup(opus, 'standard', tokens({ input: M })).costUsd).toBeCloseTo(5, 9);
    expect(priceGroup(opus, 'standard', tokens({ output: M })).costUsd).toBeCloseTo(25, 9);
    expect(priceGroup(opus, 'standard', tokens({ cacheRead: M })).costUsd).toBeCloseTo(0.5, 9);
    expect(priceGroup(opus, 'standard', tokens({ cacheWrite5m: M })).costUsd).toBeCloseTo(6.25, 9);
    expect(priceGroup(opus, 'standard', tokens({ cacheWrite1h: M })).costUsd).toBeCloseTo(10, 9);
  });

  it('splits cost by type and sums it', () => {
    const p = priceGroup(rate('claude-opus-4-8'), 'standard', tokens({ input: M, cacheRead: M, cacheWrite5m: M, cacheWrite1h: M, output: M }));
    expect(p.byType.input).toBeCloseTo(5, 9);
    expect(p.byType.cacheRead).toBeCloseTo(0.5, 9);
    expect(p.byType.cacheWrite).toBeCloseTo(16.25, 9);
    expect(p.byType.output).toBeCloseTo(25, 9);
    expect(p.costUsd).toBeCloseTo(46.75, 9);
    expect(p.premiumUsd).toBe(0);
  });

  it('opus fast doubles; premium', () => {
    const p = priceGroup(rate('claude-opus-4-8'), 'fast', tokens({ output: M }));
    expect(p.costUsd).toBeCloseTo(50, 9);
    expect(p.premiumUsd).toBeCloseTo(25, 9);
  });

  it('gpt-5.5 priority', () => {
    expect(priceGroup(rate('gpt-5.5'), 'fast', tokens({ input: M })).costUsd).toBeCloseTo(12.5, 9);
  });

  it('a model with no fast or ultrafast rate prices at standard, with no premium', () => {
    const sonnet = rate('claude-sonnet-4-6');
    for (const speed of ['fast', 'ultrafast'] as const) {
      const p = priceGroup(sonnet, speed, tokens({ input: M, output: M }));
      expect(p.costUsd).toBeCloseTo(18, 9);
      expect(p.premiumUsd).toBeCloseTo(0, 9);
    }
  });

  it('gpt-5.5 long-context tier', () => {
    const gpt = rate('gpt-5.5');
    // 300k prompt tokens in one request is above the 272k threshold: every token bills at the tier.
    const long = priceGroup(gpt, 'standard', tokens({ input: 200_000, cacheRead: 100_000, output: M, requests: 1 }));
    expect(long.byType.input).toBeCloseTo(200_000 * 1e-5, 9);
    expect(long.byType.cacheRead).toBeCloseTo(100_000 * 1e-6, 9);
    expect(long.byType.output).toBeCloseTo(45, 9);
    // The same tokens over two requests average 150k each, below the threshold.
    const short = priceGroup(gpt, 'standard', tokens({ input: 200_000, cacheRead: 100_000, output: M, requests: 2 }));
    expect(short.byType.input).toBeCloseTo(200_000 * 5e-6, 9);
    expect(short.byType.output).toBeCloseTo(30, 9);
  });

  it('with several thresholds, the highest exceeded one applies (R36)', () => {
    const t = parseRateTable({
      multi: {
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 2e-6,
        input_cost_per_token_above_200k_tokens: 4e-6,
        input_cost_per_token_above_100k_tokens: 2e-6,
      },
    });
    const multi = lookupRate(t, 'multi')!;
    expect(multi.tiers?.map((x) => x.thresholdTokens)).toEqual([100_000, 200_000]);
    expect(priceGroup(multi, 'standard', tokens({ input: 300_000 })).costUsd).toBeCloseTo(1.2, 9);
    expect(priceGroup(multi, 'standard', tokens({ input: 150_000 })).costUsd).toBeCloseTo(0.3, 9);
    expect(priceGroup(multi, 'standard', tokens({ input: 50_000 })).costUsd).toBeCloseTo(0.05, 9);
    const back = lookupRate(deserializeRateTable(serializeRateTable(t)), 'multi')!;
    expect(back).toEqual(multi);
    expect(priceGroup(back, 'standard', tokens({ input: 300_000 })).costUsd).toBeCloseTo(1.2, 9);
  });

  it('a long-context priority request without a priority tier keeps the priority rate', () => {
    const p = priceGroup(rate('gpt-5.5'), 'fast', tokens({ input: 300_000, requests: 1 }));
    expect(p.byType.input).toBeCloseTo(300_000 * 1.25e-5, 9);
  });

  it('cache savings', () => {
    expect(priceGroup(rate('claude-opus-4-8'), 'standard', tokens({ cacheRead: M })).cacheSavingsUsd).toBeCloseTo(4.5, 9);
    // At fast, the savings use the fast rates.
    expect(priceGroup(rate('claude-opus-4-8'), 'fast', tokens({ cacheRead: M })).cacheSavingsUsd).toBeCloseTo(9, 9);
  });
});

describe('rate fallbacks', () => {
  it('missing cache rates fall back to input; a missing 1h write to the 5m write', () => {
    const t = parseRateTable({
      'plain-model': { mode: 'chat', input_cost_per_token: 2e-6, output_cost_per_token: 8e-6 },
      'five-minute-only': { mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, cache_creation_input_token_cost: 1.5e-6 },
    });
    expect(lookupRate(t, 'plain-model')!.standard).toEqual({ input: 2e-6, output: 8e-6, cacheRead: 2e-6, cacheWrite5m: 2e-6, cacheWrite1h: 2e-6 });
    expect(lookupRate(t, 'five-minute-only')!.standard.cacheWrite1h).toBe(1.5e-6);
  });

  it('a missing 1h write falls back to the 5m write of the same speed and tier', () => {
    const t = parseRateTable({
      m: {
        mode: 'chat',
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_creation_input_token_cost: 1.25e-6,
        cache_creation_input_token_cost_above_1hr: 2e-6,
        input_cost_per_token_priority: 2e-6,
        output_cost_per_token_priority: 1e-5,
        cache_creation_input_token_cost_priority: 3e-6,
        input_cost_per_token_above_200k_tokens: 2e-6,
        output_cost_per_token_above_200k_tokens: 1e-5,
        cache_creation_input_token_cost_above_200k_tokens: 4e-6,
      },
    });
    const m = lookupRate(t, 'm')!;
    // 100k per request: below the tier.
    expect(priceGroup(m, 'standard', tokens({ cacheWrite1h: M, requests: 10 })).costUsd).toBeCloseTo(2, 9);
    expect(priceGroup(m, 'fast', tokens({ cacheWrite1h: M, requests: 10 })).costUsd).toBeCloseTo(3, 9);
    // 300k in one request: the tier's own 5m write applies.
    expect(priceGroup(m, 'standard', tokens({ cacheWrite1h: 300_000 })).costUsd).toBeCloseTo(1.2, 9);
  });

  it('ultrafast uses the _ultrafast fields, else standard', () => {
    const t = parseRateTable({
      uf: { mode: 'responses', input_cost_per_token: 1e-6, output_cost_per_token: 4e-6, input_cost_per_token_ultrafast: 3e-6, output_cost_per_token_ultrafast: 1.2e-5 },
    });
    const p = priceGroup(lookupRate(t, 'uf')!, 'ultrafast', tokens({ input: M, output: M }));
    expect(p.costUsd).toBeCloseTo(15, 9);
    expect(p.premiumUsd).toBeCloseTo(10, 9);
  });

  it('drops entries missing an input or output rate', () => {
    const t = parseRateTable({ 'no-output': { mode: 'chat', input_cost_per_token: 1e-6 } });
    expect(lookupRate(t, 'no-output')).toBeNull();
  });
});

describe('lookupRate', () => {
  it('alias', () => {
    expect(lookupRate(table, 'claude-haiku-4-5')).not.toBeNull();
    // The first-party anthropic/ listing wins over the deepinfra reseller, which has no cache rates.
    expect(rate('claude-haiku-4-5').standard.cacheRead).toBe(1e-7);
    expect(lookupRate(table, 'CLAUDE-SONNET-4-6[1m]')).toEqual(lookupRate(table, 'claude-sonnet-4-6'));
    expect(rate('CLAUDE-SONNET-4-6[1m]').standard.input).toBe(3e-6);
  });

  it('unknown', () => {
    expect(lookupRate(table, 'claude-opus-9')).toBeNull();
  });

  it('keeps bare family names and synthetic messages unpriced', () => {
    const t = parseRateTable({ ...sample, opus: { mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 } });
    for (const model of ['opus', 'sonnet', 'haiku', '<synthetic>']) {
      expect(lookupRate(t, model)).toBeNull();
      expect(isUnlistedModel(t, model)).toBe(false);
    }
    expect(isUnlistedModel(t, 'claude-opus-9')).toBe(true);
    expect(isUnlistedModel(t, 'claude-opus-4-8[1m]')).toBe(false);
  });

  it('keeps only chat and responses entries', () => {
    expect(lookupRate(table, 'gpt-5.3-codex')).not.toBeNull();
    expect(lookupRate(table, 'text-embedding-3-small')).toBeNull();
  });
});

describe('serialization', () => {
  it('round-trips the table', () => {
    const back = deserializeRateTable(serializeRateTable(table));
    expect([...back.keys()].sort()).toEqual([...table.keys()].sort());
    for (const [key, value] of table) expect(back.get(key)).toEqual(value);
  });

  it('keeps only the rates, not LiteLLM metadata', () => {
    const s = serializeRateTable(table);
    expect(s).not.toContain('supports_');
    expect(s).not.toContain('litellm_provider');
    expect(s.length).toBeLessThan(2_000);
  });

  it('reads anything malformed as an empty table', () => {
    expect(deserializeRateTable('not json').size).toBe(0);
    expect(deserializeRateTable('{"v":1,"m":{"x":{"s":[1]}}}').size).toBe(0);
    expect(deserializeRateTable('null').size).toBe(0);
  });

  it('skips a malformed entry but still loads its valid siblings', () => {
    const stored = JSON.parse(serializeRateTable(table)) as { v: number; m: Record<string, unknown> };
    for (const bad of [null, 5, 'x', []]) {
      const back = deserializeRateTable(JSON.stringify({ ...stored, m: { ...stored.m, broken: bad } }));
      expect(back.has('broken')).toBe(false);
      expect(priceGroup(lookupRate(back, 'claude-opus-4-8')!, 'standard', tokens({ input: M })).costUsd).toBeCloseTo(5, 9);
    }
  });
});
