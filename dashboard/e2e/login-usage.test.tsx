import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me, UsageResponse } from "@/lib/types";
import { LoginGate } from "../src/components/LoginGate";
import { UsagePage } from "../src/components/usage/UsagePage";

const canRun =
  typeof document !== "undefined" && process.env.CI_SKIP_E2E !== "1";

const ME: Me = {
  id: "gh|u1",
  email: null,
  devices: [
    {
      id: "d1",
      label: "laptop",
      createdAt: 0,
      lastSeenAt: null,
      revokedAt: null,
    },
  ],
};

const USAGE: UsageResponse = {
  resolution: "day",
  totals: {
    sessions: 7,
    processed: 3_450_000,
    input: 250_000,
    cacheRead: 3_000_000,
    cacheWrite: 120_000,
    output: 80_000,
    costUsd: 18,
    cacheSavingsUsd: 9.5,
    premiumUsd: 0,
    unpricedTokenShare: 0,
    costByType: { input: 2, cacheRead: 4, cacheWrite: 3, output: 9, other: 0 },
    costBySpeed: { standard: 18, fast: 0, ultrafast: 0 },
  },
  providers: [
    { source: "claude", sessions: 4, tokens: 2_400_000, costUsd: 12.34 },
    { source: "codex", sessions: 3, tokens: 1_050_000, costUsd: 5.66 },
  ],
  series: [
    { period: "2026-11-27", source: "claude", tokens: 2_400_000, costUsd: 12.34 },
    { period: "2026-11-27", source: "codex", tokens: 1_050_000, costUsd: 5.66 },
  ],
  models: [],
  projects: [],
  devices: [],
};

/** Routes `/api/me` and `/api/usage` to their responses; anything else is a 404. */
function api() {
  return vi.fn().mockImplementation((url: string) =>
    Promise.resolve(
      url.startsWith("/api/me")
        ? new Response(JSON.stringify(ME), { status: 200 })
        : url.startsWith("/api/usage")
          ? new Response(JSON.stringify(USAGE), { status: 200 })
          : new Response("{}", { status: 404 }),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.skipIf(!canRun)("e2e: login -> usage", () => {
  it("an authenticated viewer is redirected to the Usage page", async () => {
    const loc = {
      href: "https://ccusage.ethanchung.dev/login",
    } as unknown as Location;
    vi.stubGlobal("location", loc);
    vi.stubGlobal("fetch", api());

    render(<LoginGate />);
    await waitFor(() => expect(loc.href).toBe("/"));
  });

  it("the Usage page shows the hero total and each provider", async () => {
    window.history.replaceState(null, "", "/");
    const f = api();
    vi.stubGlobal("fetch", f);

    render(<UsagePage />);

    await waitFor(() =>
      expect(document.querySelector(".usage-hero")).toHaveTextContent("$18.00"),
    );
    expect(screen.getByText("7 sessions")).toBeInTheDocument();
    const providers = screen.getAllByTestId("usage-provider");
    expect(providers.map((p) => p.querySelector(".usage-provider-name")?.textContent)).toEqual([
      "Claude Code",
      "Codex",
    ]);
    const urls = f.mock.calls.map(([url]) => String(url));
    expect(urls.some((u) => u.startsWith("/api/me"))).toBe(true);
    expect(urls.some((u) => u.startsWith("/api/usage"))).toBe(true);
  });
});
