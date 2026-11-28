import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppShell } from "../AppShell";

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
