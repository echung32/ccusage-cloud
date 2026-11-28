import type { ReactNode } from "react";
import { ThemeToggle } from "./ThemeToggle";

const NAV = [
  { href: "/", label: "Usage" },
  { href: "/sessions", label: "Sessions" },
  { href: "/settings", label: "Settings" },
];

export function AppShell({
  active,
  children,
}: {
  active: string;
  children: ReactNode;
}) {
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topnav">
        <a href="/" className="brand">
          <span className="brand-mark" aria-hidden="true">
            cc
          </span>
          ccusage
        </a>
        <nav aria-label="Main navigation">
          {NAV.map((item) => (
            <a
              key={item.href}
              href={item.href}
              aria-current={active === item.href ? "page" : undefined}
            >
              {item.label}
            </a>
          ))}
        </nav>
        <ThemeToggle />
      </header>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
      <footer className="footer">
        {/* Built from the repository's THIRD_PARTY_NOTICES.md (astro.config.mjs). */}
        <a href="/THIRD_PARTY_NOTICES.txt">Third-party notices</a>
      </footer>
    </div>
  );
}
