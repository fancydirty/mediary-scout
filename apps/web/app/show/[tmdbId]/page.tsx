import { Suspense } from "react";
import { redirect } from "next/navigation";

/**
 * Legacy `/show/<tmdbId>` detail pages now redirect cleanly into the unified
 * Mediary 2.0 Cinema Library detail sheet (`/?open=<tmdbId>`), preserving valid
 * media type (`t`) and workspace (`w`) query hints.
 */
export default function ShowPage({
  params,
  searchParams,
}: {
  params: Promise<{ tmdbId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <Suspense fallback={<div className="min-h-dvh bg-[var(--m2-paper)]" />}>
      <RedirectToMediaSheet params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function RedirectToMediaSheet({
  params,
  searchParams,
}: {
  params: Promise<{ tmdbId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>> | undefined;
}): Promise<never> {
  const { tmdbId: rawId } = await params;
  const sp = (await searchParams) ?? {};
  const qs = new URLSearchParams();

  const trimmedId = rawId?.trim() ?? "";
  if (/^\d+$/.test(trimmedId)) {
    const parsedId = Number(trimmedId);
    if (Number.isSafeInteger(parsedId) && parsedId > 0) {
      qs.set("open", String(parsedId));
    }
  }

  const rawT = firstString(sp.t);
  if (rawT === "movie" || rawT === "tv" || rawT === "anime") {
    qs.set("t", rawT);
  }

  const rawW = firstString(sp.w)?.trim();
  if (rawW) {
    qs.set("w", rawW);
  }

  const suffix = qs.toString();
  redirect(suffix ? `/?${suffix}` : "/");
}

function firstString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
