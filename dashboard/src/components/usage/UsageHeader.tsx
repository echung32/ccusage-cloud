import {
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type { RangeKey } from "@/lib/usageRange";
import { RANGE_KEYS, type UsageMode, type UsageState } from "./useUsage";
import { ProviderGlyph, providerLabel } from "./usageProviders";

const RANGE_LABELS: Record<RangeKey, string> = {
  "24h": "Past 24h",
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
  all: "All time",
};
const MODE_OPTIONS: { value: UsageMode; label: string; key: string }[] = [
  { value: "cost", label: "Cost", key: "c" },
  { value: "tokens", label: "Tokens", key: "t" },
];

const isMac =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform ?? "");

function rangeShortcut(index: number): string {
  return isMac ? `⌘⇧${index + 1}` : `Ctrl+Shift+${index + 1}`;
}

/** Shortcuts never fire while the viewer types or works a select. */
function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable)
  );
}

/** C / T switch the mode; Mod+Shift+1…5 switch the range. */
function useUsageShortcuts(setState: (patch: Partial<UsageState>) => void) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || isTyping(event.target)) {
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (mod && event.shiftKey && !event.altKey) {
        const digit = /^Digit([1-5])$/.exec(event.code)?.[1] ?? /^[1-5]$/.exec(event.key)?.[0];
        const range = digit === undefined ? undefined : RANGE_KEYS[Number(digit) - 1];
        if (range === undefined) return;
        event.preventDefault();
        setState({ range });
        return;
      }
      if (mod || event.altKey || event.shiftKey) return;
      const option = MODE_OPTIONS.find((candidate) => candidate.key === event.key.toLowerCase());
      if (option === undefined) return;
      event.preventDefault();
      setState({ mode: option.value });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setState]);
}

