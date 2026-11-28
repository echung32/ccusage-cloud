import { useEffect, useId, useRef, useState } from "react";
import type { Me, UsageResponse } from "@/lib/types";
import { formatPercent, formatTokens, formatUsd } from "@/lib/usageFormat";
import { fillPeriods, isWeekly } from "@/lib/usageRange";
import { AppShell } from "../AppShell";
import { AuthGuard, DeniedState, returnedFromGateway } from "../AuthGuard";
import { EmptyState, ErrorState, LoadingState } from "../ui";
import { UsageChart } from "./UsageChart";
import { UsageHeader } from "./UsageHeader";
import { Breakdown } from "./Breakdown";
import { UsageShareBars } from "./ShareBar";
import { useUsage, type UsageBreakdown, type UsageMode, type UsageView } from "./useUsage";
import { ProviderDot, ProviderGlyph, compareProviders, providerLabel } from "./usageProviders";

const COUNT = new Intl.NumberFormat("en-US");

function sessionsLabel(count: number): string {
  return `${COUNT.format(count)} ${count === 1 ? "session" : "sessions"}`;
}

function share(part: number, whole: number): number {
  return whole > 0 ? part / whole : 0;
}

export function UsagePage() {
  return (
    <AppShell active="/">
      <AuthGuard>{(me) => <UsageContent me={me} />}</AuthGuard>
    </AppShell>
  );
}

/** Runs beside the account check; usage errors show once the account is known to be fine. */
function UsageContent({ me }: { me: Me | null }) {
  const { data, view, loading, error, retry, state, setState } = useUsage();
  const providers = useKnownProviders(data, state.sources);

  let body;
  if (error?.message === "unauthenticated") {
    // A usage 401 after the gateway already sent the viewer back can't be retried into
    // success; a first 401 is navigating to the gateway (lib/api).
    body = returnedFromGateway() ? <DeniedState /> : <LoadingState />;
  } else if (error !== null && me !== null) {
    body = <ErrorState message="We couldn't load your usage. Please try again." retry={retry} />;
  } else if (data === null || view === null) {
    body = <LoadingState />;
  } else if (data.providers.length === 0 && data.series.length === 0) {
    // Legacy daily usage can add series points with no provider summary, so both must be empty.
    body = (
      <EmptyState
        title="No usage in this range"
        description="Try a different range or provider, or sync a device."
      />
    );
  } else {
    body = (
      <UsageBody
        data={data}
        view={view}
        mode={state.mode}
        breakdown={state.breakdown}
        onBreakdownChange={(breakdown) => setState({ breakdown })}
        loading={loading}
      />
    );
  }

  return (
    <div className="usage-page">
      <UsageHeader
        state={state}
        setState={setState}
        devices={me?.devices ?? []}
        providers={providers}
        loading={loading}
        onRefresh={retry}
      />
      {body}
    </div>
  );
}

/**
 * Every source seen in a response so far (in its providers or its series, where legacy daily usage
 * can add a source with no provider summary), plus any selected ones: a filtered response lists
 * only the selected providers, and the menu must still offer the others.
 */
function useKnownProviders(data: UsageResponse | null, selected: readonly string[]): string[] {
  const [seen, setSeen] = useState<readonly string[]>([]);
  useEffect(() => {
    if (data === null) return;
    setSeen((previous) => {
      const next = new Set(previous);
      for (const provider of data.providers) next.add(provider.source);
      for (const point of data.series) next.add(point.source);
      return next.size === previous.length ? previous : [...next];
    });
  }, [data]);
  return [...new Set([...seen, ...selected])].sort(compareProviders);
}

function UsageBody({
  data,
  view,
  mode,
  breakdown,
  onBreakdownChange,
  loading,
}: {
  data: UsageResponse;
  view: UsageView;
  mode: UsageMode;
  breakdown: UsageBreakdown;
  onBreakdownChange: (breakdown: UsageBreakdown) => void;
  loading: boolean;
}) {
  const weekly = isWeekly(data.series, view.range, view.now);
  const periods = fillPeriods(data.series, view.range, view.now);
  const figure = loading ? "usage-figure is-loading" : "usage-figure";

  return (
    <div className="usage-body" aria-busy={loading}>
      <section className="usage-top">
        <div className="usage-summary">
          <UsageHero data={data} mode={mode} figure={figure} />
          <ProviderList data={data} mode={mode} figure={figure} />
        </div>
        <div className={`usage-chart-column ${figure}`}>
          <UsageChart
            series={data.series}
            periods={periods}
            mode={mode}
            resolution={data.resolution}
            weekly={weekly}
          />
        </div>
      </section>
      <UsageTotalsRow data={data} figure={figure} />
      <UsageShareBars totals={data.totals} mode={mode} className={figure} />
      <Breakdown
        data={data}
        periods={periods}
        weekly={weekly}
        mode={mode}
        figure={figure}
        tab={breakdown}
        onTabChange={onBreakdownChange}
      />
    </div>
  );
}

