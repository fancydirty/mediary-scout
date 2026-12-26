import { allowsTailnetMedia } from "../../lib/tailnet-media";
import { Suspense } from "react";
import { headers } from "next/headers";
import { getCurrentAccountId, getWorkflowRepository, isRemoteRequest } from "../../lib/workflow-runtime";
import { settingsDriveId } from "../../lib/settings-drive";
import { connection } from "next/server";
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
  const requested = params?.w?.trim();
  const accountId = requested ? await getCurrentAccountId() : undefined;
  const storages = requested && accountId ? await getWorkflowRepository().listConnectedStorages(accountId) : [];
  const matched = requested
    ? storages.find(d => d.id === requested || settingsDriveId(d.id, d.providerUid) === requested)
    : undefined;
  const storageId = matched?.id ?? (requested && !requested.startsWith("ref_") ? requested : undefined);
  const publicStorageRef = matched
    ? settingsDriveId(matched.id, matched.providerUid)
    : (requested && !requested.startsWith("ref_") ? requested : undefined);
  const mediaHeaders = await headers();
  const allowProxyStreams = !isRemoteRequest(mediaHeaders) || allowsTailnetMedia(mediaHeaders);
  const [hasSpaceAttention, initialHistory] = await Promise.all([
    getHasSpaceAttention(storageId),
    loadCueHistoryData({ storageId, daily: true, allowProxyStreams }),
  ]);
  const initialNowIso = new Date().toISOString();
  return (
    <CinemaShell
      active="cue"
      storageId={publicStorageRef}
      hasSpaceAttention={hasSpaceAttention}
    >
      <CueChatClient
        key={publicStorageRef ?? "default"}
        storageId={publicStorageRef}
        initialHistory={initialHistory}
        initialNowIso={initialNowIso}
      />
    </CinemaShell>
  );
}
