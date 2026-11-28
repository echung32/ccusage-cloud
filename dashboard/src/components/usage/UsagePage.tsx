import { useEffect, useId, useRef, useState } from "react";
import type { Me, UsageResponse } from "@/lib/types";
import { formatPercent, formatTokens, formatUsd } from "@/lib/usageFormat";
import { fillPeriods, isWeekly } from "@/lib/usageRange";
import { AppShell } from "../AppShell";
import { AuthGuard } from "../AuthGuard";
import { EmptyState, ErrorState, LoadingState } from "../ui";
import { UsageChart } from "./UsageChart";
import { UsageHeader } from "./UsageHeader";
import { useUsage, type UsageMode, type UsageView } from "./useUsage";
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
  if (error !== null && me !== null) {
    body = <ErrorState message="We couldn't load your usage. Please try again." retry={retry} />;
  } else if (data === null || view === null) {
    body = <LoadingState />;
  } else if (data.providers.length === 0) {
    body = (
      <EmptyState
        title="No usage in this range"
        description="Try a different range or provider, or sync a device."
      />
    );
  } else {
    body = <UsageBody data={data} view={view} mode={state.mode} loading={loading} />;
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
 * Every source seen in a response so far, plus any selected ones: a filtered response lists only
 * the selected providers, and the menu must still offer the others.
 */
function useKnownProviders(data: UsageResponse | null, selected: readonly string[]): string[] {
  const [seen, setSeen] = useState<readonly string[]>([]);
  useEffect(() => {
    if (data === null) return;
    setSeen((previous) => {
      const next = new Set(previous);
      for (const provider of data.providers) next.add(provider.source);
      return next.size === previous.length ? previous : [...next];
    });
  }, [data]);
  return [...new Set([...seen, ...selected])].sort(compareProviders);
}

function UsageBody({
  data,
  view,
  mode,
  loading,
}: {
  data: UsageResponse;
  view: UsageView;
  mode: UsageMode;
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
      {/* Task 12: the Totals row, the share bars and the Breakdown render here. */}
    </div>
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

/** The ⓘ beside "API estimate": opens on hover, focus or click. */
function EstimateInfo({ unpricedShare }: { unpricedShare: number }) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const popoverId = useId();
  const open = hovered || pinned;

  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setPinned(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPinned(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pinned]);

  return (
    <span
      className="usage-info"
      ref={rootRef}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="usage-info-button"
        aria-label="About this estimate"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => setPinned((value) => !value)}
        onBlur={() => setPinned(false)}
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
  const ranked = data.providers
    .filter((provider) => provider.tokens > 0 || provider.costUsd > 0)
    .sort((a, b) => value(b) - value(a) || compareProviders(a.source, b.source));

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
