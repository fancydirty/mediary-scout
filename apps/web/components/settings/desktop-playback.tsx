"use client";

import { useEffect, useState, useTransition } from "react";
import { MonitorPlay } from "lucide-react";
import { saveDesktopAutoplayAction } from "../../app/actions";
import { getDesktopBridge } from "../../lib/desktop-player";
import { Switch } from "../ui/switch";

export function DesktopPlayback({ autoplayNext }: { autoplayNext: boolean }) {
  const [enabled, setEnabled] = useState(autoplayNext);
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState("");
  const [pending, save] = useTransition();

  useEffect(() => {
    let current = true;
    const unavailable = "播放器不可用，请检查巡影是否安装完整。";
    async function check() {
      try {
        const result = await getDesktopBridge()?.isMpvAvailable?.();
        if (current) setStatus(result?.available ? "已就绪" : unavailable);
      } catch {
        if (current) setStatus(unavailable);
      }
    }
    void check();
    return () => { current = false; };
  }, []);

  return (
    <section className="m2-form-col">
      <h2 className="m2-card-title"><MonitorPlay size={19} aria-hidden="true" />在这台电脑上播放</h2>
      <div className="mt-4 flex min-h-14 items-center justify-between gap-6">
        <span>内置播放器</span>
        <span role="status" className="text-sm text-ink-2">{status ?? "正在检查…"}</span>
      </div>
      <div className="flex min-h-16 items-center justify-between gap-6 border-t border-rule-subtle">
        <label htmlFor="desktop-next">自动播放下一集</label>
        <Switch
          id="desktop-next"
          checked={enabled}
          disabled={pending}
          onCheckedChange={next => save(async () => {
            setError("");
            try {
              const result = await saveDesktopAutoplayAction(next);
              if (result.success) setEnabled(next);
              else setError(result.message ?? "保存失败，请重试。");
            } catch {
              setError("保存失败，请重试。");
            }
          })}
        />
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </section>
  );
}
