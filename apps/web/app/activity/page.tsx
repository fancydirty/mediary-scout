import { Suspense } from "react";
import { CinemaShell } from "../../components/cinema-shell";
import { ActivityFeed } from "../../components/activity-feed";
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
      <div className="m2-container" aria-busy="true" />
    </CinemaShell>
  );
}

async function ActivitySurface({ searchParams }: { searchParams: Promise<{ w?: string }> }) {
  const { w } = await searchParams;
  const workspace = await resolveGlobalWorkspace(w);
  return (
    <CinemaShell active="none" storageId={workspace.activeStorageId}>
      <div className="m2-container">
        <div className="mb-6">
          <h1 className="m2-display m-0 mb-1 text-2xl font-semibold text-[var(--m2-ink)]">后台获取队列</h1>
          <p className="m-0 text-sm text-[var(--m2-ink-2)]">平时可直接在右上角任务胶囊查看，这里保留完整队列与历史操作。</p>
        </div>
        <ActivityFeed storageId={workspace.activeStorageId} />
      </div>
    </CinemaShell>
  );
}