function UsageTotalsRow({ data, figure }: { data: UsageResponse; figure: string }) {
  const { totals } = data;
  const metrics = [
    ["Processed tokens", formatTokens(totals.processed)],
    ["Cached input", formatTokens(totals.cacheRead)],
    ["Uncached input", formatTokens(totals.input)],
    ["Output", formatTokens(totals.output)],
    ["Cache savings", formatUsd(totals.cacheSavingsUsd)],
  ] as const;
  return (
    <section className="usage-totals" aria-labelledby="usage-totals-title">
      <h2 id="usage-totals-title">Totals</h2>
      <dl className="usage-totals-grid">
        {metrics.map(([label, value]) => (
          <div key={label} className="usage-metric">
            <dt>{label}</dt>
            <dd className={figure}>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function UsageHero({ data, mode, figure }: { data: UsageResponse; mode: UsageMode; figure: string }) {
  const { totals } = data;
  return (
    <div className="usage-hero-block">
      <p className={`usage-hero ${figure}`}>
        {mode === "cost" ? formatUsd(totals.costUsd) : formatTokens(totals.processed)}
      </p>
      <p className="usage-hero-meta">
        <span>
          <span className={figure}>{sessionsLabel(totals.sessions)}</span>
          {mode === "cost" ? " · API estimate" : null}
        </span>
        {mode === "cost" ? <EstimateInfo unpricedShare={totals.unpricedTokenShare} /> : null}
      </p>
    </div>
  );
}

/**
 * The ⓘ beside "API estimate". Hover, focus or click opens it. It stays open while the button
 * keeps focus, and closes on blur, on a pointer outside, or on Escape (even while hovered).
 */
function EstimateInfo({ unpricedShare }: { unpricedShare: number }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <span
      className="usage-info"
      ref={rootRef}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        if (document.activeElement !== buttonRef.current) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="usage-info-button"
        aria-label="About this estimate"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-describedby={open ? popoverId : undefined}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M8 7.2v4M8 4.9v.1" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>
      {open ? (
        <span className="usage-popover" id={popoverId} role="tooltip">
          <span>Estimated at API list prices.</span>
          {unpricedShare > 0 ? (
            <span>{`${formatPercent(unpricedShare)} of tokens are from unpriced models.`}</span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

function ProviderList({ data, mode, figure }: { data: UsageResponse; mode: UsageMode; figure: string }) {
  const { totals } = data;
  const value = (provider: UsageResponse["providers"][number]) =>
    mode === "cost" ? provider.costUsd : provider.tokens;
  // Every provider shows, zeros included: its sessions count toward the hero.
  const ranked = [...data.providers].sort((a, b) => value(b) - value(a) || compareProviders(a.source, b.source));

  return (
    <div className="usage-providers">
      {ranked.map((provider) => (
        <div key={provider.source} className="usage-provider" data-testid="usage-provider">
          <dl className="usage-provider-line">
            <dt>
              <ProviderDot source={provider.source} />
              <ProviderGlyph source={provider.source} />
              <span className="usage-provider-label">
                <span className="usage-provider-name">{providerLabel(provider.source)}</span>
                <span className={`usage-provider-sessions ${figure}`}>
                  {sessionsLabel(provider.sessions)}
                </span>
              </span>
            </dt>
            <dd className={`usage-provider-value ${figure}`}>
              {mode === "cost" ? formatUsd(provider.costUsd) : formatTokens(provider.tokens)}
            </dd>
          </dl>
          <p className={`usage-provider-sub ${figure}`}>
            {mode === "cost"
              ? `${formatPercent(share(provider.costUsd, totals.costUsd))} of cost · ${formatTokens(provider.tokens)} tokens`
              : `${formatPercent(share(provider.tokens, totals.processed))} of tokens · ${formatUsd(provider.costUsd)}`}
          </p>
        </div>
      ))}
    </div>
  );
}
