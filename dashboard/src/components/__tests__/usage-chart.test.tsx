import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsageChart } from "../usage/UsageChart";

afterEach(() => vi.restoreAllMocks());

const PERIODS = ["2026-11-26", "2026-11-27", "2026-11-28"];
const SERIES = [
  { period: "2026-11-26", source: "codex", tokens: 100, costUsd: 1 },
  { period: "2026-11-27", source: "claude", tokens: 2_000, costUsd: 30 },
  { period: "2026-11-28", source: "claude", tokens: 1_000, costUsd: 10 },
  { period: "2026-11-28", source: "codex", tokens: 400, costUsd: 4 },
];

describe("UsageChart", () => {
  it("draws one area and one 2px non-scaling line per provider, largest total first", () => {
    const { container } = render(
      <UsageChart series={SERIES} periods={PERIODS} mode="cost" resolution="day" weekly={false} />,
    );
    const svg = container.querySelector("svg")!;
    expect(svg).toHaveAttribute("viewBox", "0 0 960 260");
    expect(svg).toHaveAttribute("preserveAspectRatio", "none");
    const areas = [...container.querySelectorAll("path[data-area]")];
    expect(areas.map((a) => a.getAttribute("data-area"))).toEqual(["claude", "codex"]);
    for (const area of areas) expect(area).toHaveAttribute("fill-opacity", "0.12");
    const lines = [...container.querySelectorAll("path[data-line]")];
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toHaveAttribute("stroke-width", "2");
      expect(line).toHaveAttribute("vector-effect", "non-scaling-stroke");
      expect(line.getAttribute("d")).toMatch(/^M0\.00,[\d.]+ C/);
    }
    // A zero-filled period sits on the baseline.
    expect(lines[1]!.getAttribute("d")).toContain("480.00,260.00");
  });

  it("titles the chart by resolution and mode", () => {
    const { rerender } = render(
      <UsageChart series={SERIES} periods={PERIODS} mode="cost" resolution="day" weekly={false} />,
    );
    expect(screen.getByRole("heading", { name: "Daily cost" })).toBeInTheDocument();
    rerender(<UsageChart series={SERIES} periods={PERIODS} mode="tokens" resolution="day" weekly={false} />);
    expect(screen.getByRole("heading", { name: "Daily processed tokens" })).toBeInTheDocument();
    rerender(<UsageChart series={[]} periods={["2026-11-28T09"]} mode="cost" resolution="hour" weekly={false} />);
    expect(screen.getByRole("heading", { name: "Hourly cost" })).toBeInTheDocument();
    rerender(<UsageChart series={SERIES} periods={["2026-11-23"]} mode="cost" resolution="day" weekly />);
    expect(screen.getByRole("heading", { name: "Weekly cost" })).toBeInTheDocument();
  });

  it("labels nice y ticks and the first, middle and last periods", () => {
    const { container } = render(
      <UsageChart series={SERIES} periods={PERIODS} mode="cost" resolution="day" weekly={false} />,
    );
    const ticks = [...container.querySelectorAll(".usage-chart-ytick")].map((t) => t.textContent);
    expect(ticks).toEqual(["0", "$10.00", "$20.00", "$30.00"]);
    const xs = [...container.querySelectorAll(".usage-chart-x span")].map((t) => t.textContent);
    expect(xs).toEqual(["Nov 26", "Nov 27", "Nov 28"]);
  });

  it("folds weekly points into Monday weeks", () => {
    const { container } = render(
      <UsageChart
        series={[
          { period: "2026-11-24", source: "claude", tokens: 1, costUsd: 2 },
          { period: "2026-11-25", source: "claude", tokens: 1, costUsd: 3 },
        ]}
        periods={["2026-11-16", "2026-11-23"]}
        mode="cost"
        resolution="day"
        weekly
      />,
    );
    const rows = within(container.querySelector(".sr-only table")!).getAllByRole("row");
    expect(rows[2]).toHaveTextContent("$5.00");
  });

  it("shows a crosshair and a tooltip with each provider and the total on hover", () => {
    const { container } = render(
      <UsageChart series={SERIES} periods={PERIODS} mode="cost" resolution="day" weekly={false} />,
    );
    const plot = container.querySelector<HTMLElement>(".usage-chart-plot")!;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 300, bottom: 224, width: 300, height: 224, x: 0, y: 0, toJSON: () => ({}),
    });
    fireEvent.mouseMove(plot, { clientX: 300, clientY: 20 });
    expect(container.querySelector("line[data-crosshair]")).toHaveAttribute("x1", "960");
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("Nov 28");
    expect(tooltip).toHaveTextContent("Claude Code$10.00");
    expect(tooltip).toHaveTextContent("Codex$4.00");
    expect(tooltip).toHaveTextContent("Total$14.00");
    fireEvent.mouseLeave(plot);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("does not re-render or rebuild the period key while the pointer stays in one period", () => {
    const periods = [...PERIODS];
    const join = vi.spyOn(periods, "join");
    const { container } = render(
      <UsageChart series={SERIES} periods={periods} mode="cost" resolution="day" weekly={false} />,
    );
    const plot = container.querySelector<HTMLElement>(".usage-chart-plot")!;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 300, bottom: 224, width: 300, height: 224, x: 0, y: 0, toJSON: () => ({}),
    });
    fireEvent.mouseMove(plot, { clientX: 290, clientY: 20 });
    const setProperty = vi.spyOn(plot.style, "setProperty");
    // Each move positions the tooltip itself (two properties); a re-render would add two more.
    fireEvent.mouseMove(plot, { clientX: 295, clientY: 30 });
    fireEvent.mouseMove(plot, { clientX: 299, clientY: 40 });
    expect(setProperty).toHaveBeenCalledTimes(4);
    expect(join).toHaveBeenCalledTimes(1);
    expect(container.querySelector("line[data-crosshair]")).toHaveAttribute("x1", "960");
  });

  it("drops the hover when the periods change under a still pointer", () => {
    const many = Array.from({ length: 90 }, (_, i) =>
      new Date(Date.UTC(2026, 7, 31 + i)).toISOString().slice(0, 10),
    );
    const { container, rerender } = render(
      <UsageChart series={SERIES} periods={many} mode="cost" resolution="day" weekly={false} />,
    );
    const plot = container.querySelector<HTMLElement>(".usage-chart-plot")!;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 300, bottom: 224, width: 300, height: 224, x: 0, y: 0, toJSON: () => ({}),
    });
    fireEvent.mouseMove(plot, { clientX: 299, clientY: 20 });
    expect(container.querySelector("line[data-crosshair]")).toBeInTheDocument();
    rerender(<UsageChart series={SERIES} periods={many.slice(-7)} mode="cost" resolution="day" weekly={false} />);
    expect(container.querySelector("line[data-crosshair]")).not.toBeInTheDocument();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    // Same periods in a new array keep the hover.
    fireEvent.mouseMove(plot, { clientX: 299, clientY: 20 });
    rerender(<UsageChart series={SERIES} periods={[...many.slice(-7)]} mode="cost" resolution="day" weekly={false} />);
    expect(container.querySelector("line[data-crosshair]")).toHaveAttribute("x1", "960");
  });
});
