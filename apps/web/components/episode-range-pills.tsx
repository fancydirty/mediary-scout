"use client";

import { useState } from "react";

export function EpisodeRangePills({
  ranges,
  tone,
  maxInline = 6,
}: {
  ranges: readonly string[];
  tone: "added" | "missing" | "quiet";
  maxInline?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  if (ranges.length === 0) return null;

  const hiddenCount = ranges.length - maxInline;
  const visible = expanded ? ranges : ranges.slice(0, maxInline);
  const added = tone === "added";
  const label = added ? "本次新增" : "仍缺集";
  const labelToneClass = tone === "quiet" ? "text-[var(--m2-ink-3)]" : added ? "text-[var(--m2-ok)]" : "text-[var(--m2-warn)]";
  const pillToneClass = tone === "quiet" ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]" : added
    ? "bg-[var(--m2-ok-soft)] text-[var(--m2-ok)]"
    : "bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]";

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className={`text-[11px] font-medium leading-none ${labelToneClass}`}>{label}</span>
      {visible.map((range) => (
        <span
          key={range}
          className={`m2-tabular inline-flex h-5 items-center rounded-md px-1.5 text-[11px] font-semibold leading-none ${pillToneClass}`}
        >
          {range}
        </span>
      ))}
      {hiddenCount > 0 ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? `收起${label}` : `+${hiddenCount} 段 · 展开${label}`}
          onClick={() => setExpanded((prev) => !prev)}
          className="m2-tabular inline-flex h-5 cursor-pointer items-center rounded-md bg-[var(--m2-paper-3)] px-1.5 text-[11px] font-medium leading-none text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-paper-active)] hover:text-[var(--m2-ink)]"
        >
          {expanded ? "收起" : `+${hiddenCount} 段`}
        </button>
      ) : null}
    </span>
  );
}
