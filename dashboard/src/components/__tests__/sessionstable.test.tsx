import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionsTable } from "../SessionsTable";

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

describe("SessionsTable", () => {
  it("renders session rows with their tokens and cost", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.startsWith("/api/me"))
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "u1",
                email: "a@b.c",
                publicToGroup: false,
                devices: [],
              }),
              { status: 200 },
            ),
          );
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessions: [
                {
                  source: "claude-code",
                  sessionId: "abc",
                  deviceId: "d1",
                  legacy: false,
                  tokens: 100,
                  costUsd: 0.5,
                  firstActivity: null,
                  lastActivity: "2026-06-24T10:00:00Z",
                  modelsUsed: ["claude-opus-4-8"],
                  projectPath: "/p",
                },
              ],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }),
    );
    render(<SessionsTable />);
    await waitFor(() => expect(screen.getByText("abc")).toBeInTheDocument());
    // Tokens and cost come from the /api/sessions `tokens` and `costUsd` fields.
    expect(screen.getByText("100")).toBeInTheDocument();
    expect(screen.getByText("$0.50")).toBeInTheDocument();
  });

  it("tags legacy rows and names sources in the Sessions header", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              url.startsWith("/api/me")
                ? { id: "u1", email: null, devices: [] }
                : {
                    sessions: [
                      {
                        source: "claude",
                        sessionId: "new-1",
                        deviceId: "d1",
                        legacy: false,
                        tokens: 9_760_000,
                        costUsd: 1234.5,
                        firstActivity: null,
                        lastActivity: "2026-06-24T11:00:00Z",
                        modelsUsed: [],
                        projectPath: "/a",
                      },
                      {
                        source: "claude-code",
                        sessionId: "old-1",
                        deviceId: "d1",
                        legacy: true,
                        tokens: 5,
                        costUsd: 0,
                        firstActivity: null,
                        lastActivity: "2026-06-24T10:00:00Z",
                        modelsUsed: [],
                        projectPath: "/b",
                      },
                    ],
                    nextCursor: null,
                  },
            ),
            { status: 200 },
          ),
        ),
      ),
    );
    render(<SessionsTable />);
    expect(screen.getByRole("heading", { level: 1, name: "Sessions" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("old-1")).toBeInTheDocument());
    const legacyRow = screen.getByText("old-1").closest("tr")!;
    expect(within(legacyRow).getByText("legacy")).toHaveClass("tag");
    const newRow = screen.getByText("new-1").closest("tr")!;
    expect(within(newRow).queryByText("legacy")).not.toBeInTheDocument();
    expect(within(newRow).getByText("Claude Code")).toBeInTheDocument();
    expect(within(newRow).getByText("9.76M")).toBeInTheDocument();
    expect(within(newRow).getByText("$1,234.50")).toBeInTheDocument();
  });

  it("offers claude, codex and the sources in the data as Source options", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              url.startsWith("/api/me")
                ? { id: "u1", email: null, devices: [] }
                : {
                    sessions: [
                      {
                        source: "opencode",
                        sessionId: "s1",
                        deviceId: "d1",
                        legacy: true,
                        tokens: 1,
                        costUsd: 0,
                        firstActivity: null,
                        lastActivity: null,
                        modelsUsed: [],
                        projectPath: "",
                      },
                    ],
                    nextCursor: null,
                  },
            ),
            { status: 200 },
          ),
        ),
      ),
    );
    render(<SessionsTable />);
    await waitFor(() => expect(screen.getByText("s1")).toBeInTheDocument());
    const options = within(screen.getByLabelText("Source"))
      .getAllByRole("option")
      .map((option) => [option.getAttribute("value"), option.textContent]);
    expect(options).toEqual([
      ["", "All sources"],
      ["claude", "Claude Code"],
      ["codex", "Codex"],
      ["pi", "Pi"],
      ["opencode", "OpenCode"],
    ]);
  });

  it("loads personal sessions on a legacy group URL", async () => {
    window.history.replaceState({}, "", "/sessions?scope=group");
    const f = vi
      .fn()
      .mockImplementation((url: string) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              url.startsWith("/api/me")
                ? { devices: [] }
                : {
                    sessions: [
                      {
                        source: "cursor",
                        sessionId: "personal",
                        deviceId: "d1",
                        legacy: false,
                        tokens: 1,
                        costUsd: 0,
                        firstActivity: null,
                        lastActivity: null,
                        modelsUsed: [],
                        projectPath: "/mine",
                      },
                    ],
                    nextCursor: null,
                  },
            ),
            { status: 200 },
          ),
        ),
      );
    vi.stubGlobal("fetch", f);
    render(<SessionsTable />);
    await waitFor(() =>
      expect(screen.getByText("personal")).toBeInTheDocument(),
    );
    expect(f.mock.calls.some(([url]) => String(url).includes("scope="))).toBe(
      false,
    );
  });

  it("renders the property filter with accessible labels", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.startsWith("/api/me"))
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "u1",
                email: "a@b.c",
                publicToGroup: false,
                devices: [],
              }),
              { status: 200 },
            ),
          );
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessions: [
                {
                  source: "claude-code",
                  sessionId: "abc",
                  deviceId: "d1",
                  legacy: false,
                  tokens: 100,
                  costUsd: 0.5,
                  firstActivity: null,
                  lastActivity: "2026-06-24T10:00:00Z",
                  modelsUsed: ["claude-opus-4-8"],
                  projectPath: "/p",
                },
              ],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }),
    );
    render(<SessionsTable />);
    await waitFor(() => expect(screen.getByText("abc")).toBeInTheDocument());
    // i18nStrings.filteringAriaLabel is applied to the search input.
    expect(screen.getByLabelText("Find sessions")).toBeInTheDocument();
  });

  it("narrows visible rows using search", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.startsWith("/api/me"))
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "u1",
                email: "a@b.c",
                publicToGroup: false,
                devices: [],
              }),
              { status: 200 },
            ),
          );
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessions: [
                {
                  source: "claude-code",
                  sessionId: "s1",
                  deviceId: "d1",
                  legacy: false,
                  tokens: 100,
                  costUsd: 0.5,
                  firstActivity: null,
                  lastActivity: "2026-06-24T10:00:00Z",
                  modelsUsed: ["claude-opus-4-8"],
                  projectPath: "/p1",
                },
                {
                  source: "cursor",
                  sessionId: "s2",
                  deviceId: "d1",
                  legacy: false,
                  tokens: 200,
                  costUsd: 1.0,
                  firstActivity: null,
                  lastActivity: "2026-06-24T11:00:00Z",
                  modelsUsed: ["gpt-4"],
                  projectPath: "/p2",
                },
              ],
              nextCursor: null,
            }),
            { status: 200 },
          ),
        );
      }),
    );
    render(<SessionsTable />);
    // Both rows visible initially.
    await waitFor(() => expect(screen.getByText("s1")).toBeInTheDocument());
    expect(screen.getByText("s2")).toBeInTheDocument();

    // Type 'cursor' into the PropertyFilter input and select the free-text option.
    const filterInput = screen.getByLabelText("Find sessions");
    await userEvent.type(filterInput, "cursor");

    // After filtering, only the 'cursor' row should remain.
    await waitFor(() =>
      expect(screen.queryByText("s1")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("s2")).toBeInTheDocument();
  });

  it("keeps sibling rows distinct when source+sessionId match but projectPath differs", async () => {
    // Siblings arrive across a PAGINATION boundary: first page returns /repo with
    // nextCursor='c1'; loadMore returns /repo/.worktree with nextCursor=null.
    // This forces a state-update reconcile where Cloudscape re-keys rows via
    // trackBy — a stronger signal than initial mount.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url.startsWith("/api/me")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                id: "u1",
                email: "a@b.c",
                publicToGroup: false,
                devices: [],
              }),
              { status: 200 },
            ),
          );
        }
        // Branch on cursor query param to distinguish first vs loadMore sessions call.
        if (url.includes("cursor=c1")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                sessions: [
                  {
                    source: "claude-code",
                    sessionId: "shared-id",
                    deviceId: "d1",
                    legacy: false,
                    tokens: 200,
                    costUsd: 1.0,
                    firstActivity: null,
                    lastActivity: "2026-06-24T11:00:00Z",
                    modelsUsed: ["claude-opus-4-8"],
                    projectPath: "/repo/.worktree",
                  },
                ],
                nextCursor: null,
              }),
              { status: 200 },
            ),
          );
        }
        // First page: one row, non-null cursor so "Load more" footer appears.
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessions: [
                {
                  source: "claude-code",
                  sessionId: "shared-id",
                  deviceId: "d1",
                  legacy: false,
                  tokens: 100,
                  costUsd: 0.5,
                  firstActivity: null,
                  lastActivity: "2026-06-24T10:00:00Z",
                  modelsUsed: ["claude-opus-4-8"],
                  projectPath: "/repo",
                },
              ],
              nextCursor: "c1",
            }),
            { status: 200 },
          ),
        );
      }),
    );

    render(<SessionsTable />);

    // First page loaded: /repo visible, Load more button present.
    await waitFor(() => expect(screen.getByText("/repo")).toBeInTheDocument());
    const loadMoreBtn = screen.getByRole("button", { name: /load more/i });
    await userEvent.click(loadMoreBtn);

    // After loadMore reconcile: BOTH siblings must remain in the document.
    await waitFor(() =>
      expect(screen.getByText("/repo/.worktree")).toBeInTheDocument(),
    );
    expect(screen.getByText("/repo")).toBeInTheDocument();
  });
});
