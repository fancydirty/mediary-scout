"use client";

import { useEffect, useState } from "react";

export type MediaryTheme = "spotify" | "obsidian";

const STORAGE_KEY = "mediary-theme";
const THEME_CHANGE_EVENT = "mediary-theme-change";

function parseTheme(value: string | null | undefined): MediaryTheme | null {
  if (value === "obsidian" || value === "spotify") return value;
  return null;
}

export function applyMediaryTheme(theme: MediaryTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", theme);
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // private browsing / blocked storage — ignore
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<MediaryTheme>(THEME_CHANGE_EVENT, { detail: theme }));
  }
}

export function ThemeSwitcher() {
  const [theme, setTheme] = useState<MediaryTheme>("spotify");

  useEffect(() => {
    const readDomTheme = (): MediaryTheme =>
      parseTheme(document.documentElement.getAttribute("data-theme")) ?? "spotify";

    const syncInitial = () => {
      try {
        const saved = parseTheme(window.localStorage.getItem(STORAGE_KEY));
        const next = saved ?? readDomTheme();
        setTheme(next);
        document.documentElement.setAttribute("data-theme", next);
      } catch {
        const next = readDomTheme();
        setTheme(next);
        document.documentElement.setAttribute("data-theme", next);
      }
    };

    syncInitial();

    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      const next = parseTheme(e.newValue) ?? "spotify";
      setTheme(next);
      document.documentElement.setAttribute("data-theme", next);
    };

    const onCustomThemeChange = (e: Event) => {
      const next = parseTheme((e as CustomEvent<string>).detail);
      if (next) setTheme(next);
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener(THEME_CHANGE_EVENT, onCustomThemeChange);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(THEME_CHANGE_EVENT, onCustomThemeChange);
    };
  }, []);

  const pick = (next: MediaryTheme) => {
    setTheme(next);
    applyMediaryTheme(next);
  };

  return (
    <div
      className="inline-flex items-center gap-[2px] rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] p-[3px]"
      role="group"
      aria-label="切换配色主题"
    >
      <button
        type="button"
        data-theme-option="spotify"
        aria-pressed={theme === "spotify"}
        onClick={() => pick("spotify")}
        className={`inline-flex h-[26px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-medium transition-[background-color,color] duration-150 ${
          theme === "spotify"
            ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
            : "text-[var(--m2-ink-3)] hover:text-[var(--m2-ink-2)]"
        }`}
      >
        {theme === "spotify" ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-accent)]" aria-hidden="true" />
        ) : null}
        <span>翡翠暗绿</span>
      </button>
      <button
        type="button"
        data-theme-option="obsidian"
        aria-pressed={theme === "obsidian"}
        onClick={() => pick("obsidian")}
        className={`inline-flex h-[26px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-medium transition-[background-color,color] duration-150 ${
          theme === "obsidian"
            ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
            : "text-[var(--m2-ink-3)] hover:text-[var(--m2-ink-2)]"
        }`}
      >
        {theme === "obsidian" ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--m2-accent)]" aria-hidden="true" />
        ) : null}
        <span>暖黑曜石</span>
      </button>
    </div>
  );
}
