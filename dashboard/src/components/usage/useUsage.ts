import { useCallback, useEffect, useState } from "react";
import { getUsage } from "@/lib/api";
import type { UsageResponse } from "@/lib/types";
import { rangeQuery, type RangeKey } from "@/lib/usageRange";

export type UsageMode = "cost" | "tokens";
export type UsageBreakdown = "model" | "day" | "project" | "device";

export interface UsageState {
  range: RangeKey;
  mode: UsageMode;
  /** Device ids; empty means every device. */
  devices: string[];
  /** Source ids; empty means every source. */
  sources: string[];
  breakdown: UsageBreakdown;
}

/** The range and the moment `data` was requested for; period lists are built against them. */
export interface UsageView {
  range: RangeKey;
  now: Date;
}

export const RANGE_KEYS: readonly RangeKey[] = ["24h", "7d", "30d", "90d", "all"];
const MODES: readonly UsageMode[] = ["cost", "tokens"];
const BREAKDOWNS: readonly UsageBreakdown[] = ["model", "day", "project", "device"];
const DEFAULTS = { range: "all", mode: "cost", breakdown: "model" } as const;

function pick<T extends string>(value: string | null, options: readonly T[], fallback: T): T {
  return options.find((option) => option === value) ?? fallback;
}

/** Deduplicated and sorted, so equal selections make equal requests. */
function normalizeIds(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => id !== ""))].sort();
}

function readState(): UsageState {
  const params = new URL(window.location.href).searchParams;
  return {
    range: pick(params.get("range"), RANGE_KEYS, DEFAULTS.range),
    mode: pick(params.get("mode"), MODES, DEFAULTS.mode),
    devices: normalizeIds(params.getAll("device")),
    sources: normalizeIds(params.getAll("source")),
    breakdown: pick(params.get("breakdown"), BREAKDOWNS, DEFAULTS.breakdown),
  };
}

/** Mirrors the state into the URL, leaving defaults out and other parameters alone. */
function writeState(state: UsageState): void {
  const url = new URL(window.location.href);
  const params = url.searchParams;
  for (const key of ["range", "mode", "breakdown"] as const) {
    if (state[key] === DEFAULTS[key]) params.delete(key);
    else params.set(key, state[key]);
  }
  params.delete("device");
  for (const device of state.devices) params.append("device", device);
  params.delete("source");
  for (const source of state.sources) params.append("source", source);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

/**
 * The Usage page's URL-backed state and its `/api/usage` data. Data from the previous request
 * stays in place while a new one loads; `view` says which range and moment it belongs to.
 */
export function useUsage() {
  const [state, setFullState] = useState(readState);
  const [data, setData] = useState<UsageResponse | null>(null);
  const [view, setView] = useState<UsageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);

  const { range, devices, sources } = state;
  const requestKey = JSON.stringify([range, devices, sources]);
  useEffect(() => {
    let current = true;
    const now = new Date();
    setLoading(true);
    setError(null);
    getUsage({ ...rangeQuery(range, now), devices, sources })
      .then((body) => {
        if (!current) return;
        setData(body);
        setView({ range, now });
        setLoading(false);
      })
      .catch((failure: Error) => {
        if (!current) return;
        setError(failure);
        setLoading(false);
      });
    return () => {
      current = false;
    };
    // requestKey stands for range, devices and sources by value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, attempt]);

  const setState = useCallback((patch: Partial<UsageState>) => {
    setFullState((previous) => {
      const next: UsageState = {
        ...previous,
        ...patch,
        devices: normalizeIds(patch.devices ?? previous.devices),
        sources: normalizeIds(patch.sources ?? previous.sources),
      };
      writeState(next);
      return next;
    });
  }, []);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return { data, view, loading, error, retry, state, setState };
}