function ChevronDown() {
  return (
    <svg className="usage-chevron" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Check() {
  return (
    <svg className="usage-check" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="m3.5 8.5 3 3 6-7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? "usage-refresh-icon is-spinning" : "usage-refresh-icon"}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <path
        d="M13.5 8a5.5 5.5 0 0 1-9.9 3.3M2.5 8a5.5 5.5 0 0 1 9.9-3.3M12.5 2v2.7H9.8M3.5 14v-2.7h2.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface MenuOption {
  value: string;
  label: string;
  icon?: ReactNode;
}

/**
 * A breadcrumb dropdown of checkboxes. An empty selection means all; unchecking one item from
 * "all" selects every other item, and selecting every item (or none) collapses back to all.
 */
function CheckboxMenu({
  allLabel,
  noun,
  options,
  selected,
  onChange,
}: {
  allLabel: string;
  noun: string;
  options: readonly MenuOption[];
  selected: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** Set by Tab inside the menu; the menu closes once focus has left it. */
  const tabbingRef = useRef(false);
  const all = selected.length === 0;

  const items = () =>
    [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]') ?? [])];

  // Opening moves focus to the first choice.
  useEffect(() => {
    tabbingRef.current = false;
    if (open) items()[0]?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (target: EventTarget | null) =>
      !rootRef.current?.contains(target as Node);
    const onPointerDown = (event: PointerEvent) => {
      if (outside(event.target)) setOpen(false);
    };
    // Focus leaving the menu (Tab, or a click elsewhere) closes it.
    const onFocusIn = (event: FocusEvent) => {
      if (outside(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  /**
   * Tab in either direction closes the menu once focus has moved natively. Shift+Tab lands on
   * the trigger, inside the wrapper, so the focus-exit listener alone would leave it open.
   * Closing during keydown would remove the focused item before the browser moves focus.
   */
  const onMenuBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (!tabbingRef.current) return;
    if (menuRef.current?.contains(event.relatedTarget as Node | null)) return;
    tabbingRef.current = false;
    setOpen(false);
  };

  /** Arrow keys move between choices, wrapping; Home and End jump to the ends. */
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      tabbingRef.current = true;
      return;
    }
    const list = items();
    if (list.length === 0) return;
    const current = list.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (event.key === "ArrowDown") next = (current + 1) % list.length;
    else if (event.key === "ArrowUp") next = (current - 1 + list.length) % list.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = list.length - 1;
    else return;
    event.preventDefault();
    list[next]?.focus();
  };

  const toggle = (value: string) => {
    const current = all ? options.map((option) => option.value) : selected;
    const next = current.includes(value)
      ? current.filter((item) => item !== value)
      : [...current, value];
    const everything = options.every((option) => next.includes(option.value));
    onChange(everything ? [] : next);
  };

  const labelOf = (value: string) =>
    options.find((option) => option.value === value)?.label ?? value;
  const triggerLabel = all
    ? allLabel
    : selected.length === 1
      ? labelOf(selected[0]!)
      : `${selected.length} ${noun}`;

  return (
    <div className="usage-menu-root" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="usage-crumb-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          setOpen(true);
        }}
      >
        <span className="usage-crumb-text">{triggerLabel}</span>
        <ChevronDown />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="usage-menu"
          role="menu"
          aria-label={allLabel}
          onKeyDown={onMenuKeyDown}
          onBlur={onMenuBlur}
        >
          <button
            type="button"
            role="menuitemcheckbox"
            tabIndex={-1}
            aria-checked={all}
            className="usage-menu-item"
            onClick={() => onChange([])}
          >
            <span className="usage-menu-label">{allLabel}</span>
            {all ? <Check /> : null}
          </button>
          {options.length > 0 ? <div className="usage-menu-separator" role="separator" /> : null}
          {options.map((option) => {
            const checked = all || selected.includes(option.value);
            return (
              <button
                key={option.value}
                type="button"
                role="menuitemcheckbox"
                tabIndex={-1}
                aria-checked={checked}
                className="usage-menu-item"
                onClick={() => toggle(option.value)}
              >
                {option.icon}
                <span className="usage-menu-label">{option.label}</span>
                {checked ? <Check /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string; title: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="usage-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          title={option.title}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function CompactSelect<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <select
      className="usage-compact-select"
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as T)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export interface UsageHeaderProps {
  state: UsageState;
  setState: (patch: Partial<UsageState>) => void;
  devices: readonly { id: string; label: string }[];
  /** Source ids to offer in the providers menu. */
  providers: readonly string[];
  loading: boolean;
  onRefresh: () => void;
}

/** Breadcrumb with device and provider menus, then range, mode and refresh. */
export function UsageHeader({
  state,
  setState,
  devices,
  providers,
  loading,
  onRefresh,
}: UsageHeaderProps) {
  useUsageShortcuts(setState);

  const rangeOptions = RANGE_KEYS.map((key, index) => ({
    value: key,
    label: RANGE_LABELS[key],
    title: `${RANGE_LABELS[key]} (${rangeShortcut(index)})`,
  }));
  const modeOptions = MODE_OPTIONS.map((option) => ({
    value: option.value,
    label: option.label,
    title: `${option.label} (${option.key.toUpperCase()})`,
  }));
  const setRange = (range: RangeKey) => setState({ range });
  const setMode = (mode: UsageMode) => setState({ mode });

  return (
    <header className="usage-header">
      <nav className="usage-breadcrumb" aria-label="Usage breadcrumb">
        <ol>
          <li>
            <h1>Usage</h1>
          </li>
          <li className="usage-crumb-separator" aria-hidden="true">
            /
          </li>
          <li className="usage-crumb">
            <CheckboxMenu
              allLabel="All devices"
              noun="devices"
              options={devices.map((device) => ({ value: device.id, label: device.label }))}
              selected={state.devices}
              onChange={(next) => setState({ devices: next })}
            />
          </li>
          <li className="usage-crumb-separator" aria-hidden="true">
            /
          </li>
          <li className="usage-crumb">
            <CheckboxMenu
              allLabel="All providers"
              noun="providers"
              options={providers.map((source) => ({
                value: source,
                label: providerLabel(source),
                icon: <ProviderGlyph source={source} size={14} />,
              }))}
              selected={state.sources}
              onChange={(next) => setState({ sources: next })}
            />
          </li>
        </ol>
      </nav>

      <div className="usage-controls">
        <div className="usage-controls-wide">
          <Segmented label="Usage period" options={rangeOptions} value={state.range} onChange={setRange} />
          <Segmented label="Usage metric" options={modeOptions} value={state.mode} onChange={setMode} />
        </div>
        <div className="usage-controls-narrow">
          <CompactSelect label="Usage period" options={rangeOptions} value={state.range} onChange={setRange} />
          <CompactSelect label="Usage metric" options={modeOptions} value={state.mode} onChange={setMode} />
        </div>
        <button
          type="button"
          className="usage-icon-button"
          aria-label="Refresh"
          title="Refresh"
          aria-busy={loading}
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshIcon spinning={loading} />
        </button>
      </div>
    </header>
  );
}
