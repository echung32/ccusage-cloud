// Theme preference: "system" follows prefers-color-scheme; "light"/"dark" force it.
// The choice is stored per browser and applied as <html data-theme="…">.
// Layouts run an inline copy of `applyStoredTheme` before paint (Dashboard.astro).

export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "ccusage-theme";

export function readTheme(): ThemePreference {
  try {
    const v = window.localStorage.getItem(THEME_STORAGE_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(theme: ThemePreference): void {
  const root = document.documentElement;
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
}

export function setTheme(theme: ThemePreference): void {
  try {
    if (theme === "system") window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage blocked (private mode etc.): the choice still applies to this page.
  }
  applyTheme(theme);
}
