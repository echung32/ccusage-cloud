import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { UsageTotals } from "@/lib/types";
import { formatUsd } from "@/lib/usageFormat";
import { ShareBar, UsageShareBars } from "../usage/ShareBar";

function totals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return {
    sessions: 876,
    processed: 9_760_000_000,
    input: 76_500_000,
    cacheRead: 9_490_000_000,
    cacheWrite: 152_000_000,
    output: 42_100_000,
    costUsd: 5369.33,
    cacheSavingsUsd: 45164.7,
    premiumUsd: 479.55,
    unpricedTokenShare: 0,
    costByType: { input: 537.02, cacheRead: 2769.11, cacheWrite: 1049.42, output: 1013.78, other: 0 },
    costBySpeed: { standard: 4410.22, fast: 959.11, ultrafast: 0 },
    ...overrides,
  };
}

function legend(name: string): string[] {
  return within(screen.getByRole("list", { name }))
    .getAllByRole("listitem")
    .map((item) => item.textContent ?? "");
}

describe("ShareBar", () => {
  it("draws one segment per nonzero value, flexed by its share, titled with label, value and share", () => {
    const { container } = render(
      <ShareBar
        title="Split"
        format={formatUsd}
        segments={[
          { label: "Alpha", value: 3, shade: "red" },
          { label: "Empty", value: 0, shade: "green" },
          { label: "Beta", value: 1, shade: "blue" },
        ]}
      />,
    );
    const segments = [...container.querySelectorAll<HTMLElement>(".usage-share-segment")];
    expect(segments.map((segment) => segment.title)).toEqual([
      "Alpha · $3.00 · 75.0%",
      "Beta · $1.00 · 25.0%",
    ]);
    expect(segments[0]!.getAttribute("style")).toContain("flex: 0.75 1 0");
    expect(segments[1]!.getAttribute("style")).toContain("flex: 0.25 1 0");
    expect(segments[0]!.style.backgroundColor).toBe("red");
    expect(legend("Split")).toEqual(["Alpha $3.00, 75.0%", "Beta $1.00, 25.0%"]);
  });

  it("fills the whole track for a sub-dollar total: grow factors sum to 1", () => {
    const { container } = render(
      <ShareBar title="Split" format={formatUsd} segments={[{ label: "Only", value: 0.25, shade: "red" }]} />,
    );
    const segment = container.querySelector<HTMLElement>(".usage-share-segment")!;
    // A grow factor of 0.25 would leave three quarters of the track empty.
    expect(segment.getAttribute("style")).toContain("flex: 1 1 0");
    expect(segment.title).toBe("Only · $0.25 · 100.0%");
  });

  it("renders nothing when every value is zero", () => {
    const { container } = render(
      <ShareBar title="Split" format={formatUsd} segments={[{ label: "A", value: 0, shade: "red" }]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("UsageShareBars", () => {
  it("shows Tokens by type in Tokens mode", () => {
    render(<UsageShareBars totals={totals()} mode="tokens" />);
    expect(screen.getByRole("heading", { name: "Tokens by type" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Cost by type" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Cost by speed" })).not.toBeInTheDocument();
    expect(legend("Tokens by type").map((item) => item.split(", ")[0])).toEqual([
      "Input 76.5M",
      "Cache read 9.49B",
      "Cache write 152M",
      "Output 42.1M",
    ]);
  });

  it("shades types and speeds with ink mixes of the foreground", () => {
    const { container } = render(
      <UsageShareBars
        totals={totals({ costByType: { input: 1, cacheRead: 1, cacheWrite: 1, output: 1, other: 1 }, costBySpeed: { standard: 1, fast: 1, ultrafast: 1 } })}
        mode="cost"
      />,
    );
    const shades = [...container.querySelectorAll<HTMLElement>(".usage-share-segment")].map((segment) =>
      segment.getAttribute("style"),
    );
    const ink = (n: number) => `color-mix(in oklab, var(--fg) ${n}%, var(--bg))`;
    [60, 30, 72, 100, 44, 34, 66, 100].forEach((n, index) => {
      expect(shades[index]).toContain(ink(n));
    });
  });

  it("shows Cost by type and Cost by speed with the premium when fast or ultrafast cost exists", () => {
    render(<UsageShareBars totals={totals()} mode="cost" />);
    expect(screen.getByRole("heading", { name: "Cost by type" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Tokens by type" })).not.toBeInTheDocument();
    const speed = screen.getByRole("heading", { name: "Cost by speed" }).closest(".usage-share")!;
    expect(speed.querySelector(".usage-share-aside")).toHaveTextContent("Premium $479.55");
    expect(legend("Cost by speed").map((item) => item.split(", ")[0])).toEqual([
      "Standard $4,410.22",
      "Fast $959.11",
    ]);
  });

  it("shows Cost by speed for ultrafast cost alone", () => {
    render(
      <UsageShareBars totals={totals({ costBySpeed: { standard: 10, fast: 0, ultrafast: 2 } })} mode="cost" />,
    );
    expect(screen.getByRole("heading", { name: "Cost by speed" })).toBeInTheDocument();
  });

  it("leaves out Cost by speed when fast + ultrafast is 0", () => {
    render(
      <UsageShareBars totals={totals({ costBySpeed: { standard: 5369.33, fast: 0, ultrafast: 0 } })} mode="cost" />,
    );
    expect(screen.getByRole("heading", { name: "Cost by type" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Cost by speed" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Premium/)).not.toBeInTheDocument();
  });

  it("adds Other to Cost by type only at $0.005 or more", () => {
    const byType = { input: 537.02, cacheRead: 2769.11, cacheWrite: 1049.42, output: 1013.78 };
    const { unmount } = render(
      <UsageShareBars totals={totals({ costByType: { ...byType, other: 0.0049 } })} mode="cost" />,
    );
    expect(legend("Cost by type").map((item) => item.split(" $")[0])).toEqual([
      "Input",
      "Cache read",
      "Cache write",
      "Output",
    ]);
    unmount();
    render(<UsageShareBars totals={totals({ costByType: { ...byType, other: 0.005 } })} mode="cost" />);
    expect(legend("Cost by type").map((item) => item.split(" $")[0])).toEqual([
      "Input",
      "Cache read",
      "Cache write",
      "Output",
      "Other",
    ]);
  });

  it("shows cost-only legacy usage as Other in Cost mode, with no tokens", () => {
    render(
      <UsageShareBars
        totals={totals({
          processed: 0,
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          costUsd: 2,
          costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 2 },
          costBySpeed: { standard: 2, fast: 0, ultrafast: 0 },
        })}
        mode="cost"
      />,
    );
    expect(screen.getByRole("heading", { name: "Cost by type" })).toBeInTheDocument();
    expect(legend("Cost by type")).toEqual(["Other $2.00, 100.0%"]);
  });

  it("renders nothing without processed tokens", () => {
    const { container } = render(
      <UsageShareBars totals={totals({ processed: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })} mode="tokens" />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
