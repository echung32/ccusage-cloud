// Ported from pingdotgg/t3code apps/web/src/components/usage/UsageProviderChart.tsx@d0717f7 (MIT, Copyright (c) T3 Tools Inc.)
// Plain TypeScript: providers are the series' sources, and the series is `/api/usage`'s sparse one.

import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import { formatDayShort, formatHourShort, formatTokens, formatUsd } from "@/lib/usageFormat";
import { foldWeekly, type SeriesPoint } from "@/lib/usageRange";
import type { Resolution } from "@/lib/types";
import type { UsageMode } from "./useUsage";
import { ProviderGlyph, providerColor, providerLabel } from "./usageProviders";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const TICK_COUNT = 4;
const PLOT_TOP = 8;

export interface UsageChartProps {
  series: readonly SeriesPoint[];
  /** Every period to plot, zero-filled (`fillPeriods`). */
  periods: readonly string[];
  mode: UsageMode;
  resolution: Resolution;
  /** Day periods folded into Monday weeks. */
  weekly: boolean;
}

interface Column {
  values: ReadonlyMap<string, number>;
  total: number;
}

interface Point {
  x: number;
  y: number;
}

function buildColumns(
  periods: readonly string[],
  series: readonly SeriesPoint[],
  mode: UsageMode,
): Column[] {
  const byPeriod = new Map<string, Map<string, number>>();
  for (const point of series) {
    const values = byPeriod.get(point.period) ?? new Map<string, number>();
    const value = mode === "tokens" ? point.tokens : point.costUsd;
    values.set(point.source, (values.get(point.source) ?? 0) + value);
    byPeriod.set(point.period, values);
  }
  return periods.map((period) => {
    const values = byPeriod.get(period) ?? new Map<string, number>();
    let total = 0;
    for (const value of values.values()) total += value;
    return { values, total };
  });
}

function monotoneTangents(points: readonly Point[]): readonly number[] {
  const count = points.length;
  if (count < 2) return [0];

  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const dx = (points[index + 1]?.x ?? 0) - (points[index]?.x ?? 0);
    const dy = (points[index + 1]?.y ?? 0) - (points[index]?.y ?? 0);
    slopes.push(dx === 0 ? 0 : dy / dx);
  }

  const tangents: number[] = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1] ?? 0;
    const next = slopes[index] ?? 0;
    tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
  }

  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index] ?? 0;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = (tangents[index] ?? 0) / slope;
    const b = (tangents[index + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * a * slope;
      tangents[index + 1] = scale * b * slope;
    }
  }

  return tangents;
}

interface CurveSegment {
  from: Point;
  c1: Point;
  c2: Point;
  to: Point;
}

function smoothCurve(points: readonly Point[]): readonly CurveSegment[] {
  if (points.length < 2) return [];
  const tangents = monotoneTangents(points);
  const segments: CurveSegment[] = [];

  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) continue;
    const dx = to.x - from.x;
    segments.push({
      from,
      c1: { x: from.x + dx / 3, y: from.y + ((tangents[index] ?? 0) * dx) / 3 },
      c2: { x: to.x - dx / 3, y: to.y - ((tangents[index + 1] ?? 0) * dx) / 3 },
      to,
    });
  }
  return segments;
}

function curvePath(segments: readonly CurveSegment[]): string {
  const first = segments[0];
  if (first === undefined) return "";
  let path = `M${first.from.x.toFixed(2)},${first.from.y.toFixed(2)}`;
  for (const segment of segments) {
    path += ` C${segment.c1.x.toFixed(2)},${segment.c1.y.toFixed(2)} ${segment.c2.x.toFixed(2)},${segment.c2.y.toFixed(2)} ${segment.to.x.toFixed(2)},${segment.to.y.toFixed(2)}`;
  }
  return path;
}

function areaPath(line: string) {
  return line === "" ? "" : `${line} L${VIEW_WIDTH},${VIEW_HEIGHT} L0,${VIEW_HEIGHT} Z`;
}

function niceScale(peak: number, count: number): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] };

  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude;

  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

function valueToY(value: number, max: number) {
  return max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP);
}

