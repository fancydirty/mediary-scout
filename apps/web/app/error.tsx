"use client";

import { useEffect } from "react";
import { Home, RotateCcw, TriangleAlert } from "lucide-react";
import { Button } from "../components/ui/button";
import { tryReloadOnceForStaleBuild } from "../lib/stale-build-error";

/** Root error boundary. Handles stale-deployment chunk/action mismatches with
 *  a single sessionStorage-guarded full reload, and renders honest recovery UI
 *  without blaming proxy settings for arbitrary render crashes. */
export default function AppError({
  error,
}: {
  error: Error & { digest?: string };
  reset?: () => void;
}) {
  useEffect(() => {
    tryReloadOnceForStaleBuild(error);
  }, [error]);

  const handleReload = () => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-[var(--m2-paper)] px-5 py-12">
      <div
        className="m2-card flex w-full max-w-[440px] flex-col items-center p-6 text-center sm:p-8 shadow-[var(--m2-shadow-overlay)]"
        role="alert"
      >
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]">
          <TriangleAlert size={22} aria-hidden />
        </div>
        <h1 className="m2-display m-0 mb-2 text-xl font-semibold text-[var(--m2-ink)]">
          页面暂时加载失败
        </h1>
        <p className="m-0 mb-6 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
          页面加载遇到问题，请刷新重试或返回片库。
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          <Button variant="primary" size="sm" type="button" onClick={handleReload}>
            <RotateCcw size={14} aria-hidden />
            刷新重试
          </Button>
          <a
            href="/"
            className="inline-flex h-9 items-center justify-center gap-2 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] px-4 text-xs font-semibold text-[var(--m2-ink)] no-underline transition hover:border-[var(--m2-rule-strong)] hover:bg-[var(--m2-paper-3)]"
          >
            <Home size={14} aria-hidden />
            返回片库
          </a>
        </div>
        {error.digest ? (
          <p className="mt-5 mb-0 rounded-lg bg-[var(--m2-paper-2)] px-2.5 py-1 font-mono text-[11px] text-[var(--m2-ink-3)]">
            digest: {error.digest}
          </p>
        ) : null}
      </div>
    </main>
  );
}
