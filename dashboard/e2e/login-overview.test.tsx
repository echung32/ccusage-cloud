import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginGate } from "../src/components/LoginGate";

const canRun =
  typeof document !== "undefined" && process.env.CI_SKIP_E2E !== "1";

afterEach(() => vi.restoreAllMocks());

// Task 13 renames this file and extends it to assert the Usage hero.
describe.skipIf(!canRun)("e2e: login -> usage", () => {
  it("an authenticated viewer is redirected to the Usage page", async () => {
    const okMe = {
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
    const loc = {
      href: "https://ccusage.ethanchung.dev/login",
    } as unknown as Location;
    vi.stubGlobal("location", loc);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve(
          url.startsWith("/api/me")
            ? new Response(JSON.stringify(okMe), { status: 200 })
            : new Response("{}", { status: 404 }),
        ),
      ),
    );

    render(<LoginGate />);
    await waitFor(() => expect(loc.href).toBe("/"));
  });
});
