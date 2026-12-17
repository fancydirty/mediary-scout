import { allowsTailnetMedia, tailnetPath } from "../../lib/tailnet-media";
import { Suspense } from "react";
import { headers } from "next/headers";
import { isRemoteRequest } from "../../lib/workflow-runtime";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { CueChatClient } from "../../components/cue/cue-chat-client";
import { getHasSpaceAttention } from "../../lib/cinema-library";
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
  const mediaHeaders = await headers();
  const allowProxyStreams = !isRemoteRequest(mediaHeaders) || allowsTailnetMedia(mediaHeaders);
  const [hasSpaceAttention, initialHistory] = await Promise.all([
    getHasSpaceAttention(storageId),
    loadCueHistoryData({ storageId, daily: true, allowProxyStreams, hideSourceControls: !!tailnetPath(mediaHeaders) }),
  ]);
  const initialNowIso = new Date().toISOString();
  return (
    <CinemaShell
      active="cue"
      storageId={storageId}
      hasSpaceAttention={hasSpaceAttention}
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
