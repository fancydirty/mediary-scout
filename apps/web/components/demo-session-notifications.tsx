"use client";

import { CheckCircle2, PartyPopper } from "lucide-react";
import { isDemoModeClient } from "../lib/demo-mode";
import { demoSessionNotifications } from "../lib/demo-session";
import { useDemoAcquisitions } from "../lib/use-demo-session";
import { tmdbImageUrl } from "../lib/tmdb-image-url";

/**
 * Read-only demo: this session's acquisitions surfaced as 通知-feed cards (no DB
 * notification exists). Mounted in the notifications page's static shell (NOT
 * inside the streaming Suspense) so it hydrates AND so its `data-created-at`
 * cards are seen by NotificationsSeenMarker — which marks them NEW and advances
 * the last-seen watermark, exactly like real notifications. Renders nothing
 * outside demo or when empty.
 */
export function DemoSessionNotifications() {
  // Guard at the COMPONENT boundary, before any demo hooks: isDemoModeClient() is a
  // build-time constant, so in real builds the inner (hook-using) body never mounts
  // → zero hook/effect/render cost. (Conditional component, NOT conditional hook.)
  if (!isDemoModeClient()) {
    return null;
  }
  return <DemoSessionNotificationsInner />;
}

function DemoSessionNotificationsInner() {
  const items = demoSessionNotifications(useDemoAcquisitions());

  if (items.length === 0) {
    return null;
  }

  return (
    <section className="mb-7 flex flex-col gap-3" aria-label="本次演示通知">
      <header className="flex flex-wrap items-baseline justify-between gap-2 px-1">
        <span className="text-sm font-semibold text-[var(--m2-ink)]">本次浏览</span>
        <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">{items.length} 项演示获取</span>
      </header>
      <div className="flex flex-col gap-3">
        {items.map((item) => {
          const posterUrl = tmdbImageUrl(item.posterPath, "w342");
          const heading = item.year ? `${item.title} (${item.year})` : item.title;
          return (
            <article
              className="m2-card flex items-start gap-3.5 p-4 sm:gap-4 sm:p-5"
              data-created-at={item.createdAt}
              key={item.id}
            >
              {posterUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  className="h-[84px] w-[56px] shrink-0 rounded-xl border border-[var(--m2-rule-subtle)] object-cover"
                  src={posterUrl}
                  alt=""
                  loading="lazy"
                />
              ) : null}
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--m2-accent-ring)] bg-[var(--m2-ok-soft)] text-[var(--m2-accent-text)]">
                  <PartyPopper size={13} aria-hidden />
                </span>
                <strong className="min-w-0 break-words text-sm font-semibold text-[var(--m2-ink)]">
                  {heading}
                </strong>
                <span className="m2-badge m2-badge-ok text-[11px]">
                  <CheckCircle2 size={11} aria-hidden />
                  已入库
                </span>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
