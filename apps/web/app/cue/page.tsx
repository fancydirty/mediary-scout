import { Suspense } from "react";
import { headers } from "next/headers";
import { isRemoteRequest } from "../../lib/workflow-runtime";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { CueChatClient } from "../../components/cue/cue-chat-client";
import { getCinemaLibraryData } from "../../lib/cinema-library";
import { loadCueHistoryData } from "../../lib/cue/history-loader";

export default function CuePage({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string }>;
}) {
  return (
    <Suspense
      fallback={
        <CinemaShell active="cue">
          <div className="mx-auto max-w-[840px] px-[var(--m2-page-gutter)] py-8" aria-busy="true" />
        </CinemaShell>
      }
    >
      <CueSurface searchParams={searchParams} />
    </Suspense>
  );
}

async function CueSurface({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string }> | undefined;
}) {
  await connection();
  const params = searchParams ? await searchParams : undefined;
  const storageId = params?.w?.trim() || undefined;
  const allowProxyStreams = !isRemoteRequest(await headers());
  const [lib, initialHistory] = await Promise.all([
    getCinemaLibraryData(storageId),
    loadCueHistoryData({ storageId, daily: true, allowProxyStreams }),
  ]);
  const initialNowIso = new Date().toISOString();
  return (
    <CinemaShell
      active="cue"
      storageId={storageId}
      libraryCount={lib.libraryCount}
      hasSpaceAttention={lib.hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <CueChatClient
        key={storageId ?? "default"}
        storageId={storageId}
        initialHistory={initialHistory}
        initialNowIso={initialNowIso}
      />
    </CinemaShell>
  );
}
