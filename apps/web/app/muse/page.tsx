import { Suspense } from "react";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { MuseChatClient } from "../../components/muse/muse-chat-client";
import { getCinemaLibraryData } from "../../lib/cinema-library";
import { loadMuseHistoryData } from "../../lib/muse/history-loader";

export default function MusePage({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string }>;
}) {
  return (
    <Suspense
      fallback={
        <CinemaShell active="muse">
          <div className="mx-auto max-w-[840px] px-[var(--m2-page-gutter)] py-8" aria-busy="true" />
        </CinemaShell>
      }
    >
      <MuseSurface searchParams={searchParams} />
    </Suspense>
  );
}

async function MuseSurface({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string }> | undefined;
}) {
  await connection();
  const params = searchParams ? await searchParams : undefined;
  const storageId = params?.w?.trim() || undefined;
  const [lib, initialHistory] = await Promise.all([
    getCinemaLibraryData(storageId),
    loadMuseHistoryData({ storageId }),
  ]);
  const initialNowIso = new Date().toISOString();
  return (
    <CinemaShell
      active="muse"
      storageId={storageId}
      libraryCount={lib.libraryCount}
      hasSpaceAttention={lib.hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <MuseChatClient
        key={storageId ?? "default"}
        storageId={storageId}
        initialHistory={initialHistory}
        initialNowIso={initialNowIso}
      />
    </CinemaShell>
  );
}
