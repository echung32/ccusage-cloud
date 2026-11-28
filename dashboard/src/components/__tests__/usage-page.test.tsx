import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageResponse } from "@/lib/types";
import { UsagePage } from "../usage/UsagePage";

const ME = {
  id: "u1",
  email: null,
  devices: [
    { id: "d1", label: "laptop", createdAt: 0, lastSeenAt: null, revokedAt: null },
    { id: "d2", label: "desktop", createdAt: 0, lastSeenAt: null, revokedAt: null },
  ],
};

function usage(overrides: Partial<UsageResponse> = {}): UsageResponse {
  return {
    resolution: "day",
    totals: {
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
    },
    providers: [
      { source: "claude", sessions: 165, tokens: 7_820_000_000, costUsd: 3281.69 },
      { source: "codex", sessions: 669, tokens: 1_910_000_000, costUsd: 2082.32 },
      { source: "pi", sessions: 6, tokens: 27_400_000, costUsd: 5.32 },
      { source: "opencode", sessions: 36, tokens: 1_940_000, costUsd: 0 },
    ],
    series: [
      { period: "2026-11-26", source: "claude", tokens: 4_000_000_000, costUsd: 1500 },
      { period: "2026-11-27", source: "claude", tokens: 3_820_000_000, costUsd: 1781.69 },
      { period: "2026-11-27", source: "codex", tokens: 1_910_000_000, costUsd: 2082.32 },
      { period: "2026-11-28", source: "pi", tokens: 27_400_000, costUsd: 5.32 },
      { period: "2026-11-28", source: "opencode", tokens: 1_940_000, costUsd: 0 },
    ],
    models: [],
    projects: [],
    devices: [],
    ...overrides,
  };
}

/** Routes `/api/me` and `/api/usage` to their own responses. */
function api(body: UsageResponse = usage()) {
  return vi.fn(async (url: string) =>
    url.startsWith("/api/me")
      ? new Response(JSON.stringify(ME), { status: 200 })
      : new Response(JSON.stringify(body), { status: 200 }),
  );
}

function usageCalls(f: ReturnType<typeof vi.fn>): URL[] {
  return f.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/usage"))
    .map((url) => new URL(url, "http://localhost"));
}

