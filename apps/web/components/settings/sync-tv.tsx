"use client";

import { useEffect, useState } from "react";
import { TvMinimal } from "lucide-react";
import type { TvPairingPreview } from "@media-track/workflow/sync";
import { deviceLabel } from "../../lib/sync/device-summary";
import { deviceIcon, localDate } from "../cinema-devices";
import { Button } from "../ui/button";
import { DialogDescription, DialogTitle } from "../ui/dialog";
import { useCinemaAccount } from "./sync-client";

export function normalizeTvCode(raw: string) {
  return raw.replace(/[\s-]/g, "").replace(/[a-z]/g, c => c.toUpperCase());
}
export function needsTvReplacement(p: TvPairingPreview) {
  return !p.existingSlot && p.devices.length === p.maxDevices;
}

function tvSeatsLegend(preview: TvPairingPreview, full: boolean) {
  if (full) return `已满 ${preview.maxDevices} 台，请选择要替换的设备`;
  if (preview.existingSlot) return "这台电视已在影院，将复用原席位";
  return `影院设备 · ${preview.devices.length} / ${preview.maxDevices} 台`;
}

function tvSeatSuffix(device: TvPairingPreview["devices"][number], existingSlot: string | null) {
  if (device.role === "host") return " · 影院主机";
  if (device.slot === existingSlot) return " · 本次连接";
  if (!device.replaceable) return " · 当前设备";
  return "";
}

export function TvSeats({ preview, selected, select, disabled }: {
  preview: TvPairingPreview; selected: string | null; select: (slot: string) => void; disabled: boolean;
}) {
  const full = needsTvReplacement(preview);
  return <fieldset disabled={disabled} className="mb-4">
    <legend className="mb-1 text-sm font-medium">{tvSeatsLegend(preview, full)}</legend>
    <div className="divide-y divide-rule-subtle">
      {preview.devices.map((d, i) => {
        const Icon = deviceIcon(d.kind, d.role);
        const canReplace = d.role !== "host" && d.replaceable;
        const label = deviceLabel(d.kind, i + 1);
        return <label key={d.slot} className={`flex items-center gap-3 py-2 text-sm ${full && canReplace ? "cursor-pointer" : ""}`}>
          <Icon size={18} aria-hidden className="shrink-0 text-ink-2" />
          <span className="min-w-0 grow">{label}{tvSeatSuffix(d, preview.existingSlot)}
            <small className="block text-ink-3">最近在线 {localDate(d.lastSeenAt)}</small>
          </span>
          {full && <input type="radio" className="size-4 shrink-0 accent-[var(--m2-accent)]" name="replace-tv"
            aria-label={"替换" + label} checked={selected === d.slot} disabled={!canReplace}
            onChange={() => select(d.slot)} />}
        </label>;
      })}
    </div>
    {full && <p className="m2-pref-note">电视成功连接后，所选设备才会移出影院。</p>}
  </fieldset>;
}

