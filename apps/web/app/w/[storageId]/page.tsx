import { Suspense } from "react";
import { redirect } from "next/navigation";

/**
 * Legacy `/w/<storageId>` workspace URLs now redirect to the unified library (`/`),
 * stripping legacy `w` while preserving query parameters (`open`, `t`, `q`, `type`, `state`, `sort`).
 */
export default function WorkspaceHomePage({
  searchParams,
}: {
  params: Promise<{ storageId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <Suspense fallback={<div className="min-h-dvh bg-[var(--m2-paper)]" />}>
      <RedirectToUnifiedHome searchParams={searchParams} />
    </Suspense>
  );
}

async function RedirectToUnifiedHome({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>> | undefined;
}): Promise<never> {
  const sp = (await searchParams) ?? {};
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    if (k === "w") continue;
    if (typeof v === "string") {
      qs.set(k, v);
    } else if (Array.isArray(v)) {
      for (const item of v) qs.append(k, item);
    }
  }
  const suffix = qs.toString();
  redirect(suffix ? `/?${suffix}` : "/");
}
