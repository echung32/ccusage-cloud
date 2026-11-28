/**
 * How a usage source is shown: its name, color and glyph. `claude`, `codex`, `pi` and `opencode` are
 * what the reader emits; other legacy sources (`claude-code`, …) show their raw id.
 * Glyphs are simple marks, not trademark logos.
 */

const LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
};
const COLORS: Record<string, string> = {
  claude: "var(--provider-claude)",
  codex: "var(--provider-codex)",
  pi: "var(--provider-pi)",
  opencode: "var(--provider-opencode)",
};
/** Neutral grays for other legacy sources, picked by id so a source keeps its gray. */
const OTHER_COLORS = ["var(--provider-other)", "var(--provider-other-2)", "var(--provider-other-3)"];
/** Menu and legend order: the current sources first, then the rest alphabetically. */
const ORDER = ["claude", "codex", "pi", "opencode"];

export function providerLabel(source: string): string {
  return LABELS[source] ?? source;
}

export function providerColor(source: string): string {
  const known = COLORS[source];
  if (known !== undefined) return known;
  let hash = 0;
  for (const char of source) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return OTHER_COLORS[hash % OTHER_COLORS.length]!;
}

export function compareProviders(a: string, b: string): number {
  const rank = (source: string) => {
    const index = ORDER.indexOf(source);
    return index === -1 ? ORDER.length : index;
  };
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

const GLYPHS: Record<string, string> = {
  // An eight-ray asterisk.
  claude: "M8 2v12M2 8h12M3.76 3.76l8.48 8.48M12.24 3.76l-8.48 8.48",
  // A terminal prompt.
  codex: "M3 4.5 6.5 8 3 11.5M8.5 12h4.5",
  // π
  pi: "M2.5 4.5h11M6 4.5V13M10.5 4.5v6.75c0 1 .5 1.75 1.75 1.75",
  // Square brackets.
  opencode: "M6 2.5H3.5v11H6M10 2.5h2.5v11H10",
};

export function ProviderGlyph({ source, size = 16 }: { source: string; size?: number }) {
  const path = GLYPHS[source];
  return (
    <svg
      className="provider-glyph"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke={providerColor(source)}
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {path === undefined ? <circle cx="8" cy="8" r="4.5" /> : <path d={path} />}
    </svg>
  );
}

export function ProviderDot({ source }: { source: string }) {
  return (
    <span
      className="provider-dot"
      aria-hidden="true"
      style={{ backgroundColor: providerColor(source) }}
    />
  );
}