function buildChart(periods: readonly string[], series: readonly SeriesPoint[], mode: UsageMode) {
  const columns = buildColumns(periods, series, mode);
  const sources = [...new Set(series.map((point) => point.source))];
  // Layered series each start at zero; summing peaks would waste plot height.
  const peak = columns.reduce(
    (max, column) => Math.max(max, ...column.values.values()),
    0,
  );
  const scale = niceScale(peak, TICK_COUNT);
  const stepX = periods.length < 2 ? 0 : VIEW_WIDTH / (periods.length - 1);
  const paths = sources.map((source) => {
    const points = columns.map((column, periodIndex) => ({
      x: periodIndex * stepX,
      y: valueToY(column.values.get(source) ?? 0, scale.max),
    }));
    // A single period still draws, as a flat line across the plot.
    if (points.length === 1) points.push({ x: VIEW_WIDTH, y: points[0]!.y });
    const line = curvePath(smoothCurve(points));
    return {
      source,
      total: columns.reduce((sum, column) => sum + (column.values.get(source) ?? 0), 0),
      line,
      area: areaPath(line),
    };
  });

  return { columns, scale, stepX, paths: paths.sort((a, b) => b.total - a.total) };
}

function UsageChartTooltip({
  tooltipRef,
  label,
  column,
  providers,
  format,
}: {
  tooltipRef: Ref<HTMLDivElement>;
  label: string;
  column: Column | undefined;
  providers: readonly string[];
  format: (value: number) => string;
}) {
  return (
    <div
      ref={tooltipRef}
      role="tooltip"
      className="usage-chart-tooltip"
      style={{
        left: "var(--usage-tooltip-left, 0px)",
        top: "var(--usage-tooltip-top, 0px)",
      }}
    >
      <div className="usage-chart-tooltip-label">{label}</div>
      {providers.map((source) => (
        <div key={source} className="usage-chart-tooltip-row">
          <span className="usage-chart-tooltip-name">
            <ProviderGlyph source={source} size={12} />
            {providerLabel(source)}
          </span>
          <span className="num">{format(column?.values.get(source) ?? 0)}</span>
        </div>
      ))}
      <div className="usage-chart-tooltip-row usage-chart-tooltip-total">
        <span className="usage-chart-tooltip-name">Total</span>
        <span className="num">{format(column?.total ?? 0)}</span>
      </div>
    </div>
  );
}

