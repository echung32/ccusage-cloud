import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UsagePage } from "../usage/UsagePage";

afterEach(() => vi.restoreAllMocks());

const ME = JSON.stringify({ id: "u1", email: null, devices: [] });

// Placeholder until Task 11 builds the page.
describe("UsagePage (placeholder)", () => {
  it("renders a Usage heading inside the shell, with Usage active", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(ME, { status: 200 })),
    );
    render(<UsagePage />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Usage" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Usage" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the denial, and stays put, when the gateway returns still unauthorized", async () => {
    const start = "https://ccusage.ethanchung.dev/?returned=1";
    const loc = { href: start };
    vi.stubGlobal("location", loc as unknown as Location);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 401 })),
    );
    render(<UsagePage />);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Not authorized" }),
      ).toBeInTheDocument(),
    );
    expect(loc.href).toBe(start);
  });

  it("shows a retryable error for other failures", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 500 }))
      .mockResolvedValue(new Response(ME, { status: 200 }));
    vi.stubGlobal("fetch", f);
    render(<UsagePage />);
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Something went wrong",
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    expect(f).toHaveBeenCalledTimes(2);
  });
});
