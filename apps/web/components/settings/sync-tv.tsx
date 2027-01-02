"use client";

import { useEffect, useState } from "react";
import type { AccountView } from "../../lib/sync/v2-actions";
import { deviceLabels } from "../../lib/sync/device-summary";
import { localDate } from "../cinema-devices";
import { rosterIcon } from "./sync-roster";
import { Button } from "../ui/button";
import { TvDownload } from "../client-downloads";
import { SyncPage } from "./sync-ui";
import { useCinemaAccount } from "./sync-client";

const TV_CODE_LEN = 8;
const TV_CODE_BODY = "[BCDFGHJKLMNPQRSTVWXZ]";
const TV_CODE_RE = new RegExp(`^${TV_CODE_BODY}{${TV_CODE_LEN}}$`);
const TV_CODE_PARTIAL_RE = new RegExp(`^${TV_CODE_BODY}{1,${TV_CODE_LEN}}$`);

const TV_PAIRING_RESULTS: Record<"approved" | "denied" | "expired", { title: string; body: string }> = {
  approved: { title: "已批准连接", body: "请在电视上确认连接结果。成功连接后，设备列表会自动更新。" },
  denied: { title: "已拒绝连接", body: "影院设备没有变化。" },
  expired: { title: "未确认或已失效", body: "请在电视上刷新配对码。" },
};

type TvPairingPreview = NonNullable<AccountView["tvPreview"]>;

export function normalizeTvCode(raw: string) {
  return raw.replace(/[\s-]/g, "").replace(/[a-z]/g, c => c.toUpperCase());
}
export function needsTvReplacement(p: TvPairingPreview) {
  return !p.existingSlot && p.devices.length === p.maxDevices;
}

export function tvPreviewExpiryMs(
  preview: Pick<TvPairingPreview, "expiresAt" | "serverTime">,
  startedAtMs: number,
) {
  return startedAtMs + Math.max(0, preview.expiresAt - preview.serverTime);
}

function replacementCandidates(preview: TvPairingPreview) {
  return preview.devices.filter(d => d.role !== "host" && d.replaceable);
}

export function TvSeats({ preview, selected, select, disabled }: {
  preview: TvPairingPreview; selected: string | null; select: (slot: string) => void; disabled: boolean;
}) {
  const localLabel = useCinemaAccount()?.summary?.localLabel;
  if (!needsTvReplacement(preview)) return null;
  const candidates = replacementCandidates(preview);
  const replacement = candidates.find(d => d.slot === selected);
  // Only the host can open this Web review. Its local label participates in
  // collisions even though the host itself cannot be selected for replacement.
  const peers = preview.devices.map(d => ({ ...d, self: d.role === "host" }));
  const labels = deviceLabels(peers, localLabel);
  const name = (d: typeof candidates[number]) => labels.get(d.slot)!;
  return <fieldset disabled={disabled} className="sync-tv-seats">
    <legend>已满 {preview.maxDevices} 台，请选择要替换的设备</legend>
    {candidates.map(d => {
      const Icon = rosterIcon(d.kind);
      const label = name(d);
      return <label key={d.slot} className="sync-line">
        <Icon size={19} aria-hidden />
        <span className="sync-line-text"><strong><bdi>{label}</bdi></strong>
          <small>最近在线 {localDate(d.lastSeenAt)}</small>
        </span>
        <input type="radio" name="replace-tv" aria-label={"替换" + label}
          checked={selected === d.slot} onChange={() => select(d.slot)} />
      </label>;
    })}
    <p className="m2-pref-note" role="status">{replacement
      ? <>电视连接成功后，将移除「<bdi>{name(replacement)}</bdi>」。</>
      : "电视成功连接后，所选设备才会移出影院。"}</p>
  </fieldset>;
}

export function TvReview({ preview, selected, select, disabled, decide }: {
  preview: TvPairingPreview; selected: string | null; select: (slot: string) => void; disabled: boolean;
  decide: (decision: "approve" | "deny") => void;
}) {
  const full = needsTvReplacement(preview);
  const valid = !full || replacementCandidates(preview).some(d => d.slot === selected);
  return <SyncPage title="核对电视上的数字" footer={<>
    <Button variant="ghost" data-safe disabled={disabled} onClick={() => decide("deny")}>拒绝</Button>
    <Button disabled={disabled || !valid} onClick={() => decide("approve")}>{full ? "批准并替换" : "数字一致，批准"}</Button>
  </>}>
    <div className="pair-code" role="status">{preview.checkDigits.slice(0, 2)}　{preview.checkDigits.slice(2)}</div>
    <p className="sync-tv-name"><bdi>{preview.deviceName}</bdi> · Android TV</p>
    {preview.existingSlot && <p className="m2-pref-note">这台电视已在影院，将复用原席位。</p>}
    {full && <TvSeats preview={preview} selected={selected} select={select} disabled={disabled} />}
  </SyncPage>;
}

