import { mdiMonitor, mdiWeatherNight, mdiWeatherSunny } from "@mdi/js";
import { Icon } from "@mdi/react";
import type { ThemePreference } from "../../hooks/useTheme.js";
import { t as i18nT } from "../../lib/i18n/i18n.js";
import { useThemeContext } from "./ThemeProvider.js";

const options: Array<{ value: ThemePreference; icon: string; key: string; fallback: string }> = [
  { value: "light", icon: mdiWeatherSunny, key: "common.themeLight", fallback: "Light" },
  { value: "system", icon: mdiMonitor, key: "common.themeSystem", fallback: "System" },
  { value: "dark", icon: mdiWeatherNight, key: "common.themeDark", fallback: "Dark" },
];

/**
 * Light / System / Dark control. The default (icon + visible label, 36 px)
 * variant is the one mounted inside the ThemePicker dropdown. `compact` is the
 * old sidebar-footer variant: three icon-only buttons at the footer icon scale,
 * so the footer does not grow a giant segmented control next to 28 px icons.
 */
export function ThemeToggle({ compact = false }: { compact?: boolean }) {
  const { preference, setPreference } = useThemeContext();

  if (compact) {
    return (
      <div
        className="flex items-center rounded border border-[var(--border-primary)]"
        data-testid="theme-toggle"
      >
        {options.map((opt) => {
          const label = i18nT(opt.key, undefined, opt.fallback);
          const active = preference === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => setPreference(opt.value)}
              className={`focus-ring p-0.5 ${
                active
                  ? "text-[var(--accent-text)] bg-[var(--bg-tertiary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
              }`}
              title={label}
              aria-label={label}
              aria-pressed={active}
              data-testid={`theme-${opt.value}`}
            >
              <Icon path={opt.icon} size={0.5} />
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div
      className="grid grid-cols-3 gap-0.5 rounded-md border border-[var(--border-primary)] bg-[var(--bg-primary)] p-0.5"
      data-testid="theme-toggle"
    >
      {options.map((opt) => {
        const label = i18nT(opt.key, undefined, opt.fallback);
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => setPreference(opt.value)}
            className="focus-ring inline-flex min-h-9 min-w-0 items-center justify-center gap-1.5 rounded border border-transparent px-1 text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] aria-pressed:border-[var(--accent)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--text-primary)] max-sm:min-h-11"
            title={label}
            aria-pressed={preference === opt.value}
            data-testid={`theme-${opt.value}`}
          >
            <Icon path={opt.icon} size={0.6} className="shrink-0" />
            <span className="min-w-0 truncate">{label}</span>
          </button>
        );
      })}
    </div>
  );
}