function UsageChartPlot({
  periods,
  columns,
  stepX,
  providers,
  format,
  formatTooltipPeriod,
  children,
}: {
  periods: readonly string[];
  columns: readonly Column[];
  stepX: number;
  providers: readonly string[];
  format: (value: number) => string;
  formatTooltipPeriod: (period: string) => string;
  children: ReactNode;
}) {
  // The hover belongs to the period list it was measured on: a new range (say, by shortcut,
  // with the pointer still) invalidates it rather than reusing its index at a new spacing.
  const periodsKey = useMemo(() => periods.join("|"), [periods]);
  const [hover, setHover] = useState<{ index: number; periodsKey: string } | null>(null);
  const hoverIndex =
    hover !== null && hover.periodsKey === periodsKey && hover.index < periods.length
      ? hover.index
      : null;
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverPositionRef = useRef<{ x: number; y: number } | null>(null);

  const positionTooltip = () => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    const hoverPosition = hoverPositionRef.current;
    if (plot === null || tooltip === null || hoverPosition === null) return;

    const gap = 12;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    const preferredLeft =
      hoverPosition.x + gap + tooltipWidth <= plotWidth
        ? hoverPosition.x + gap
        : hoverPosition.x - gap - tooltipWidth;
    const preferredTop =
      hoverPosition.y + gap + tooltipHeight <= plotHeight
        ? hoverPosition.y + gap
        : hoverPosition.y - gap - tooltipHeight;
    const left = Math.min(Math.max(0, preferredLeft), Math.max(0, plotWidth - tooltipWidth));
    const top = Math.min(Math.max(0, preferredTop), Math.max(0, plotHeight - tooltipHeight));
    plot.style.setProperty("--usage-tooltip-left", `${left}px`);
    plot.style.setProperty("--usage-tooltip-top", `${top}px`);
  };

  // Positions the tooltip before paint once it exists and whenever its content changes size.
  useLayoutEffect(() => {
    if (hoverIndex !== null) positionTooltip();
  });

  const handleMove = (event: MouseEvent<HTMLDivElement>) => {
    const plot = plotRef.current;
    if (plot === null || periods.length === 0) return;
    const bounds = plot.getBoundingClientRect();
    if (bounds.width === 0) return;
    const localX = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
    const localY = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
    const fraction = localX / bounds.width;
    const index = Math.round(fraction * (periods.length - 1));
    hoverPositionRef.current = { x: localX, y: localY };
    positionTooltip();
    const clamped = Math.min(periods.length - 1, Math.max(0, index));
    // Moving within one period keeps the same state object, so React skips the re-render.
    setHover((previous) =>
      previous !== null && previous.index === clamped && previous.periodsKey === periodsKey
        ? previous
        : { index: clamped, periodsKey },
    );
  };

  const hoveredPeriod = hoverIndex === null ? undefined : periods[hoverIndex];
  const hovering = hoverIndex !== null && hoveredPeriod !== undefined;

  return (
    <div
      ref={plotRef}
      className="usage-chart-plot"
      onMouseMove={handleMove}
      onMouseLeave={() => {
        hoverPositionRef.current = null;
        setHover(null);
      }}
    >
      <svg
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        {children}
        {!hovering ? null : (
          <line
            data-crosshair=""
            x1={hoverIndex * stepX}
            x2={hoverIndex * stepX}
            y1={PLOT_TOP}
            y2={VIEW_HEIGHT}
            stroke="var(--muted)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>

      {!hovering ? null : (
        <UsageChartTooltip
          tooltipRef={tooltipRef}
          label={formatTooltipPeriod(hoveredPeriod)}
          column={columns[hoverIndex]}
          providers={providers}
          format={format}
        />
      )}
    </div>
  );
}

export function chartTitle(mode: UsageMode, resolution: Resolution, weekly: boolean): string {
  const unit = weekly ? "Weekly" : resolution === "hour" ? "Hourly" : "Daily";
  return `${unit} ${mode === "tokens" ? "processed tokens" : "cost"}`;
}

/** Overlaid (not stacked) monotone areas, one per source, drawn largest total first. */
export function UsageChart({ series, periods, mode, resolution, weekly }: UsageChartProps) {
  const points = weekly ? foldWeekly(series) : series;
  const { columns, scale, paths, stepX } = buildChart(periods, points, mode);
  const providers = paths.map((path) => path.source);

  const toY = (value: number) => valueToY(value, scale.max);
  const format = mode === "tokens" ? formatTokens : formatUsd;
  const formatPeriod = (period: string) =>
    resolution === "hour" ? formatHourShort(period) : formatDayShort(period);
  const formatTooltipPeriod = (period: string) =>
    weekly ? `Week of ${formatPeriod(period)}` : formatPeriod(period);
  const title = chartTitle(mode, resolution, weekly);
  const middle = periods[Math.floor(periods.length / 2)];
  const last = periods[periods.length - 1];

  return (
    <div className="usage-chart">
      <h2>{title}</h2>
      <div className="usage-chart-body">
        <div className="usage-chart-yaxis" aria-hidden="true">
          {scale.ticks.map((tick) => (
            <span
              key={tick}
              className="usage-chart-ytick"
              style={{ top: `${(toY(tick) / VIEW_HEIGHT) * 100}%` }}
            >
              {tick === 0 ? "0" : format(tick)}
            </span>
          ))}
        </div>

        <UsageChartPlot
          periods={periods}
          columns={columns}
          stepX={stepX}
          providers={providers}
          format={format}
          formatTooltipPeriod={formatTooltipPeriod}
        >
          {scale.ticks.map((tick) => {
            const y = toY(tick);
            return (
              <line
                key={tick}
                x1={0}
                x2={VIEW_WIDTH}
                y1={y}
                y2={y}
                stroke="var(--border)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            );
          })}

          {paths.map(({ source, area }) => (
            <path
              key={source}
              data-area={source}
              d={area}
              fill={providerColor(source)}
              fillOpacity={0.12}
            />
          ))}
          {paths.map(({ source, line }) => (
            <path
              key={source}
              data-line={source}
              d={line}
              fill="none"
              stroke={providerColor(source)}
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </UsageChartPlot>
      </div>

      <div className="usage-chart-x" aria-hidden="true">
        <span>{periods[0] === undefined ? "" : formatPeriod(periods[0])}</span>
        <span>{middle === undefined ? "" : formatPeriod(middle)}</span>
        <span>{last === undefined ? "" : formatPeriod(last)}</span>
      </div>

      {/* The plot and its axes are hover-only; this carries the same figures for screen readers. */}
      <div className="sr-only">
        <table>
          <caption>{`${title} by provider`}</caption>
          <thead>
            <tr>
              <th scope="col">{weekly ? "Week" : resolution === "hour" ? "Hour" : "Day"}</th>
              {providers.map((source) => (
                <th key={source} scope="col">
                  {providerLabel(source)}
                </th>
              ))}
              {providers.length > 1 ? <th scope="col">Total</th> : null}
            </tr>
          </thead>
          <tbody>
            {periods.map((period, index) => {
              const column = columns[index];
              return (
                <tr key={period}>
                  <th scope="row">{formatTooltipPeriod(period)}</th>
                  {providers.map((source) => (
                    <td key={source}>{format(column?.values.get(source) ?? 0)}</td>
                  ))}
                  {providers.length > 1 ? <td>{format(column?.total ?? 0)}</td> : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
