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
  icon,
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
  icon?: ReactNode;
  pills?: ServicePill[];
  headerAction?: ReactNode;
  summary: string;
  /** 折叠服务展开时直接展示说明。常驻面板可单独展开说明。 */
  details?: ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const badges = pills.map(pill => (
    <span key={`${pill.tone}:${pill.label}`} data-service-pill={pill.tone}
      className={`${PILL_TONE_CLASS[pill.tone]} max-w-[min(55vw,240px)] truncate`} title={pill.label}>
      {pill.label}
    </span>
  ));
  const action = headerAction && (
    <div className="ml-auto shrink-0" data-slot="service-header-action">{headerAction}</div>
  );
  const help = details && <div data-slot="service-details" className="m2-service-help">{details}</div>;

  if (collapsible) {
    return (
      <details className="m2-service-disclosure" id={id} open={defaultOpen} data-slot="service-collapsible">
        <summary>
          <span data-slot="service-head">
            <span className="m2-service-name">{icon}{name}</span>
            {!!pills.length && <span className="m2-service-pills">{badges}</span>}
            {summary && <span className="m2-pref-note">{summary}</span>}
          </span>
          <ChevronRight size={17} aria-hidden />
        </summary>
        <div className="m2-service-body">
          {action}
          {children}
          {help}
        </div>
      </details>
    );
  }

  return (
    <section id={id} className="m2-card m2-form-col">
      <div className="flex flex-wrap items-center gap-2" data-slot="service-head">
        <h3 className="m2-card-title">{icon}{name}</h3>
        {badges}
        {action}
      </div>
      {summary && <p className="m2-card-note">{summary}</p>}
      {children && <div className="mt-5">{children}</div>}
      {help && (
        <details className="mt-3">
          <summary aria-label={`${name} 说明`} className="m2-quiet-disclosure">
            <ChevronRight size={14} aria-hidden />说明
          </summary>
          {help}
        </details>
      )}
    </section>
  );
}
