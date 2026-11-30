// apps/web/components/service-block.tsx
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { ServicePill, ServicePillTone } from "../lib/service-status";

const PILL_TONE_CLASS: Record<ServicePillTone, string> = {
  on: "m2-badge m2-badge-ok",
  warn: "m2-badge m2-badge-warn",
  neutral: "m2-badge",
  off: "m2-badge bg-transparent text-[var(--m2-ink-3)]",
};

/**
 * 设置 → AI 与服务 的服务块：面板内每个服务一段固定节奏 ——
 *   名称 + 状态胶囊 →（头部行尾操作位）→ 一句话用途 → （可折叠的长说明）→ 字段 + 动作行（children）。
 * 服务端组件、无 hooks：胶囊由 Section 用 lib/service-status 的纯函数算好传入；
 * 表单（client）保存成功后 router.refresh()，胶囊随之更新。
 * 传 `collapsible={true}` 时，将表单主体收入可展开的 `<details open={defaultOpen}>` 中实现渐进披露。
 */
export function ServiceBlock({
  name,
  pills = [],
  headerAction,
  summary,
  details,
  collapsible = false,
  defaultOpen = false,
  children,
}: {
  name: string;
  pills?: ServicePill[];
  /** 头部行尾的操作位（如「换回免费模型」按钮），不传则不占位。client 组件可放心传入。 */
  headerAction?: ReactNode;
  summary: string;
  /** 原来散在表单里的长说明 + 外链，默认收起。不传则不渲染折叠区。 */
  details?: ReactNode;
  /** 是否把配置表单收入渐进披露 `<details>`，默认 false（保持既有直接展开行为）。 */
  collapsible?: boolean;
  /** `collapsible={true}` 时是否默认展开（例如已配置或状态异常时自动展开）。 */
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const detailsBoxClass =
    "space-y-2 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3.5 py-3 text-xs leading-relaxed text-[var(--m2-ink-2)] [&_a]:inline-flex [&_a]:items-center [&_a]:gap-1 [&_a]:text-[var(--m2-accent-text)] [&_a]:underline [&_a]:underline-offset-4 [&_a:hover]:opacity-90 [&_b]:font-medium [&_b]:text-[var(--m2-ink)]";

  return (
    <section className="[&:not(:first-of-type)]:mt-6 [&:not(:first-of-type)]:border-t [&:not(:first-of-type)]:border-[var(--m2-rule-subtle)] [&:not(:first-of-type)]:pt-6">
      <div className="flex flex-wrap items-center gap-2" data-slot="service-head">
        <h3 className="m-0 text-[15px] font-semibold tracking-[-0.01em] text-[var(--m2-ink)]">
          {name}
        </h3>
        {pills.map((pill) => (
          // title：胶囊超宽时截断（用户填的模型名可以很长），全文靠悬停看。
          <span
            key={`${pill.tone}:${pill.label}`}
            data-service-pill={pill.tone}
            className={`${PILL_TONE_CLASS[pill.tone]} max-w-[240px] truncate`}
            title={pill.label}
          >
            {pill.label}
          </span>
        ))}
        {headerAction ? (
          <div className="ml-auto flex shrink-0 items-center" data-slot="service-header-action">
            {headerAction}
          </div>
        ) : null}
      </div>
      <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">{summary}</p>
      {collapsible ? (
        children || details ? (
          <details
            open={defaultOpen}
            className="group/cfg mt-3"
            data-slot="service-collapsible"
          >
            <summary
              aria-label={`展开 ${name} 配置`}
              className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 py-1.5 text-xs font-medium text-[var(--m2-ink-2)] transition-colors hover:border-[var(--m2-rule-strong)] hover:text-[var(--m2-ink)] [&::-webkit-details-marker]:hidden"
            >
              <ChevronRight
                size={13}
                aria-hidden
                className="shrink-0 transition-transform duration-150 group-open/cfg:rotate-90"
              />
              <span className="group-open/cfg:hidden">展开配置</span>
              <span className="hidden group-open/cfg:inline">收起配置</span>
            </summary>
            <div className="mt-3.5 space-y-3.5">
              {details ? (
                <div data-slot="service-details" className={detailsBoxClass}>
                  {details}
                </div>
              ) : null}
              {children ? <div>{children}</div> : null}
            </div>
          </details>
        ) : null
      ) : (
        <>
          {details ? (
            <details className="group mt-2.5">
              {/* 每个块都有一个「说明」：可访问名带上服务名，读屏时才分得清是谁的说明。 */}
              <summary
                aria-label={`${name} 说明`}
                className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-[var(--m2-ink-3)] transition-colors hover:text-[var(--m2-ink-2)] [&::-webkit-details-marker]:hidden"
              >
                <ChevronRight
                  size={13}
                  aria-hidden
                  className="shrink-0 transition-transform duration-150 group-open:rotate-90"
                />
                说明
              </summary>
              <div className={`mt-2.5 ${detailsBoxClass}`}>
                {details}
              </div>
            </details>
          ) : null}
          {children ? <div className="mt-4">{children}</div> : null}
        </>
      )}
    </section>
  );
}
