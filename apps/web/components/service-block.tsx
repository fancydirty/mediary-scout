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

export function ServiceBlock({
  id,
  name,
  pills = [],
  headerAction,
  summary,
  details,
  collapsible = false,
  defaultOpen = false,
  children,
}: {
  id?: string;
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

  const badges = pills.map(pill => (
    <span key={`${pill.tone}:${pill.label}`} data-service-pill={pill.tone}
      className={`${PILL_TONE_CLASS[pill.tone]} max-w-[min(55vw,240px)] truncate`} title={pill.label}>
      {pill.label}
    </span>
  ));
  const help = details && (
    <details className="group/help mt-3">
      <summary aria-label={`${name} 说明`} className="m2-quiet-disclosure">
        <ChevronRight size={14} aria-hidden />说明
      </summary>
      <div data-slot="service-details" className={`mt-2 ${detailsBoxClass}`}>{details}</div>
    </details>
  );
  if (collapsible && !headerAction && (children || details)) {
    return (
      <details className="m2-setting-fold" id={id} open={defaultOpen} data-slot="service-collapsible">
        <summary>
          <span className="min-w-0 flex-1">
            <span className="font-medium">{name}</span>
            {summary && <span className="m2-pref-note">{summary}</span>}
          </span>
          <span className="flex min-w-0 flex-wrap justify-end gap-1.5">{badges}</span>
          <ChevronRight size={17} aria-hidden />
        </summary>
        <div className="pb-5">
          {children}
          {details && <div data-slot="service-details" className="m2-pref-note mt-4 space-y-2 [&_a]:text-accent-text [&_a]:underline">{details}</div>}
        </div>
      </details>
    );
  }

  return (
    <section id={id} className="m2-setting-block">
      <div className="flex flex-wrap items-center gap-2" data-slot="service-head">
        <h3 className="m-0 text-[15px] font-semibold">{name}</h3>
        {badges}
        {headerAction && <div className="ml-auto shrink-0" data-slot="service-header-action">{headerAction}</div>}
      </div>
      {summary && <p className="m2-pref-note">{summary}</p>}
      {children && <div className="mt-4">{children}</div>}
      {help}
    </section>
  );
}
