"use client";

import { useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { classifyDevicePresence } from "@media-track/workflow/sync";
import type { AccountView } from "../../lib/sync/v2-actions";
import { deviceLabel, deviceSummary } from "../../lib/sync/device-summary";
import { deviceIcon, presenceLabel, roleLabel } from "../cinema-devices";
import { Button } from "../ui/button";
import { useCinemaAccount } from "./sync-client";

export function SyncRoster({ status }: { status: AccountView }) {
  const { busy, run, open } = useCinemaAccount();
  const [target, select] = useState<{ slot: string; mode?: "assign" | "remove" } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const s = deviceSummary(status);
  function cancel() { select(null); trigger.current?.focus(); }
  return <ul aria-label="影院设备" className="m2-sync-roster divide-y divide-rule-subtle">
    {(status.devices ?? []).map((d, i) => {
      const label = d.self ? status.localLabel : deviceLabel(d.kind, i + 1);
      const host = d.role === "host";
      const Icon = deviceIcon(d.kind, d.role);
      const presence = s.fresh && !s.expired ? classifyDevicePresence(d.lastSeenAt, status.serverNow) : "unknown";
      const assigned = target?.slot === d.slot;
      const editable = s.holder && !host && !d.self && (s.role === "host" || !s.enabled);
      return <li key={d.slot}>
        <div className="m2-pref-row">
          <Icon className="shrink-0 text-ink-2" size={22} strokeWidth={1.7} />
          <div className="min-w-0 flex-1"><strong>{label}</strong>{d.self && <small className="ml-2 text-ink-3">本机</small>}
            <p className="m2-pref-note">{roleLabel(d.kind, d.role)} · {presenceLabel[presence]}
              {host && d.self && status.mayRunCinemaJobs ? <span className="text-accent-text"> · 正在负责追更</span> : null}</p>
          </div>
          {editable && <Button size="sm" variant="ghost" aria-expanded={assigned} aria-label={`管理「${label}」`}
            onClick={e => { trigger.current = e.currentTarget; if (assigned) cancel(); else select({ slot: d.slot }); }}>
            管理<ChevronRight size={15} className={assigned ? "rotate-90" : ""} />
          </Button>}
        </div>
        {editable && assigned && <div className="pb-4 sm:pl-9">
          {!target.mode ? <div className="m2-sync-actions">
            {status.role === "host" && d.kind === "desktop" && presence === "online" && d.ownerVerified !== false &&
              <button onClick={() => select({ slot: d.slot, mode: "assign" })}>设为主机</button>}
            <button className="text-danger" onClick={() => select({ slot: d.slot, mode: "remove" })}>移除设备</button>
          </div> : <>
            <p className="m2-pref-note">{target.mode === "assign"
              ? "这台主机将暂停接单，请在目标电脑验证邮箱并完成移交。仅本机登录的网盘和私网连接器需重新连接。"
              : "移除后，它下次联网时将清除共享副本。原有片库和本机独立登录不受影响。"}</p>
            <div className="m2-sync-actions"><Button size="sm" variant="secondary" onClick={cancel}>取消</Button>
              <Button disabled={!!busy} size="sm" variant={target.mode === "assign" ? "primary" : "danger"} onClick={async () => {
                if (await run(target.mode === "assign" ? { op: "drain", target: d.slot } : { op: "remove", slot: d.slot })) cancel();
              }}>{target.mode === "assign" ? "确认移交" : "确认移除"}</Button></div>
          </>}
        </div>}
        {d.self && !host && s.holder && s.surface === "desktop" && <button type="button" className="m2-sync-safe mb-2" onClick={() => open("switch")}>将这台设为影院主机</button>}
      </li>;
    })}
  </ul>;
}
