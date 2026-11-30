"use client";

import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { LoaderCircle } from "lucide-react";
import { restoreFreeLlmAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

/**
 * 主模型块标题行右侧的「换回免费模型」（ServiceBlock.headerAction，只在非免费档
 * 渲染）。一键把出厂预设写进本账号 settings 并 router.refresh()：胶囊、表单预填、
 * 折叠说明、按钮去留全由服务端渲染，刷新即整体切回出厂态（不动表单输入）。
 * 已存的 API Key 由 action 侧保留。
 */
export function RestoreFreeLlmButton() {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const run = () => {
    startTransition(async () => {
      // 必须 catch（见 runAction 注释）：server action 会 throw（demo 门禁、运行时
      // 错误、断网），不 catch 就是未处理 rejection、界面什么都不变。
      const r = await runAction(
        () => restoreFreeLlmAction(),
        (msg) => setError(`❌ ${msg}`),
      );
      if (r.ok) {
        const res = r.value;
        if (!res.success) {
          setError(`❌ ${res.message ?? "换回失败"}`);
        } else {
          setError(null);
        }
      }
      // 异常路径不提前 return（runAction 注释警告的收尾陷阱）：断网可能发生在
      // 服务端已落库之后（响应丢失），router.refresh() 让胶囊、表单预填、按钮
      // 去留对齐服务端真相，不停留在旧的自带模型态；错误提示 4s 自清，不会
      // 永久停留。
      router.refresh();
      setTimeout(() => setError(null), 4000);
    });
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-8 px-3 text-xs"
        onClick={run}
        disabled={isPending}
      >
        {isPending ? <LoaderCircle size={12} className="animate-spin" aria-hidden /> : null}
        {isPending ? "换回中…" : "换回免费模型"}
      </Button>
      {error ? <span className="text-xs text-[var(--m2-danger)]">{error}</span> : null}
    </span>
  );
}
