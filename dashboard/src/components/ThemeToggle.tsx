import { useEffect, useState } from "react";
import { readTheme, setTheme, type ThemePreference } from "@/lib/theme";

const OPTIONS: { value: ThemePreference; label: string; icon: string }[] = [
  { value: "system", label: "Use system theme", icon: "◐" },
  { value: "light", label: "Light theme", icon: "☀" },
  { value: "dark", label: "Dark theme", icon: "☾" },
];

export function ThemeToggle() {
  const [theme, setState] = useState<ThemePreference>("system");
  useEffect(() => setState(readTheme()), []);

  return (
    <div className="usage-segmented theme-toggle" role="group" aria-label="Theme">
      {OPTIONS.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-label={o.label}
          title={o.label}
          aria-pressed={theme === o.value}
          onClick={() => {
            setTheme(o.value);
            setState(o.value);
          }}
        >
          <span aria-hidden="true">{o.icon}</span>
        </button>
      ))}
    </div>
  );
}
