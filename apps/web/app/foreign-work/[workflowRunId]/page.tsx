import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { ArrowLeft, Film, TriangleAlert } from "lucide-react";
import { CinemaShell } from "../../../components/cinema-shell";
import { ForeignWorkImportForm } from "../../../components/foreign-work-import-form";
import { getForeignWorkReview, resolveGlobalWorkspace } from "../../../lib/workflow-runtime";

export default function ForeignWorkPage({
  params,
  searchParams,
}: {
  params: Promise<{ workflowRunId: string }>;
  searchParams?: Promise<{ w?: string | string[] }>;
}) {
  return (
    <Suspense
      fallback={
        <CinemaShell active="spaces">
          <div className="m2-container pt-8 pb-16">
            <div className="skeleton skeleton-heading" />
          </div>
        </CinemaShell>
      }
    >
      <ForeignWorkSurface params={params} searchParams={searchParams} />
    </Suspense>
  );
}

function safeDecodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function ForeignWorkSurface({
  params,
  searchParams,
}: {
  params: Promise<{ workflowRunId: string }>;
  searchParams: Promise<{ w?: string | string[] }> | undefined;
}) {
  await connection();
  const resolvedSearch = (await searchParams) ?? {};
  const rawW = resolvedSearch.w;
  const w = Array.isArray(rawW) ? rawW[0] : rawW;
  const workspace = await resolveGlobalWorkspace(w);
  const backHref = workspace.activeStorageId
    ? `/spaces?w=${encodeURIComponent(workspace.activeStorageId)}`
    : "/spaces";
  const { workflowRunId } = await params;
  const review = await getForeignWorkReview(safeDecodeParam(workflowRunId));

  return (
    <CinemaShell active="spaces" storageId={workspace.activeStorageId}>
      <div className="m2-container pt-8 pb-16">
        <Link
          className="mb-6 inline-flex items-center gap-2 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-4 py-2 text-xs font-medium text-[var(--m2-ink-2)] transition hover:border-[var(--m2-rule-strong)] hover:text-[var(--m2-ink)]"
          href={backHref}
        >
          <ArrowLeft size={14} aria-hidden />
          返回空间
        </Link>
        {!review || review.findings.length === 0 ? (
          <div className="quiet-state">
            <TriangleAlert size={24} aria-hidden />
            <strong>没有待处理的异作品文件</strong>
            <span>这次运行没有记录需要人工确认的文件。</span>
          </div>
        ) : (
          <section className="library-surface">
            <div className="section-heading library-heading">
              <div>
                <h1>疑似其他作品</h1>
                <p>{review.titleName} 的资源包携带了以下文件；确认名称后可单独入库为电影。</p>
              </div>
            </div>
            {review.findings.map((finding, index) => (
              <article className="panel" key={`${finding.stagingDirectoryId}_${index}`}>
                <div className="panel-header">
                  <div>
                    <h2 className="panel-title">
                      <Film size={16} aria-hidden style={{ verticalAlign: "-2px", marginRight: 8 }} />
                      隔离区 {finding.stagingDirectoryId}
                    </h2>
                    <p className="panel-note">{finding.files.length} 个文件，确认前不会被移动或删除</p>
                  </div>
                </div>
                <ul className="foreign-file-list">
                  {finding.files.map((file) => (
                    <li key={file.providerFileId}>
                      <code>{file.sourcePath}</code>
                    </li>
                  ))}
                </ul>
                <ForeignWorkImportForm
                  workflowRunId={review.workflowRunId}
                  storageId={review.connectedStorageId ?? workspace.connectedStorageId}
                  providerFileIds={finding.files.map((file) => file.providerFileId)}
                />
              </article>
            ))}
          </section>
        )}
      </div>
    </CinemaShell>
  );
}
