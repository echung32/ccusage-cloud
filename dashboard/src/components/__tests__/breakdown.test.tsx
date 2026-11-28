import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { UsageResponse } from "@/lib/types";
import { Breakdown, type BreakdownProps } from "../usage/Breakdown";
import type { UsageBreakdown } from "../usage/useUsage";

function usage(overrides: Partial<UsageResponse> = {}): UsageResponse {
  return {
    resolution: "day",
    totals: {
      sessions: 876,
      processed: 10_000,
      input: 100,
      cacheRead: 9_000,
      cacheWrite: 400,
      output: 500,
      costUsd: 200,
      cacheSavingsUsd: 10,
      premiumUsd: 0,
      unpricedTokenShare: 0.1,
      costByType: { input: 50, cacheRead: 50, cacheWrite: 50, output: 50, other: 0 },
      costBySpeed: { standard: 200, fast: 0, ultrafast: 0 },
    },
    providers: [],
    series: [
      { period: "2026-11-26", source: "codex", tokens: 1_000, costUsd: 10 },
      { period: "2026-11-27", source: "claude", tokens: 2_000, costUsd: 40 },
      { period: "2026-11-27", source: "codex", tokens: 3_000, costUsd: 25.5 },
      { period: "2026-11-28", source: "claude", tokens: 4_000, costUsd: 124.5 },
    ],
    models: [
      { model: "gpt-6-astra", source: "codex", tokens: 6_000, costUsd: 50 },
      { model: "claude-opus-5-5", source: "claude", tokens: 3_000, costUsd: 100 },
      { model: "mystery-1", source: "pi", tokens: 1_000, costUsd: null },
    ],
    projects: [
      { projectPath: "/work/app", sessions: 4, tokens: 2_000, costUsd: 150 },
      { projectPath: "", sessions: 1, tokens: 8_000, costUsd: 50 },
    ],
    devices: [
      { deviceId: "d1", label: "laptop", sessions: 7, tokens: 9_000, costUsd: 120 },
      { deviceId: "d2", label: "desktop", sessions: 2, tokens: 1_000, costUsd: 80 },
    ],
    ...overrides,
  };
}

const PERIODS = ["2026-11-26", "2026-11-27", "2026-11-28"];

function Harness(props: Partial<BreakdownProps> & { initialTab?: UsageBreakdown }) {
  const [tab, setTab] = useState<UsageBreakdown>(props.initialTab ?? "model");
  return (
    <Breakdown
      data={usage()}
      periods={PERIODS}
      weekly={false}
      mode="cost"
      figure="usage-figure"
      tab={tab}
      onTabChange={setTab}
      {...props}
    />
  );
}

function bodyRows(): HTMLElement[] {
  return within(screen.getByRole("table")).getAllByRole("row").slice(1);
}

function cells(row: HTMLElement): string[] {
  return within(row).getAllByRole("cell").map((cell) => cell.textContent ?? "");
}

function headers(): string[] {
  return within(screen.getByRole("table"))
    .getAllByRole("columnheader")
    .map((header) => header.textContent ?? "");
}

