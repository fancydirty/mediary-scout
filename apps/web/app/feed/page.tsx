import { Suspense } from "react";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { FeedClient } from "../../components/feed/feed-client";
import { NotificationsSeenMarker } from "../../components/notifications-seen-marker";
import { getFeedPageData } from "../../lib/feed/feed-server-data";

export default function FeedPage({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string }>;
}) {
  return (
    <Suspense fallback={<FeedShellFallback />}>
      <FeedSurface searchParams={searchParams} />
    </Suspense>
  );
}

function FeedShellFallback() {
  return (
    <CinemaShell active="feed">
      <div
        className="mx-auto w-full max-w-[1040px] px-[var(--m2-page-gutter)] pt-8 pb-20"
        aria-busy="true"
      >
        <div className="mb-5 h-7 w-36 animate-pulse rounded-lg bg-[var(--m2-paper-1)]" />
        <div className="mb-8 h-16 animate-pulse rounded-[18px] bg-[var(--m2-paper-1)]" />
        <div className="h-44 animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
      </div>
    </CinemaShell>
  );
}

async function FeedSurface({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string }> | undefined;
}) {
  await connection();
  const params = searchParams ? await searchParams : undefined;
  const rawW = params?.w?.trim() || undefined;
  const data = await getFeedPageData(rawW);

  return (
    <CinemaShell
      active="feed"
      storageId={data.storageId}
      libraryCount={data.libraryCount}
      hasSpaceAttention={data.hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <NotificationsSeenMarker />
      <FeedClient initialData={data} />
    </CinemaShell>
  );
}
