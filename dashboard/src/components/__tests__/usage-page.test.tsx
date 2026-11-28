import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsagePage } from "../usage/UsagePage";

afterEach(() => vi.restoreAllMocks());

// Placeholder until Task 11 builds the page.
describe("UsagePage (placeholder)", () => {
  it("renders a Usage heading inside the shell, with Usage active", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 200 })),
    );
    render(<UsagePage />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Usage" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Usage" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("sends an unauthenticated viewer to the gateway", async () => {
    const loc = { href: "https://ccusage.ethanchung.dev/" };
    vi.stubGlobal("location", loc as unknown as Location);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 401 })),
    );
    render(<UsagePage />);
    await waitFor(() =>
      expect(loc.href).toContain("https://auth.ethanchung.dev/authorize"),
    );
  });
});
