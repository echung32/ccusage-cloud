import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../AppShell";

// Newer Node versions shadow jsdom's Web Storage with an unconfigured global, so give the
// theme tests a plain in-memory Storage.
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

beforeEach(() => vi.stubGlobal("localStorage", memoryStorage()));
afterEach(() => vi.unstubAllGlobals());

describe("AppShell", () => {
  it("links to exactly Usage, Sessions and Settings", () => {
    render(
      <AppShell active="/">
        <p>Content</p>
      </AppShell>,
    );
    const nav = screen.getByRole("navigation", { name: "Main navigation" });
    const links = within(nav).getAllByRole("link");
    expect(links).toHaveLength(3);
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Usage", "/"],
      ["Sessions", "/sessions"],
      ["Settings", "/settings"],
    ]);
  });

  it("marks the active page and keeps the skip link to main", () => {
    render(
      <AppShell active="/sessions">
        <p>Content</p>
      </AppShell>,
    );
    expect(screen.getByRole("link", { name: "Sessions" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Usage" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(
      screen.getByRole("link", { name: "Skip to content" }),
    ).toHaveAttribute("href", "#main");
    expect(screen.getByRole("main")).toHaveAttribute("id", "main");
    expect(screen.getByRole("main")).toHaveTextContent("Content");
  });

  it("shows the brand outside the navigation, linking home", () => {
    render(
      <AppShell active="/settings">
        <p>Content</p>
      </AppShell>,
    );
    const nav = screen.getByRole("navigation");
    const brand = screen.getByRole("link", { name: /ccusage/ });
    expect(brand).toHaveAttribute("href", "/");
    expect(nav).not.toContainElement(brand);
  });

  it("switches and remembers the light/dark theme, and System clears the override", async () => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    render(
      <AppShell active="/">
        <p>Content</p>
      </AppShell>,
    );
    const group = screen.getByRole("group", { name: "Theme" });
    const system = within(group).getByRole("button", { name: "Use system theme" });
    const light = within(group).getByRole("button", { name: "Light theme" });
    const dark = within(group).getByRole("button", { name: "Dark theme" });
    expect(system).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(dark);
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(window.localStorage.getItem("ccusage-theme")).toBe("dark");
    expect(dark).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(light);
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
    expect(window.localStorage.getItem("ccusage-theme")).toBe("light");

    fireEvent.click(system);
    expect(document.documentElement).not.toHaveAttribute("data-theme");
    expect(window.localStorage.getItem("ccusage-theme")).toBeNull();
    expect(system).toHaveAttribute("aria-pressed", "true");
  });

  it("shows the saved theme as selected on load", () => {
    window.localStorage.setItem("ccusage-theme", "dark");
    render(
      <AppShell active="/">
        <p>Content</p>
      </AppShell>,
    );
    expect(screen.getByRole("button", { name: "Dark theme" })).toHaveAttribute("aria-pressed", "true");
    window.localStorage.clear();
  });

  it("I9 (R52): links the third-party notices from the footer", () => {
    render(
      <AppShell active="/">
        <p>Content</p>
      </AppShell>,
    );
    const footer = screen.getByRole("contentinfo");
    expect(within(footer).getByRole("link", { name: "Third-party notices" })).toHaveAttribute(
      "href",
      "/THIRD_PARTY_NOTICES.txt",
    );
  });
});