function hero(): HTMLElement {
  return document.querySelector<HTMLElement>(".usage-hero")!;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T12:00:00"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UsagePage", () => {
  it("renders the Usage heading inside the shell, with Usage active", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    expect(screen.getByRole("heading", { level: 1, name: "Usage" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Usage" })).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("requests all time by default: no from, with tzOffset", async () => {
    const f = api();
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(usageCalls(f)).toHaveLength(1));
    const params = usageCalls(f)[0]!.searchParams;
    expect(params.has("from")).toBe(false);
    expect(params.get("tzOffset")).toBe(String(-new Date().getTimezoneOffset()));
    expect(params.get("resolution")).toBe("day");
  });

  it("clicking 30 days puts range=30d in the URL and refetches with a from bound", async () => {
    const f = api();
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.click(screen.getByRole("button", { name: "30 days" }));
    expect(new URL(window.location.href).searchParams.get("range")).toBe("30d");
    expect(screen.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(usageCalls(f)).toHaveLength(2));
    expect(usageCalls(f)[1]!.searchParams.has("from")).toBe(true);
  });

  it("reads the range and mode from the URL", async () => {
    window.history.replaceState(null, "", "/?range=24h&mode=tokens");
    const f = api(usage({ resolution: "hour", series: [] }));
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("9.76B"));
    expect(usageCalls(f)[0]!.searchParams.get("resolution")).toBe("hour");
    expect(screen.getByRole("heading", { name: "Hourly processed tokens" })).toBeInTheDocument();
  });

  it("pressing t switches the hero to tokens and c back to cost", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.keyboard("t");
    expect(hero()).toHaveTextContent("9.76B");
    expect(new URL(window.location.href).searchParams.get("mode")).toBe("tokens");
    await userEvent.keyboard("c");
    expect(hero()).toHaveTextContent("$5,369.33");
  });

  it("ignores the shortcuts while typing in an input", async () => {
    vi.stubGlobal("fetch", api());
    render(
      <>
        <input aria-label="Scratch" />
        <UsagePage />
      </>,
    );
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.type(screen.getByLabelText("Scratch"), "t");
    expect(hero()).toHaveTextContent("$5,369.33");
  });

  it("Mod+Shift+3 switches to 30 days", async () => {
    const f = api();
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.keyboard("{Control>}{Shift>}3{/Shift}{/Control}");
    expect(new URL(window.location.href).searchParams.get("range")).toBe("30d");
    await waitFor(() => expect(usageCalls(f)).toHaveLength(2));
  });

  it("lists providers by the active metric with their share sub-lines", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByText("61.1% of cost · 7.82B tokens")).toBeInTheDocument());
    const rows = screen.getAllByTestId("usage-provider");
    expect(rows.map((row) => row.querySelector(".usage-provider-name")!.textContent)).toEqual([
      "Claude Code",
      "Codex",
      "Pi",
      "OpenCode",
    ]);
    expect(within(rows[0]!).getByText("165 sessions")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("$3,281.69")).toBeInTheDocument();
    await userEvent.keyboard("t");
    expect(within(rows[1]!).getByText("19.6% of tokens · $2,082.32")).toBeInTheDocument();
  });

  it("shows sessions and the API estimate note under the hero", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    await waitFor(() =>
      expect(document.querySelector(".usage-hero-meta")).toHaveTextContent("876 sessions · API estimate"),
    );
    await userEvent.click(screen.getByRole("button", { name: "About this estimate" }));
    expect(screen.getByText("Estimated at API list prices.")).toBeInTheDocument();
    expect(screen.queryByText(/unpriced models/)).not.toBeInTheDocument();
  });

  it("opens the estimate note on keyboard focus and closes it on Escape, even while hovered", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    const info = screen.getByRole("button", { name: "About this estimate" });
    act(() => info.focus());
    expect(screen.getByRole("tooltip")).toHaveTextContent("Estimated at API list prices.");
    expect(info).toHaveAttribute("aria-expanded", "true");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    act(() => info.blur());
    await userEvent.hover(info);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("shows the chart when only legacy daily points exist, with no provider summary", async () => {
    const body = usage({
      providers: [],
      series: [{ period: "2026-11-27", source: "claude-code", tokens: 500, costUsd: 2 }],
    });
    vi.stubGlobal("fetch", api(body));
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Daily cost" })).toBeInTheDocument());
    expect(screen.queryByText("No usage in this range")).not.toBeInTheDocument();
    expect(document.querySelectorAll("path[data-area]")).toHaveLength(1);
  });

  it("offers a provider seen only in the series (legacy daily usage) in the provider menu", async () => {
    const body = usage({
      providers: [{ source: "claude", sessions: 1, tokens: 10, costUsd: 1 }],
      series: [
        { period: "2026-11-27", source: "claude", tokens: 10, costUsd: 1 },
        { period: "2026-11-27", source: "gemini", tokens: 500, costUsd: 2 },
      ],
    });
    vi.stubGlobal("fetch", api(body));
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Daily cost" })).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: /All providers/ }));
    const items = screen.getAllByRole("menuitemcheckbox").map((item) => item.textContent);
    expect(items).toEqual(["All providers", "Claude Code", "gemini"]);
  });

  it("shows the empty state only when both providers and series are empty", async () => {
    vi.stubGlobal("fetch", api(usage({ providers: [], series: [] })));
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByText("No usage in this range")).toBeInTheDocument());
  });

  it("keeps a provider row that has sessions but no tokens or cost", async () => {
    const body = usage();
    body.providers.push({ source: "cursor", sessions: 3, tokens: 0, costUsd: 0 });
    vi.stubGlobal("fetch", api(body));
    render(<UsagePage />);
    await waitFor(() => expect(screen.getAllByTestId("usage-provider")).toHaveLength(5));
    const row = screen
      .getAllByTestId("usage-provider")
      .find((candidate) => candidate.querySelector(".usage-provider-name")!.textContent === "cursor")!;
    expect(within(row).getByText("3 sessions")).toBeInTheDocument();
    expect(within(row).getByText("0.0% of cost · 0 tokens")).toBeInTheDocument();
  });

  it("moves focus into a filter menu, navigates with arrows, and closes on Escape or Tab", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    const trigger = screen.getByRole("button", { name: /All devices/ });
    await userEvent.click(trigger);
    expect(screen.getByRole("menuitemcheckbox", { name: "All devices" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitemcheckbox", { name: "laptop" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(screen.getByRole("menuitemcheckbox", { name: "All devices" })).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(screen.getByRole("menuitemcheckbox", { name: "desktop" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitemcheckbox", { name: "All devices" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Shift+Tab lands back on the trigger: the menu closes, and ArrowDown re-enters it.
    act(() => trigger.focus());
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitemcheckbox", { name: "All devices" })).toHaveFocus();
    await userEvent.tab({ shift: true });
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitemcheckbox", { name: "All devices" })).toHaveFocus();
  });

  it("adds the unpriced note when some tokens are unpriced", async () => {
    const body = usage();
    body.totals.unpricedTokenShare = 0.123;
    vi.stubGlobal("fetch", api(body));
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.click(screen.getByRole("button", { name: "About this estimate" }));
    expect(screen.getByText("12.3% of tokens are from unpriced models.")).toBeInTheDocument();
  });

  it("draws one chart area per provider", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Daily cost" })).toBeInTheDocument());
    expect(document.querySelectorAll("path[data-area]")).toHaveLength(4);
  });

  it("titles a 400-day all-time chart 'Weekly cost'", async () => {
    const body = usage({
      series: [
        { period: "2025-10-25", source: "claude", tokens: 10, costUsd: 1 },
        { period: "2026-11-28", source: "claude", tokens: 10, costUsd: 1 },
      ],
    });
    vi.stubGlobal("fetch", api(body));
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Weekly cost" })).toBeInTheDocument());
  });

  it("filters by device from the checkbox menu", async () => {
    const f = api();
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.click(screen.getByRole("button", { name: /All devices/ }));
    expect(screen.getByRole("menuitemcheckbox", { name: "All devices" })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "desktop" }));
    expect(new URL(window.location.href).searchParams.getAll("device")).toEqual(["d1"]);
    await waitFor(() => expect(usageCalls(f)).toHaveLength(2));
    expect(usageCalls(f)[1]!.searchParams.getAll("device")).toEqual(["d1"]);
    expect(screen.getByRole("button", { name: /laptop/ })).toBeInTheDocument();
  });

  it("filters by provider from the providers present in the data", async () => {
    const f = api();
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.click(screen.getByRole("button", { name: /All providers/ }));
    const items = screen.getAllByRole("menuitemcheckbox").map((item) => item.textContent);
    expect(items).toEqual(["All providers", "Claude Code", "Codex", "Pi", "OpenCode"]);
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Claude Code" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "Claude Code" })).toHaveAttribute("aria-checked", "false");
    await waitFor(() => expect(usageCalls(f)).toHaveLength(2));
    expect(usageCalls(f)[1]!.searchParams.getAll("source")).toEqual(["codex", "opencode", "pi"]);
  });

  it("refetches when Refresh is clicked", async () => {
    const f = api();
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(usageCalls(f)).toHaveLength(2));
  });

  it("shows a retryable error when the usage request fails", async () => {
    let failures = 1;
    const f = vi.fn(async (url: string) => {
      if (url.startsWith("/api/me")) return new Response(JSON.stringify(ME), { status: 200 });
      if (failures-- > 0) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify(usage()), { status: 200 });
    });
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong"));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the Totals row with processed, cached, uncached, output and savings", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    const totals = await screen.findByRole("region", { name: "Totals" });
    const pairs = within(totals)
      .getAllByRole("term")
      .map((term) => [term.textContent, term.nextElementSibling?.textContent]);
    expect(pairs).toEqual([
      ["Processed tokens", "9.76B"],
      ["Cached input", "9.49B"],
      ["Uncached input", "76.5M"],
      ["Output", "42.1M"],
      ["Cache savings", "$45,164.70"],
    ]);
  });

  it("switches the share bars with the mode", async () => {
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    expect(await screen.findByRole("heading", { name: "Cost by type" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Cost by speed" })).toBeInTheDocument();
    await userEvent.keyboard("t");
    expect(screen.getByRole("heading", { name: "Tokens by type" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Cost by speed" })).not.toBeInTheDocument();
  });

  it("opens the Project tab from ?breakdown=project and keeps the tab in the URL", async () => {
    window.history.replaceState(null, "", "/?breakdown=project");
    vi.stubGlobal(
      "fetch",
      api(usage({ projects: [{ projectPath: "/work/app", sessions: 4, tokens: 2_000, costUsd: 150 }] })),
    );
    render(<UsagePage />);
    const group = await screen.findByRole("group", { name: "Usage breakdown" });
    expect(within(group).getByRole("button", { name: "Project" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("columnheader", { name: "Project" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "/work/app" })).toBeInTheDocument();
    await userEvent.click(within(group).getByRole("button", { name: "Day" }));
    expect(new URL(window.location.href).searchParams.get("breakdown")).toBe("day");
    const days = screen.getByRole("region", { name: "Usage breakdown by day" });
    expect(within(days).getByRole("columnheader", { name: "Day" })).toBeInTheDocument();
    await userEvent.click(within(group).getByRole("button", { name: "Model" }));
    expect(new URL(window.location.href).searchParams.has("breakdown")).toBe(false);
  });

  it("builds the Day table from the same periods as the chart", async () => {
    window.history.replaceState(null, "", "/?breakdown=day&range=7d");
    vi.stubGlobal("fetch", api());
    render(<UsagePage />);
    const table = await screen.findByRole("region", { name: "Usage breakdown by day" });
    const rows = within(table).getAllByRole("row").slice(1);
    // Seven zero-filled local days, newest first.
    expect(rows).toHaveLength(7);
    expect(within(rows[0]!).getAllByRole("cell")[0]).toHaveTextContent("Nov 28");
    expect(within(rows[6]!).getAllByRole("cell")[0]).toHaveTextContent("Nov 22");
  });

  it("sends an unauthenticated viewer to the gateway", async () => {
    const loc = { href: "https://ccusage.ethanchung.dev/" };
    vi.stubGlobal("location", loc as unknown as Location);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    render(<UsagePage />);
    await waitFor(() => expect(loc.href).toContain("https://auth.ethanchung.dev/authorize"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the denial, and stays put, when the gateway returns still unauthorized", async () => {
    const start = "https://ccusage.ethanchung.dev/?returned=1";
    const loc = { href: start };
    vi.stubGlobal("location", loc as unknown as Location);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Not authorized" })).toBeInTheDocument());
    expect(loc.href).toBe(start);
  });

  it("shows the denial, not a retry, when only the usage request returns 401 after the gateway", async () => {
    const start = "https://ccusage.ethanchung.dev/?returned=1";
    const loc = { href: start };
    vi.stubGlobal("location", loc as unknown as Location);
    const f = vi.fn(async (url: string) =>
      url.startsWith("/api/me")
        ? new Response(JSON.stringify(ME), { status: 200 })
        : new Response("{}", { status: 401 }),
    );
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Not authorized" })).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    expect(loc.href).toBe(start);
    // The account check succeeded; only usage was refused.
    expect(f.mock.calls.filter(([url]) => String(url).startsWith("/api/me"))).toHaveLength(1);
  });

  it("shows a retryable error when the account check fails", async () => {
    let meFailures = 1;
    const f = vi.fn(async (url: string) => {
      if (url.startsWith("/api/me") && meFailures-- > 0) return new Response("{}", { status: 500 });
      if (url.startsWith("/api/me")) return new Response(JSON.stringify(ME), { status: 200 });
      return new Response(JSON.stringify(usage()), { status: 200 });
    });
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("We couldn't check your account"),
    );
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(hero()).toHaveTextContent("$5,369.33"));
    // The usage renders while the account is still being checked; its devices only once it is known.
    await userEvent.click(screen.getByRole("button", { name: /All devices/ }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "laptop" })).toBeInTheDocument();
    expect(f.mock.calls.filter(([url]) => String(url).startsWith("/api/me"))).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
