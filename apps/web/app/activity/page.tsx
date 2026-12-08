import { Suspense } from "react";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { ActivityFeed } from "../../components/activity-feed";
import { getHasSpaceAttention } from "../../lib/cinema-library";
import { resolveGlobalWorkspace } from "../../lib/workflow-runtime";

export default function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ w?: string }>;
}) {
  return (
    <Suspense fallback={<ActivityShell />}>
      <ActivitySurface searchParams={searchParams} />
    </Suspense>
  );
}

function ActivityShell() {
  return (
    <CinemaShell active="none">
      <div className="m2-container" aria-busy="true">
        <div className="mx-auto w-full max-w-[860px]">
          <div className="mb-6 h-12 w-56 animate-pulse rounded-xl bg-[var(--m2-paper-1)]" />
          <div className="flex flex-col gap-5">
            <div className="h-36 animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
            <div className="h-28 animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
          </div>
        </div>
      </div>
    </CinemaShell>
  );
}

async function ActivitySurface({ searchParams }: { searchParams: Promise<{ w?: string }> }) {
  await connection();
  const { w } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  const hasSpaceAttention = await getHasSpaceAttention(workspace.activeStorageId).catch(() => false);
  return (
    <CinemaShell
      active="none"
      storageId={workspace.activeStorageId}
      hasSpaceAttention={hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <div className="m2-container">
        <h1 className="m2-display mx-auto mt-0 mb-6 w-full max-w-[860px] text-2xl font-semibold text-[var(--m2-ink)]">
          后台获取队列
        </h1>
        <ActivityFeed storageId={workspace.activeStorageId} />
      </div>
    </CinemaShell>
  );
}
