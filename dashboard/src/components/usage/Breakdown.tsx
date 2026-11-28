// Ported in part from pingdotgg/t3code apps/web/src/components/usage/UsagePage.tsx@d0717f7
// (MIT, Copyright (c) T3 Tools Inc.): the Model and Day tables. Project and Device are additions.

import { useState, type ReactNode } from "react";
import type { UsageResponse } from "@/lib/types";
import { formatDayShort, formatHourShort, formatPercent, formatTokens, formatUsd } from "@/lib/usageFormat";
import { foldWeekly } from "@/lib/usageRange";
import type { UsageBreakdown, UsageMode } from "./useUsage";
import { ProviderGlyph, compareProviders, providerColor, providerLabel } from "./usageProviders";

const TABS: readonly { value: UsageBreakdown; label: string }[] = [
  { value: "model", label: "Model" },
  { value: "day", label: "Day" },
  { value: "project", label: "Project" },
  { value: "device", label: "Device" },
];

/** Day rows shown at first, and added by each "Show more". */
const DAY_PAGE = 60;

const COUNT = new Intl.NumberFormat("en-US");

const EMPTY = "No activity in this window.";

export interface BreakdownProps {
  data: UsageResponse;
  /** The chart's periods (`fillPeriods`): local days, UTC hours or Monday weeks. */
  periods: readonly string[];
  weekly: boolean;
  mode: UsageMode;
  /** The figure class: dims numbers while a new request loads. */
  figure: string;
  tab: UsageBreakdown;
  onTabChange: (tab: UsageBreakdown) => void;
}

function share(part: number, whole: number): number {
  return whole > 0 ? part / whole : 0;
}

