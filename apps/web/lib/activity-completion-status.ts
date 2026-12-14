import type { ActivityCompletedItem } from "./activity-view";

export const activityCompletionStatus = {
  processed: { label: "已处理", ok: true },
  complete: { label: "已入库", ok: true },
  acquired: { label: "已入库", ok: true },
  airing: { label: "已入库", ok: true },
  replaced: { label: "已换源", ok: true },
  partial: { label: "部分入库", ok: false },
  no_coverage: { label: "暂无资源", ok: false },
  failed: { label: "获取失败", ok: false },
  retrying: { label: "重试中…", ok: false },
} satisfies Record<ActivityCompletedItem["status"], { label: string; ok: boolean }>;
