"use client";

import { useEffect, useState } from "react";

export type MediaryTheme = "spotify" | "obsidian";

const STORAGE_KEY = "mediary-theme";

export function applyMediaryTheme(theme: MediaryTheme): void {
  if (typeof document === "undefined") return;
  document.documentElement.setAttribute("data-theme", theme);
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // private browsing / blocked storage — ignore
  }
}

export function ThemeSwitcher() {
  const [theme, setTheme] = useState<MediaryTheme>("spotify");

  useEffect(() => {
    const readDomTheme = (): MediaryTheme =>
      document.documentElement.dataset.theme === "obsidian" ? "obsidian" : "spotify";
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      let next: MediaryTheme;
      if (saved === "obsidian" || saved === "spotify") {
        next = saved;
      } else {
        next = readDomTheme();
      }
      setTheme(next);
      document.documentElement.setAttribute("data-theme", next);
    } catch {
      setTheme(readDomTheme());
    }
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
        aria-pressed={theme === "spotify"}
        onClick={() => pick("spotify")}
        className={`h-[26px] whitespace-nowrap rounded-full px-3 text-xs font-medium transition-[background-color,color] duration-150 cursor-pointer ${
          theme === "spotify"
            ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
            : "text-[var(--m2-ink-3)] hover:text-[var(--m2-ink-2)]"
        }`}
      >
        Spotify 暗绿
      </button>
      <button
        type="button"
        aria-pressed={theme === "obsidian"}
        onClick={() => pick("obsidian")}
        className={`h-[26px] whitespace-nowrap rounded-full px-3 text-xs font-medium transition-[background-color,color] duration-150 cursor-pointer ${
          theme === "obsidian"
            ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
            : "text-[var(--m2-ink-3)] hover:text-[var(--m2-ink-2)]"
        }`}
      >
        暖黑曜石
      </button>
    </div>
  );
}
