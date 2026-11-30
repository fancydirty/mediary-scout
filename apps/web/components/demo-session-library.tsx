"use client";

import { Check, LoaderCircle } from "lucide-react";
import { isDemoModeClient } from "../lib/demo-mode";
import { demoInProgressLibraryCards } from "../lib/demo-session";
import { useDemoAcquisitions, useDemoInProgress } from "../lib/use-demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";

/**
 * Read-only demo: top sections reflecting THIS session's activity (client-only
 * sessionStorage — no DB, no server render). Mounted in the library's static
 * shell (NOT inside the streaming Suspense) so it actually hydrates. Shows
 * in-progress "获取中" placeholder cards (clock-driven, mirroring production's
 * InProgressCard) above the completed "本次演示获取" wall. Renders nothing outside
 * demo or when both are empty.
 */
export function DemoSessionLibrary() {
  // Guard at the COMPONENT boundary, before any demo hooks: isDemoModeClient() is a
  // build-time constant, so in real builds the inner (hook-using) body never mounts
  // → zero hook/effect/render cost. (Conditional component, NOT conditional hook.)
  if (!isDemoModeClient()) {
    return null;
  }
  return <DemoSessionLibraryInner />;
}

function DemoSessionLibraryInner() {
  const entries = useDemoAcquisitions();
  const acquiring = demoInProgressLibraryCards(useDemoInProgress());

  if (entries.length === 0 && acquiring.length === 0) {
    return null;
  }

  return (
    <div className="m2-container flex flex-col gap-8 pb-2">
      {acquiring.length > 0 ? (
        <section aria-label="获取中">
          <div className="mb-4 flex items-baseline gap-2.5">
            <h2 className="m2-display m-0 text-lg font-semibold text-[var(--m2-ink)]">获取中</h2>
            <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{acquiring.length}</span>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
            {acquiring.map((e) => {
              const posterSrc = tmdbImageUrl(e.posterPath, "w342");
              return (
                <div
                  className="flex flex-col gap-2 opacity-85"
                  aria-disabled
                  key={`ip_${e.type}_${e.tmdbId}`}
                  title="获取中，完成后可进入"
                >
                  <div className="relative aspect-[2/3] w-full overflow-hidden rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]">
                    {posterSrc ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={posterSrc} alt="" loading="lazy" className="h-full w-full object-cover" />
                    ) : (
                      <span className="flex h-full w-full items-center justify-center px-3 text-center text-sm font-medium text-[var(--m2-ink-3)]">
                        {e.title.slice(0, 4)}
                      </span>
                    )}
                    <span className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-[var(--m2-paper)]/70 text-xs font-medium text-[var(--m2-ink)] backdrop-blur-[2px]">
                      <LoaderCircle size={20} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden />
                      <span>获取中</span>
                    </span>
                  </div>
                  <div className="min-w-0">
                    <strong className="block truncate text-[13px] font-medium text-[var(--m2-ink)]">
                      {e.title}
                    </strong>
                    <span className="m2-tabular block text-xs text-[var(--m2-ink-3)]">
                      {e.year} · 正在获取
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {entries.length > 0 ? (
        <section aria-label="本次演示获取">
          <div className="mb-4 flex items-baseline gap-2.5">
            <h2 className="m2-display m-0 text-lg font-semibold text-[var(--m2-ink)]">本次演示获取</h2>
            <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{entries.length}</span>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
            {entries.map((e) => {
              const posterSrc = tmdbImageUrl(e.posterPath, "w342");
              return (
                <div
                  className="flex flex-col gap-2"
                  key={`${e.type}_${e.tmdbId}`}
                  title="本次演示获取（仅本次浏览）"
                >
                  <div className="relative aspect-[2/3] w-full overflow-hidden rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]">
                    {posterSrc ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={posterSrc} alt="" loading="lazy" className="h-full w-full object-cover" />
                    ) : (
                      <span className="flex h-full w-full items-center justify-center px-3 text-center text-sm font-medium text-[var(--m2-ink-3)]">
                        {e.title.slice(0, 4)}
                      </span>
                    )}
                    <span
                      className="absolute right-2.5 bottom-2.5 inline-flex h-6 w-6 items-center justify-center rounded-full bg-[var(--m2-accent)] text-[var(--m2-accent-ink)] shadow"
                      title="已获取"
                    >
                      <Check size={13} aria-hidden />
                    </span>
                  </div>
                  <div className="min-w-0">
                    <strong className="block truncate text-[13px] font-medium text-[var(--m2-ink)]">
                      {e.title}
                    </strong>
                    <span className="m2-tabular block text-xs text-[var(--m2-ink-3)]">
                      {e.year} · 已获取
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
