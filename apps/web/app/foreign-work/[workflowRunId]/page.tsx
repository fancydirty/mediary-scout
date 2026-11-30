import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { ArrowLeft, Film, Home, TriangleAlert } from "lucide-react";
import { AccountIdentityLoader } from "../../../components/account-identity-loader";
import { CinemaShell } from "../../../components/cinema-shell";
import { ForeignWorkImportForm } from "../../../components/foreign-work-import-form";
import { getHasSpaceAttention } from "../../../lib/cinema-library";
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
          <div className="m2-container pt-8 pb-16" aria-busy="true">
            <div className="mx-auto w-full max-w-[820px]">
              <div className="mb-6 h-9 w-28 animate-pulse rounded-full bg-[var(--m2-paper-1)]" />
              <div className="h-44 animate-pulse rounded-[20px] bg-[var(--m2-paper-1)]" />
            </div>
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
  const libraryHref = "/";
  const backHref = workspace.activeStorageId
    ? `/spaces?space=health&w=${encodeURIComponent(workspace.activeStorageId)}`
    : "/spaces?space=health";
  const { workflowRunId } = await params;
  const [review, hasSpaceAttention] = await Promise.all([
    getForeignWorkReview(safeDecodeParam(workflowRunId)).catch(() => null),
    getHasSpaceAttention(workspace.activeStorageId).catch(() => false),
  ]);

  return (
    <CinemaShell
      active="spaces"
      storageId={workspace.activeStorageId}
      hasSpaceAttention={hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <div className="m2-container pt-8 pb-16">
        <div className="mx-auto mb-6 flex w-full max-w-[820px] flex-wrap items-center gap-2.5">
          <Link
            className="inline-flex h-9 items-center gap-2 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-4 text-xs font-medium text-[var(--m2-ink-2)] no-underline transition hover:border-[var(--m2-rule-strong)] hover:text-[var(--m2-ink)]"
            href={backHref}
          >
            <ArrowLeft size={14} aria-hidden />
            返回片源巡检
          </Link>
          <Link
            className="inline-flex h-9 items-center gap-2 rounded-full border border-[var(--m2-rule-subtle)] bg-transparent px-3.5 text-xs font-medium text-[var(--m2-ink-3)] no-underline transition hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
            href={libraryHref}
          >
            <Home size={13} aria-hidden />
            返回片库
          </Link>
        </div>

        {!review || review.findings.length === 0 ? (
          <div className="m2-card mx-auto flex w-full max-w-[820px] flex-col items-center py-14 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
              <TriangleAlert size={20} aria-hidden />
            </div>
            <h1 className="m2-display m-0 mb-2 text-lg font-semibold text-[var(--m2-ink)]">
              没有待处理的异作品文件
            </h1>
            <p className="m-0 mb-6 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
              这条记录已处理完成，或没有发现需要人工确认的非目标影视文件。
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <Link
                href={libraryHref}
                className="inline-flex h-9 items-center justify-center gap-2 rounded-full bg-[var(--m2-cta-bg)] px-4 text-xs font-semibold text-[var(--m2-cta-ink)] no-underline transition hover:bg-[var(--m2-cta-hover)]"
              >
                <Home size={14} aria-hidden />
                返回片库
              </Link>
              <Link
                href={backHref}
                className="inline-flex h-9 items-center justify-center rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] px-4 text-xs font-semibold text-[var(--m2-ink)] no-underline transition hover:border-[var(--m2-rule-strong)] hover:bg-[var(--m2-paper-3)]"
              >
                前往空间
              </Link>
            </div>
          </div>
        ) : (
          <section className="mx-auto flex w-full max-w-[820px] flex-col gap-5">
            <div>
              <h1 className="m2-display m-0 mb-1.5 text-2xl font-semibold text-[var(--m2-ink)]">
                检测到疑似其他作品
              </h1>
              <p className="m-0 text-sm leading-relaxed text-[var(--m2-ink-2)]">
                《{review.titleName}》的资源包携带了以下非目标影视文件；核对片名与年份后，可直接作为独立电影入库。
              </p>
            </div>

            {review.findings.map((finding, index) => (
              <article
                className="m2-card flex flex-col gap-4"
                key={`${finding.stagingDirectoryId}_${index}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="m2-card-title">
                      <Film size={16} aria-hidden className="text-[var(--m2-accent-text)]" />
                      待确认目录 {finding.stagingDirectoryId}
                    </h2>
                    <p className="m2-card-note">
                      共 {finding.files.length} 个文件，在你确认前不会被移动或删除
                    </p>
                  </div>
                  <span className="m2-badge m2-badge-warn shrink-0">待确认</span>
                </div>

                <ul className="m-0 flex list-none flex-col gap-1.5 rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] p-3.5">
                  {finding.files.map((file) => (
                    <li key={file.providerFileId} className="min-w-0">
                      <code className="block break-all font-mono text-xs leading-relaxed text-[var(--m2-ink)]">
                        {file.sourcePath}
                      </code>
                    </li>
                  ))}
                </ul>

                <ForeignWorkImportForm
                  workflowRunId={review.workflowRunId}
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