export function TvPairingDialog({ verify, recheck }: { verify: () => void; recheck?: () => void }) {
  const { summary, busy, run, close, clearMessage, error } = useCinemaAccount();
  const [code, edit] = useState("");
  const [preview, show] = useState<TvPairingPreview>();
  const [expiresAtMs, setExpiresAtMs] = useState(0);
  const [selected, select] = useState<string | null>(null);
  const [result, finish] = useState<"approved" | "denied" | "expired">();
  const disabled = !!busy;
  const submitting = busy === "tv-decide";
  const valid = TV_CODE_RE.test(code);
  const invalid = Boolean(code) && !TV_CODE_PARTIAL_RE.test(code);
  useEffect(() => {
    if (!preview || submitting) return;
    const timer = setTimeout(() => { show(undefined); select(null); finish("expired"); },
      Math.max(0, expiresAtMs - performance.now()));
    return () => clearTimeout(timer);
  }, [preview, submitting, expiresAtMs]);

  async function lookup() {
    if (disabled || !valid) return;
    const startedAtMs = performance.now();
    const data = await run({ op: "tv-preview", userCode: code });
    if (data?.tvPreview) {
      edit("");
      select(null);
      const deadline = tvPreviewExpiryMs(data.tvPreview, startedAtMs);
      if (!(deadline > performance.now())) { finish("expired"); return; }
      setExpiresAtMs(deadline);
      show(data.tvPreview);
    }
  }
  async function decide(decision: "approve" | "deny") {
    if (disabled || !preview || (decision === "approve" && needsTvReplacement(preview) &&
      !replacementCandidates(preview).some(d => d.slot === selected))) return;
    if (performance.now() >= expiresAtMs) { show(undefined); select(null); finish("expired"); return; }
    const { pairId, reviewTag } = preview;
    const data = await run({ op: "tv-decide", pairId, reviewTag, decision, replaceSlot: decision === "approve" ? selected : null });
    show(undefined);
    select(null);
    finish(data?.tvDecision);
  }

  if (result) {
    const copy = TV_PAIRING_RESULTS[result];
    return <SyncPage title={copy.title} body={copy.body} footer={<Button onClick={close}>知道了</Button>} />;
  }
  if (!summary?.canAddTv || !summary.holder) return <SyncPage title="连接客厅电视"
    body={summary?.canAddTv ? "请先验证影院持有人的邮箱，再核对电视短码。" : "请确认主机在线且同步已启用。"}
    footer={<Button disabled={disabled} onClick={summary?.canAddTv ? verify : recheck ?? close}>
      {summary?.canAddTv ? "验证邮箱" : recheck ? "重新检查状态" : "关闭"}</Button>} />;
  if (!preview) return <SyncPage title="输入电视上的 8 位短码"
    body="看看电视屏幕左边的 8 位字母（如果短码过期了，按一下电视遥控器确认键就能刷新）。"
    footer={<Button type="submit" form="tv-lookup" disabled={disabled || !valid}>{disabled ? "正在查询…" : "核对设备"}</Button>}>
    <form id="tv-lookup" onSubmit={e => { e.preventDefault(); void lookup(); }}>
      <label className="sr-only" htmlFor="tv-code">电视上的 8 位字母短码</label>
      <input id="tv-code" className="m2-input m2-tv-code w-full text-center font-mono" type="text" required autoFocus
        autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="···· ····" enterKeyHint="next"
        value={valid ? code.slice(0, 4) + " " + code.slice(4) : code} disabled={disabled} aria-invalid={invalid}
        onChange={e => { clearMessage(); edit(normalizeTvCode(e.currentTarget.value)); }} />
      {invalid &&
        <p role="alert" className="m2-sync-error">请按电视上的 {TV_CODE_LEN} 位字母输入，不要填写核对数字。</p>}
      {error && <button type="button" className="m2-sync-safe" disabled={disabled} onClick={verify}>重新验证邮箱</button>}
    </form>
    <TvDownload />
  </SyncPage>;
  return <TvReview preview={preview} selected={selected} select={select} disabled={disabled} decide={d => void decide(d)} />;
}