describe("Breakdown", () => {
  it("offers Model, Day, Project and Device, and reports a tab change", async () => {
    const onTabChange = vi.fn();
    render(<Harness tab="model" onTabChange={onTabChange} />);
    const group = screen.getByRole("group", { name: "Usage breakdown" });
    expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Model",
      "Day",
      "Project",
      "Device",
    ]);
    expect(within(group).getByRole("button", { name: "Model" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(within(group).getByRole("button", { name: "Project" }));
    expect(onTabChange).toHaveBeenCalledWith("project");
  });

  it("ranks models by cost in Cost mode, with Unpriced for a null cost", () => {
    render(<Harness />);
    expect(headers()).toEqual(["#", "Model", "Cost", "Share", "Tokens"]);
    expect(bodyRows().map(cells)).toEqual([
      ["1", "claude-opus-5-5", "$100.00", "50.0%", "3K"],
      ["2", "gpt-6-astra", "$50.00", "25.0%", "6K"],
      ["3", "mystery-1", "Unpriced", "", "1K"],
    ]);
  });

  it("ranks models by tokens in Tokens mode, with token shares", () => {
    render(<Harness mode="tokens" />);
    expect(bodyRows().map(cells)).toEqual([
      ["1", "gpt-6-astra", "$50.00", "60.0%", "6K"],
      ["2", "claude-opus-5-5", "$100.00", "30.0%", "3K"],
      ["3", "mystery-1", "Unpriced", "10.0%", "1K"],
    ]);
  });

  it("scales each model bar to the top row, in the provider color", () => {
    render(<Harness />);
    const bars = bodyRows().map((row) => row.querySelector<HTMLElement>(".usage-model-bar-fill"));
    expect(bars[0]!.style.width).toBe("100%");
    expect(bars[0]!.style.backgroundColor).toBe("var(--provider-claude)");
    expect(bars[1]!.style.width).toBe("50%");
    // An unpriced model has no cost to scale in Cost mode.
    expect(bars[2]).toBeNull();
  });

  it("hides the Share column below 640px", () => {
    render(<Harness />);
    const share = screen.getByRole("columnheader", { name: "Share" });
    expect(share).toHaveClass("usage-col-share");
    for (const row of bodyRows()) expect(within(row).getAllByRole("cell")[3]).toHaveClass("usage-col-share");
  });

  it("lists days newest first, with a cost column per provider, then Total and Tokens", () => {
    render(<Harness initialTab="day" />);
    expect(headers()).toEqual(["Day", "Claude Code", "Codex", "Total", "Tokens"]);
    expect(bodyRows().map(cells)).toEqual([
      ["Nov 28", "$124.50", "$0.00", "$124.50", "4K"],
      ["Nov 27", "$40.00", "$25.50", "$65.50", "5K"],
      ["Nov 26", "$0.00", "$10.00", "$10.00", "1K"],
    ]);
  });

  it("uses the chart's weekly periods when the chart is weekly", () => {
    render(<Harness initialTab="day" weekly periods={["2026-11-16", "2026-11-23"]} />);
    expect(headers()[0]).toBe("Week");
    expect(bodyRows().map(cells)).toEqual([
      ["Week of Nov 23", "$164.50", "$35.50", "$200.00", "10K"],
      ["Week of Nov 16", "$0.00", "$0.00", "$0.00", "0"],
    ]);
  });

  it("labels hourly periods by hour", () => {
    render(
      <Harness
        initialTab="day"
        data={usage({
          resolution: "hour",
          series: [{ period: "2026-11-28T15", source: "claude", tokens: 10, costUsd: 1 }],
        })}
        periods={["2026-11-28T14", "2026-11-28T15"]}
      />,
    );
    expect(headers()).toEqual(["Hour", "Claude Code", "Total", "Tokens"]);
    expect(bodyRows()).toHaveLength(2);
  });

  it("keeps a column for a provider in the summary with no series points", () => {
    render(
      <Harness
        initialTab="day"
        data={usage({
          resolution: "hour",
          // A legacy source can appear in the summary while the hourly series has only new usage.
          providers: [
            { source: "claude-code", sessions: 2, tokens: 0, costUsd: 3 },
            { source: "claude", sessions: 1, tokens: 10, costUsd: 1 },
          ],
          series: [
            { period: "2026-11-28T15", source: "claude", tokens: 10, costUsd: 1 },
            { period: "2026-11-28T15", source: "codex", tokens: 5, costUsd: 0.5 },
          ],
        })}
        periods={["2026-11-28T15"]}
      />,
    );
    // claude in both, codex only in the series, claude-code only in the summary.
    expect(headers()).toEqual(["Hour", "Claude Code", "Codex", "claude-code", "Total", "Tokens"]);
    expect(cells(bodyRows()[0]!).slice(1)).toEqual(["$1.00", "$0.50", "$0.00", "$1.50", "15"]);
  });

  it("pages the Day table 60 rows at a time", async () => {
    const periods = Array.from({ length: 130 }, (_, index) =>
      new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10),
    );
    render(<Harness initialTab="day" periods={periods} />);
    expect(bodyRows()).toHaveLength(60);
    expect(cells(bodyRows()[0]!)[0]).toBe("May 10");
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(bodyRows()).toHaveLength(120);
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(bodyRows()).toHaveLength(130);
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("lists projects with sessions, cost, share and tokens, ranked by the active mode", () => {
    const { rerender } = render(<Harness tab="project" onTabChange={() => {}} />);
    expect(headers()).toEqual(["Project", "Sessions", "Cost", "Share", "Tokens"]);
    expect(bodyRows().map(cells)).toEqual([
      ["/work/app", "4", "$150.00", "75.0%", "2K"],
      ["(unknown)", "1", "$50.00", "25.0%", "8K"],
    ]);
    rerender(<Harness tab="project" onTabChange={() => {}} mode="tokens" />);
    expect(bodyRows().map(cells)).toEqual([
      ["(unknown)", "1", "$50.00", "80.0%", "8K"],
      ["/work/app", "4", "$150.00", "20.0%", "2K"],
    ]);
  });

  it("lists devices with sessions, cost, share and tokens", () => {
    render(<Harness tab="device" onTabChange={() => {}} />);
    expect(headers()).toEqual(["Device", "Sessions", "Cost", "Share", "Tokens"]);
    expect(bodyRows().map(cells)).toEqual([
      ["laptop", "7", "$120.00", "60.0%", "9K"],
      ["desktop", "2", "$80.00", "40.0%", "1K"],
    ]);
  });

  it("says when a tab has no rows", () => {
    render(<Harness data={usage({ models: [] })} />);
    expect(screen.getByText("No activity in this window.")).toBeInTheDocument();
  });
});