export function TvPairingDialog({ verify }: { verify: () => void }) {
  const { summary, busy, run, close, clearMessage, error } = useCinemaAccount();
  const [code, edit] = useState("");
  const [preview, show] = useState<TvPairingPreview>();
  const [expiresAtMs, setExpiresAtMs] = useState(0);
  const [selected, select] = useState<string | null>(null);
  const [result, finish] = useState<"approved" | "denied" | "expired">();
  const disabled = !!busy;
  const submitting = busy === "tv-decide";
  const valid = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/.test(code);
  useEffect(() => {
    if (!preview || submitting) return;
    const timer = setTimeout(() => { show(undefined); select(null); finish("expired"); },
      Math.max(0, expiresAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, submitting, expiresAtMs]);

  async function lookup() {
    if (disabled || !valid) return;
    const data = await run({ op: "tv-preview", userCode: code });
    if (data?.tvPreview) {
      edit("");
      select(null);
      setExpiresAtMs(Date.now() + Math.max(0, data.tvPreview.expiresAt - data.tvPreview.serverTime));
      show(data.tvPreview);
    }
  }
  async function decide(decision: "approve" | "deny") {
    if (disabled || !preview || (decision === "approve" && needsTvReplacement(preview) && !selected)) return;
    const { pairId, reviewTag } = preview;
    const data = await run({ op: "tv-decide", pairId, reviewTag, decision, replaceSlot: decision === "approve" ? selected : null });
    show(undefined);
    select(null);
    finish(data?.tvDecision);
  }

  if (result) return <>
    <DialogTitle>{result === "approved" ? "已批准连接" : result === "denied" ? "已拒绝连接" : "未确认或已失效"}</DialogTitle>
    <DialogDescription>{result === "approved" ? "请在电视上确认连接结果。成功连接后，设备列表会自动更新。"
      : result === "denied" ? "影院设备没有变化。" : "请在电视上刷新配对码。"}</DialogDescription>
    <Button className="w-full" onClick={close}>知道了</Button>
  </>;
  if (!summary?.canAddTv || !summary.holder) return <>
    <DialogTitle>添加电视</DialogTitle>
    <DialogDescription>{summary?.canAddTv ? "请先验证影院持有人的邮箱，再核对电视短码。" : "请确认主机在线且同步已启用。"}</DialogDescription>
    <Button className="w-full" onClick={summary?.canAddTv ? verify : close}>{summary?.canAddTv ? "验证邮箱" : "关闭"}</Button>
  </>;
  if (!preview) return <form onSubmit={e => { e.preventDefault(); void lookup(); }}>
    <DialogTitle>添加电视</DialogTitle>
    <DialogDescription>在电视上打开巡影，输入屏幕上的 8 位字母短码。</DialogDescription>
    <label className="m2-field-label" htmlFor="tv-code">电视短码</label>
    <input id="tv-code" className="m2-input w-full text-center font-mono tracking-[.18em]" type="text" required
      autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="XXXX-XXXX" enterKeyHint="next"
      value={code} disabled={disabled} aria-invalid={!!code && !/^[BCDFGHJKLMNPQRSTVWXZ]{1,8}$/.test(code)}
      onChange={e => { clearMessage(); edit(normalizeTvCode(e.currentTarget.value)); }} />
    {code && !/^[BCDFGHJKLMNPQRSTVWXZ]{1,8}$/.test(code) &&
      <p role="alert" className="m2-sync-error">请按电视上的 8 位字母输入，不要填写核对数字。</p>}
    <Button type="submit" className="mt-5 w-full" disabled={disabled || !valid}>{disabled ? "正在查询…" : "核对电视"}</Button>
    {error && <button type="button" className="m2-sync-safe" disabled={disabled} onClick={verify}>重新验证邮箱</button>}
  </form>;
  return <>
    <DialogTitle>核对眼前的电视</DialogTitle>
    <DialogDescription>仅在电视名称和四位核对数字都一致时批准。请勿批准陌生人发来的配对请求。</DialogDescription>
    <div className="mb-5 flex items-center gap-3" role="status">
      <TvMinimal aria-hidden className="shrink-0" size={24} />
      <strong className="min-w-0 grow"><bdi>{preview.deviceName}</bdi></strong>
      <span className="m2-tabular shrink-0 text-3xl font-semibold tracking-[.12em] text-accent-text">{preview.checkDigits}</span>
    </div>
    <TvSeats preview={preview} selected={selected} select={select} disabled={disabled} />
    <p className="text-sm">允许这台电视访问片库、使用共享网盘并同步进度。</p>
    <div className="mt-4 flex gap-3">
      <Button variant="secondary" className="grow" disabled={disabled} onClick={() => void decide("deny")}>拒绝</Button>
      <Button className="grow" disabled={disabled || (needsTvReplacement(preview) && !selected)}
        onClick={() => void decide("approve")}>{needsTvReplacement(preview) ? "批准并替换" : "批准连接"}</Button>
    </div>
  </>;
}
