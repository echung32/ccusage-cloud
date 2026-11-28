// Ported from pingdotgg/t3code apps/web/src/components/usage/UsageShareBar.tsx and
// apps/web/src/components/usage/usageBreakdown.ts@d0717f7 (MIT, Copyright (c) T3 Tools Inc.)
// The shared tooltip becomes a native title, and the segment builders read UsageTotals.

import type { ReactNode } from "react";
import type { UsageTotals } from "@/lib/types";
import { formatPercent, formatTokens, formatUsd } from "@/lib/usageFormat";
import type { UsageMode } from "./useUsage";

export interface ShareSegment {
  label: string;
  value: number;
  /** A CSS color. */
  shade: string;
}

/** Whether any segment has a positive value, i.e. a ShareBar of them renders. */
function hasShare(segments: readonly ShareSegment[]): boolean {
  return segments.some((segment) => segment.value > 0);
}

/** A split of one total: an 8px bar of proportional segments over a legend. Nothing when empty. */
export function ShareBar({
  title,
  segments,
  format,
  aside,
}: {
  title: string;
  segments: readonly ShareSegment[];
  format: (value: number) => string;
  aside?: ReactNode;
}) {
  const visible = segments.filter((segment) => segment.value > 0);
  const total = visible.reduce((sum, segment) => sum + segment.value, 0);
  if (total <= 0) return null;

  return (
    <div className="usage-share">
      <div className="usage-share-heading">
        <h3>{title}</h3>
        {aside === undefined ? null : <span className="usage-share-aside">{aside}</span>}
      </div>
      {/* The legend carries every figure; the segment titles are pointer-only. */}
      <div className="usage-share-bar" aria-hidden="true">
        {visible.map((segment) => (
          <div
            key={segment.label}
            className="usage-share-segment"
            title={`${segment.label} · ${format(segment.value)} · ${formatPercent(segment.value / total)}`}
            // Shares, not raw amounts: grow factors summing below 1 would leave the track part empty.
            style={{ flex: `${segment.value / total} 1 0`, backgroundColor: segment.shade }}
          />
        ))}
      </div>
      <ul className="usage-share-legend" aria-label={title}>
        {visible.map((segment) => (
          <li key={segment.label}>
            <span className="usage-share-swatch" aria-hidden="true" style={{ backgroundColor: segment.shade }} />
            <span className="usage-share-label">{segment.label}</span>{" "}
            <span className="usage-share-value">{format(segment.value)}</span>
            <span className="sr-only">, {formatPercent(segment.value / total)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const ink = (percent: number) => `color-mix(in oklab, var(--fg) ${percent}%, var(--bg))`;

const TYPE_SHADES = {
  input: ink(60),
  cacheRead: ink(30),
  cacheWrite: ink(72),
  output: ink(100),
  other: ink(44),
};

/** Cost that can't be split by type shows as Other only from half a cent, so rounding dust stays out. */
const OTHER_MIN_USD = 0.005;

export function tokenTypeSegments(totals: UsageTotals): ShareSegment[] {
  return [
    { label: "Input", value: totals.input, shade: TYPE_SHADES.input },
    { label: "Cache read", value: totals.cacheRead, shade: TYPE_SHADES.cacheRead },
    { label: "Cache write", value: totals.cacheWrite, shade: TYPE_SHADES.cacheWrite },
    { label: "Output", value: totals.output, shade: TYPE_SHADES.output },
  ];
}

export function costTypeSegments({ costByType: cost }: UsageTotals): ShareSegment[] {
  return [
    { label: "Input", value: cost.input, shade: TYPE_SHADES.input },
    { label: "Cache read", value: cost.cacheRead, shade: TYPE_SHADES.cacheRead },
    { label: "Cache write", value: cost.cacheWrite, shade: TYPE_SHADES.cacheWrite },
    { label: "Output", value: cost.output, shade: TYPE_SHADES.output },
    { label: "Other", value: cost.other >= OTHER_MIN_USD ? cost.other : 0, shade: TYPE_SHADES.other },
  ];
}

export function speedCostSegments({ costBySpeed: cost }: UsageTotals): ShareSegment[] {
  return [
    { label: "Standard", value: cost.standard, shade: ink(34) },
    { label: "Fast", value: cost.fast, shade: ink(66) },
    { label: "Ultrafast", value: cost.ultrafast, shade: ink(100) },
  ];
}

/**
 * Tokens by type in Tokens mode; Cost by type in Cost mode, with Cost by speed beside it once
 * any cost ran at a faster tier.
 */
export function UsageShareBars({
  totals,
  mode,
  className = "",
}: {
  totals: UsageTotals;
  mode: UsageMode;
  className?: string;
}) {
  // Each bar stands on its own total: legacy usage can carry a cost with no token counts.
  const tokenTypes = tokenTypeSegments(totals);
  const costTypes = costTypeSegments(totals);
  const { fast, ultrafast } = totals.costBySpeed;
  const showSpeed = fast + ultrafast > 0;
  if (mode === "tokens" ? !hasShare(tokenTypes) : !hasShare(costTypes) && !showSpeed) return null;
  return (
    <section className={`usage-shares ${className}`} aria-label="Usage by type">
      {mode === "tokens" ? (
        <ShareBar title="Tokens by type" segments={tokenTypes} format={formatTokens} />
      ) : (
        <>
          <ShareBar title="Cost by type" segments={costTypes} format={formatUsd} />
          {showSpeed ? (
            <ShareBar
              title="Cost by speed"
              segments={speedCostSegments(totals)}
              format={formatUsd}
              aside={
                <>
                  Premium <span className="usage-share-value">{formatUsd(totals.premiumUsd)}</span>
                </>
              }
            />
          ) : null}
        </>
      )}
    </section>
  );
}