export function Breakdown({ data, periods, weekly, mode, figure, tab, onTabChange }: BreakdownProps) {
  let table: ReactNode;
  if (tab === "model") table = <ModelTable data={data} mode={mode} figure={figure} />;
  else if (tab === "day")
    // A new period list starts again from the first page.
    table = <DayTable key={periods.join("|")} data={data} periods={periods} weekly={weekly} figure={figure} />;
  else table = <GroupTable data={data} mode={mode} figure={figure} kind={tab} />;

  return (
    <section className="usage-breakdown" aria-labelledby="usage-breakdown-title">
      <div className="usage-breakdown-heading">
        <h2 id="usage-breakdown-title">Breakdown</h2>
        <div className="usage-segmented" role="group" aria-label="Usage breakdown">
          {TABS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={option.value === tab}
              onClick={() => onTabChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {table}
    </section>
  );
}

function EmptyRow({ columns }: { columns: number }) {
  return (
    <tr className="usage-table-empty">
      <td colSpan={columns}>{EMPTY}</td>
    </tr>
  );
}

function ModelTable({ data, mode, figure }: { data: UsageResponse; mode: UsageMode; figure: string }) {
  const { totals } = data;
  const value = (model: UsageResponse["models"][number]) =>
    mode === "tokens" ? model.tokens : (model.costUsd ?? 0);
  const models = [...data.models].sort(
    mode === "tokens"
      ? (a, b) => b.tokens - a.tokens || (b.costUsd ?? -1) - (a.costUsd ?? -1)
      : (a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.tokens - a.tokens,
  );
  const peak = models.reduce((max, model) => Math.max(max, value(model)), 0);

  return (
    <table className="usage-table">
      <thead>
        <tr>
          <th scope="col" className="usage-col-rank">
            #
          </th>
          <th scope="col" className="usage-col-name">
            Model
          </th>
          <th scope="col" className="usage-col-num">
            Cost
          </th>
          <th scope="col" className="usage-col-num usage-col-share">
            Share
          </th>
          <th scope="col" className="usage-col-num">
            Tokens
          </th>
        </tr>
      </thead>
      <tbody>
        {models.length === 0 ? (
          <EmptyRow columns={5} />
        ) : (
          models.map((model, index) => {
            const amount = value(model);
            const hasBar = amount > 0 && peak > 0;
            // Unpriced cost has no share; its tokens still do.
            const part =
              mode === "tokens"
                ? share(model.tokens, totals.processed)
                : model.costUsd === null
                  ? null
                  : share(model.costUsd, totals.costUsd);
            return (
              <tr key={`${model.source}:${model.model}`}>
                <td className="usage-col-rank">{index + 1}</td>
                <td className="usage-col-name">
                  <span className={hasBar ? "usage-model-name" : "usage-model-name is-barless"}>
                    <ProviderGlyph source={model.source} size={14} />
                    {model.model}
                  </span>
                  {hasBar ? (
                    <div className={`usage-model-bar ${figure}`} aria-hidden="true">
                      <div
                        className="usage-model-bar-fill"
                        style={{ width: `${(amount / peak) * 100}%`, backgroundColor: providerColor(model.source) }}
                      />
                    </div>
                  ) : null}
                </td>
                <td className={`usage-col-num usage-col-strong ${figure}`}>
                  {model.costUsd === null ? <span className="usage-muted">Unpriced</span> : formatUsd(model.costUsd)}
                </td>
                <td className={`usage-col-num usage-col-share ${figure}`}>{part === null ? "" : formatPercent(part)}</td>
                <td className={`usage-col-num ${figure}`}>{formatTokens(model.tokens)}</td>
              </tr>
            );
          })
        )}
      </tbody>
    </table>
  );
}

interface DayRow {
  period: string;
  costs: Map<string, number>;
  costUsd: number;
  tokens: number;
}

function DayTable({
  data,
  periods,
  weekly,
  figure,
}: {
  data: UsageResponse;
  periods: readonly string[];
  weekly: boolean;
  figure: string;
}) {
  const [shown, setShown] = useState(DAY_PAGE);
  const series = weekly ? foldWeekly(data.series) : data.series;
  // Every provider in the response gets a column: a summary-only one (legacy usage outside the
  // hourly series) shows zeros rather than vanishing. Amounts still come from the series.
  const providers = [
    ...new Set([...data.providers.map((provider) => provider.source), ...series.map((point) => point.source)]),
  ].sort(compareProviders);

  const byPeriod = new Map<string, DayRow>();
  for (const period of periods) byPeriod.set(period, { period, costs: new Map(), costUsd: 0, tokens: 0 });
  for (const point of series) {
    const row = byPeriod.get(point.period);
    if (row === undefined) continue;
    row.costs.set(point.source, (row.costs.get(point.source) ?? 0) + point.costUsd);
    row.costUsd += point.costUsd;
    row.tokens += point.tokens;
  }
  const rows = [...periods].reverse().map((period) => byPeriod.get(period)!);

  const hourly = data.resolution === "hour";
  const unit = weekly ? "Week" : hourly ? "Hour" : "Day";
  const label = (period: string) =>
    hourly ? formatHourShort(period) : weekly ? `Week of ${formatDayShort(period)}` : formatDayShort(period);

  return (
    <>
      <div className="usage-table-scroll" role="region" aria-label="Usage breakdown by day" tabIndex={0}>
        <table className="usage-table usage-day-table">
          <thead>
            <tr>
              <th scope="col" className="usage-col-period">
                {unit}
              </th>
              {providers.map((provider) => (
                <th key={provider} scope="col" className="usage-col-num">
                  {providerLabel(provider)}
                </th>
              ))}
              <th scope="col" className="usage-col-num">
                Total
              </th>
              <th scope="col" className="usage-col-num">
                Tokens
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <EmptyRow columns={providers.length + 3} />
            ) : (
              rows.slice(0, shown).map((row) => (
                <tr key={row.period}>
                  <td className="usage-col-period">{label(row.period)}</td>
                  {providers.map((provider) => (
                    <td key={provider} className={`usage-col-num ${figure}`}>
                      {formatUsd(row.costs.get(provider) ?? 0)}
                    </td>
                  ))}
                  <td className={`usage-col-num usage-col-strong ${figure}`}>{formatUsd(row.costUsd)}</td>
                  <td className={`usage-col-num ${figure}`}>{formatTokens(row.tokens)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {rows.length > shown ? (
        <button type="button" className="button usage-show-more" onClick={() => setShown((n) => n + DAY_PAGE)}>
          Show more
        </button>
      ) : null}
    </>
  );
}

interface GroupRow {
  key: string;
  name: string;
  sessions: number;
  tokens: number;
  costUsd: number;
}

function GroupTable({
  data,
  mode,
  figure,
  kind,
}: {
  data: UsageResponse;
  mode: UsageMode;
  figure: string;
  kind: "project" | "device";
}) {
  const { totals } = data;
  const groups: GroupRow[] =
    kind === "project"
      ? data.projects.map((project) => ({
          key: project.projectPath,
          name: project.projectPath === "" ? "(unknown)" : project.projectPath,
          sessions: project.sessions,
          tokens: project.tokens,
          costUsd: project.costUsd,
        }))
      : data.devices.map((device) => ({
          key: device.deviceId,
          name: device.label,
          sessions: device.sessions,
          tokens: device.tokens,
          costUsd: device.costUsd,
        }));
  groups.sort(
    mode === "tokens"
      ? (a, b) => b.tokens - a.tokens || b.costUsd - a.costUsd
      : (a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens,
  );

  return (
    <table className="usage-table">
      <thead>
        <tr>
          <th scope="col" className="usage-col-name">
            {kind === "project" ? "Project" : "Device"}
          </th>
          <th scope="col" className="usage-col-num">
            Sessions
          </th>
          <th scope="col" className="usage-col-num">
            Cost
          </th>
          <th scope="col" className="usage-col-num usage-col-share">
            Share
          </th>
          <th scope="col" className="usage-col-num">
            Tokens
          </th>
        </tr>
      </thead>
      <tbody>
        {groups.length === 0 ? (
          <EmptyRow columns={5} />
        ) : (
          groups.map((group) => (
            <tr key={group.key}>
              <td className="usage-col-name usage-group-name">{group.name}</td>
              <td className={`usage-col-num ${figure}`}>{COUNT.format(group.sessions)}</td>
              <td className={`usage-col-num usage-col-strong ${figure}`}>{formatUsd(group.costUsd)}</td>
              <td className={`usage-col-num usage-col-share ${figure}`}>
                {formatPercent(
                  mode === "tokens" ? share(group.tokens, totals.processed) : share(group.costUsd, totals.costUsd),
                )}
              </td>
              <td className={`usage-col-num ${figure}`}>{formatTokens(group.tokens)}</td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}
