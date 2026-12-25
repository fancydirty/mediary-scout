"use client";

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, Mail, MonitorSmartphone, RefreshCw, ShieldCheck, X } from "lucide-react";
import { classifyDevicePresence, PRESENCE_ONLINE_WINDOW_MS } from "@media-track/workflow/sync";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import type { AccountView, DriveChoice } from "../../lib/sync/v2-actions";
import type { SyncDriveCredentialMode } from "../../lib/sync-types";
import { EmailCode } from "./sync-otp";
import { QuickLoginCode, QuickLoginScanner } from "./quick-login";
import { submitSyncRequest, syncError, useCinemaAccount, type SyncScreen } from "./sync-client";
import { checkoutTarget, PASS_PLANS, paymentConfirmed, watchPayment, type PassPlan } from "./sync-payment";
import { SyncRoster } from "./sync-roster";
import { TvPairingDialog } from "./sync-tv";
import type { DeviceSummary } from "../../lib/sync/device-summary";

const providers: Record<string, string> = { pan115: "115", quark: "夸克", uc: "UC", guangya: "光鸭", pan123: "123", tianyi: "天翼" };
type Modes = Record<string, SyncDriveCredentialMode>;
export function driveName(d: DriveChoice) {
  const brand = providers[d.provider] ?? d.provider;
  return d.label && !d.label.includes(brand) ? brand + " · " + d.label : d.label || brand;
}
export function DriveChoices({ drives, modes, choose, disabled }: {
  drives: DriveChoice[]; modes: Modes; choose: (id: string, mode: SyncDriveCredentialMode) => void; disabled: boolean;
}) {
  if (!drives.length) return <p className="m2-pref-note">本机暂未登录网盘。以后连接时可以单独选择登录方式。</p>;
  return <div className="m2-sync-drives divide-y divide-rule-subtle">
    {drives.map(d => <label className="m2-pref-row" key={d.storageId}>
      <span>{driveName(d)}
        <small className="m2-pref-note">{(modes[d.storageId] ?? d.mode) === "synced"
          ? "组内共用时，其他设备可以播放这里的内容。" : "仅本机登录，凭证不会离开这台设备。"}</small>
        {d.provider === "pan123" && <small className="m2-pref-note">多地同时登录可能使其他设备掉线。</small>}
      </span>
      <select className="m2-select" aria-label={driveName(d) + "登录方式"} value={modes[d.storageId] ?? d.mode} disabled={disabled}
        onChange={e => choose(d.storageId, e.currentTarget.value as SyncDriveCredentialMode)}>
        <option value="synced">组内共用</option><option value="local_override">仅本机登录</option>
      </select>
    </label>)}
  </div>;
}

export function leaveLabel({ hasLocalLibrary, hasLocalDrives, role, surface }: {
  hasLocalLibrary: boolean; hasLocalDrives: boolean; role: string; surface: string;
}) {
  if (surface === "mobile") return "退出登录";
  if (role === "host") return "退出同步组";
  if (role === "standalone") return "退出登录";
  if (hasLocalLibrary) return "退出影院，回到原来的单机片库";
  return hasLocalDrives ? "退出影院，保留本机网盘" : "退出影院，转为全新免费单机";
}

function Summary({ title, children, body }: { title: string; children: ReactNode; body: ReactNode }) {
  return <><DialogTitle>{title}</DialogTitle><DialogDescription>{body}</DialogDescription>{children}</>;
}

export function joinProgressLabel(progress?: DeviceSummary["syncProgress"]) {
  if (!progress?.pulled) return "正在验证席位并连接影院…";
  const stage = progress.hasMore ? "正在同步加密片库" : "正在挂载片库";
  return `${stage} · 已接收 ${progress.pulled.toLocaleString("zh-CN")} 条记录…`;
}

function JoinProgress() {
  const [progress, setProgress] = useState<DeviceSummary["syncProgress"]>();
  useEffect(() => {
    // A join owns the account action lock. Read only the status projection
    // here, without replacing the provider's current account or dialog.
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const res = await fetch("/api/sync/status", { cache: "no-store", credentials: "same-origin", signal });
        const data = res.ok && await res.json();
        const next = data?.status?.syncProgress;
        if (!signal.aborted && data.ok && Number.isSafeInteger(next?.pulled) && next.pulled >= 0 && typeof next.hasMore === "boolean") {
          setProgress(next);
        }
      } catch { /* A missed status sample does not fail the join. */ }
      if (!signal.aborted) timer = setTimeout(() => { void poll(); }, 350);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);
  return <div className="m2-sync-progress tabular-nums" role="status" aria-atomic="true">
    {joinProgressLabel(progress)}<span aria-hidden="true" />
  </div>;
}

function Receipt() {
  const { run, busy, close, refresh, error, account } = useCinemaAccount();
  const [result, setResult] = useState(account?.deletion);
  const done = result === "done";
  const [sequence, advance] = useState(0);
  async function check() {
    const reply = await run({ op: "deletion-status" });
    if (reply?.deletion) setResult(reply.deletion);
    advance(n => n + 1);
  }
  useEffect(() => {
    if (done || error || busy || sequence >= 10) return;
    const timer = setTimeout(() => { void check(); }, Math.min(1500 * 2 ** sequence, 15000));
    return () => clearTimeout(timer);
  }, [done, error, busy, sequence]);
  return <Summary title={done ? "账号已注销" : result ? "注销请求已受理" : "正在核对注销回执"} body={done
    ? "云端副本已清除。网盘原片和电脑本地片库不受影响。"
    : result ? "所有设备已断开，正在清理云端副本。可以随时从本机设置查看清理进度。"
      : "正在查询原请求的状态，确认前请勿重复提交。"}>
    <Button className="w-full" disabled={!!busy} onClick={() => {
      if (done) { close(); refresh(); } else void check();
    }}>{done ? "返回登录" : "查看清理进度"}</Button>
  </Summary>;
}

type Step = SyncScreen | "otp" | "merge" | "final" | "waiting" | "uploading" | "done";

export function resolveUnjoinedHostAction(
  data: Pick<AccountView, "enabled" | "hasCinema" | "phase" | "role" | "surface" | "accountState" | "hasLocalLibrary" | "hasLocalDrives" | "drives">,
): "start" | "join-viewer" | "preview" | "switch" {
  const resumingPreparingHost = data.phase === "preparing" && data.role === "host";
  if (!data.hasCinema || resumingPreparingHost) return "start";
  if (data.surface === "nas" || data.accountState === "needs_host") {
    const unjoinedWithLocal = !data.enabled && (data.hasLocalLibrary || data.hasLocalDrives || data.drives.length > 0);
    return unjoinedWithLocal ? "preview" : "switch";
  }
  return "join-viewer";
}

export function consentSignature(drives: DriveChoice[], modes: Modes, hasCinema: boolean) {
  const sorted = drives.map(d => [d.storageId, modes[d.storageId] ?? d.mode]).sort(([a], [b]) => a!.localeCompare(b!));
  return JSON.stringify({ hasCinema: Boolean(hasCinema), drives: sorted });
}
export function staleSyncSuccess(step: Step, summary: DeviceSummary | null | undefined) {
  return step === "done" && (!summary?.active || summary.expired || !summary.passEnd ||
    summary.passEnd <= summary.serverNow || summary.accountState === "expired" || summary.accountState === "evicted");
}

function Flow({ start, onStep }: { start: SyncScreen; onStep?: (step: Step) => void }) {
  const { summary: s, account, run, busy, close, open, refresh, clearMessage, error } = useCinemaAccount();
  const [step, changeState] = useState<Step>(start);
  const change = (next: Step) => { changeState(next); onStep?.(next); };
  const [email, edit] = useState("");
  const [resendAt, resend] = useState(0);
  const [modes, setModes] = useState<Modes>({});
  const [consentedSignature, setConsentedSignature] = useState<string | null>(null);
  const [duration, setDuration] = useState<PassPlan>("year");
  const [previousEnd, setPreviousEnd] = useState<number | null>(null);
  const [launchError, setLaunchError] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const [pollError, setPollError] = useState(false);
  const [uploadTick, setUploadTick] = useState(0);
  const [approvedStart, setApprovedStart] = useState<{ signature: string; modes: Modes } | null>(null);
  const wasPendingAccount = useRef(false);
  const [plan, select] = useState<"handoff" | "takeover" | "replace">(start === "replace" ? "replace" : "handoff");
  const [preview, setPreview] = useState<AccountView["preview"]>();
  const proof = useRef<{ id: string; scope: string } | null>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const read = start === "consent" || start === "wipe" || start === "delete" || start === "switch" || start === "replace" ||
    start === "account" || start === "roster" || start === "checkout";
  const active = useRef(true);
  const disabled = !!busy;
  const progress = ["join-viewer", "preview", "join", "redeem"].includes(busy) && <JoinProgress key={busy} />;
  const stale = staleSyncSuccess(step, s);
  useEffect(() => { if (stale) close(); }, [stale, close]);

  useEffect(() => {
    if (account?.accountState === "wiping" || account?.accountState === "preparing") {
      wasPendingAccount.current = true;
    }
  }, [account?.accountState]);

  useEffect(() => {
    active.current = true;
    const timer = setTimeout(() => {
      if (read && (!account || start === "roster")) void run({ op: start === "roster" ? "roster" : "read" });
    }, 0);
    return () => {
      active.current = false;
      clearTimeout(timer);
      const issued = proof.current;
      if (issued) void submitDiscard(issued);
    };
  }, []);

  useEffect(() => {
    if (step === "final" || step === "delete" || step === "wipe" || step === "leave") safe.current?.focus();
  }, [step, disabled]);

  const poll = useEffectEvent(async () => {
    if (active.current && !busy) {
      setPollError(false);
      await recheck();
    }
  });
  useEffect(() => {
    if (step !== "waiting" || previousEnd === null || !s?.mayBill || s.surface === "mobile") return;
    return watchPayment(poll, () => {
      if (active.current) setPollError(true);
    });
  }, [step, previousEnd, s?.mayBill, s?.surface]);

  function completeUpload(res?: AccountView | null) {
    if (!active.current) return;
    if (previousEnd !== null) {
      change("done");
      return;
    }
    if (res) {
      home(res);
      return;
    }
    if (window.location.pathname === "/welcome") window.location.replace("/");
    else { close(); refresh(); }
  }
  const onMountedUpload = useEffectEvent(() => {
    completeUpload(account);
  });
  const pollUpload = useEffectEvent(async () => {
    if (!active.current || busy) return;
    const res = await run({ op: "read" });
    if (!active.current) return;
    if (res?.enabled && res.phase === "mounted") {
      completeUpload(res);
      return;
    }
    setUploadTick(n => n + 1);
  });
  useEffect(() => {
    if (step !== "uploading") return;
    if (s?.enabled && s.phase === "mounted") {
      onMountedUpload();
      return;
    }
    if (busy || s?.phase !== "preparing" || !s.preparingActive) return;
    const timer = setTimeout(() => { void pollUpload(); }, 2500);
    return () => clearTimeout(timer);
  }, [step, busy, s?.enabled, s?.phase, s?.preparingActive, uploadTick]);

  if (!s || stale) return null;
  const mobile = s.surface === "mobile";
  const mayBill = !mobile && s.mayBill;
  const machine = s.surface === "nas" ? "这台 NAS " : "这台电脑";
  const remove = start === "delete";
  const sensitive = remove || start === "wipe" || start === "switch" || start === "replace";
  const purpose = remove ? "delete_account" : start === "wipe" ? "wipe_cinema" : "switch_host";
  const drives = account?.drives ?? [];
  const choices = Object.fromEntries(drives.map(d => [d.storageId, modes[d.storageId] ?? d.mode]));
  const currentConsent = consentSignature(drives, modes, Boolean(account?.hasCinema));
  const driveIdsKey = JSON.stringify(drives.map(d => d.storageId).sort());
  const consent = consentedSignature !== null && consentedSignature === currentConsent;
  const home = (data: AccountView) => {
    if (data.enabled && data.phase === "mounted") {
      if (window.location.pathname === "/welcome") window.location.replace("/");
      else { close(); refresh(); }
    }
  };
  const cancel = async () => {
    if (step === "merge" || s.phase === "preview") {
      if (!await run({ op: "cancel" })) return;
    }
    close();
  };

  async function send() {
    const data = await run(sensitive ? { op: "challenge", purpose } : { op: "send", email: email.trim() });
    if (!data || !active.current) return;
    const waitMs = data.resendAt && data.serverNow ? Math.max(0, data.resendAt - data.serverNow) : 60_000;
    resend(Date.now() + waitMs);
    change("otp");
  }

  async function verify(code: string) {
    if (sensitive && purpose !== "switch_host") {
      const data = await run({ op: "verify-intent", purpose, code });
      if (!data?.proof) return;
      const issued = { id: data.proof, scope: data.scope };
      if (!active.current) { await submitDiscard(issued); return; }
      proof.current = issued;
      change("final");
    } else if (sensitive) {
      const result = await run({ op: "switch", mode: plan, confirm: true, code });
      if (result) {
        if (result.phase === "preparing") { setUploadTick(0); change("uploading"); }
        else home(result);
      }
    } else {
      const data = await run({ op: "verify", code });
      if (!data || !active.current) return;
      if (data.enabled) {
        const checked = await run({ op: "check" });
        if (checked && start === "tv") change("tv");
        else if (checked) { close(); refresh(); }
        else if (active.current) change("account");
      } else if (mobile) { close(); refresh(); }
      else if (data.accountState === "wiping" || data.accountState === "preparing") change("waiting");
      else change("consent");
    }
  }

  async function confirm() {
    if (!proof.current) return;
    const result = await run({ op: remove ? "delete-account" : "wipe", confirm: true, proof: proof.current.id });
    if (!result) return;
    proof.current = null;
    if (remove) { open("receipt"); refresh(); }
    else { close(); refresh(); }
  }

  async function checkout() {
    if (disabled || !mayBill) return;
    setLaunchError(false);
    setPopupBlocked(false);
    setCheckoutUrl(null);
    // Reserve a browser tab during user activation. Electron instead hands the
    // final HTTPS URL to its existing system-browser allowlist.
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.opener = null;
    const data = await run({ op: "checkout", plan: duration });
    if (!active.current || !data?.mayBill || data.surface === "mobile" ||
        !data.checkout || !checkoutTarget(data.checkout, duration)) {
      tab?.close();
      if (active.current && data) setLaunchError(true);
      return;
    }
    if (!data.enabled && (data.passEnd ?? 0) > data.serverNow) {
      tab?.close();
      change("consent");
      return;
    }
    const validatedUrl = data.checkout;
    let opened = false;
    try {
      if (tab && !tab.closed) {
        tab.location.replace(validatedUrl);
        opened = true;
      } else {
        const openedWindow = window.open(validatedUrl, "_blank", "noopener,noreferrer");
        opened = openedWindow !== null;
      }
    } catch {
      tab?.close();
      setLaunchError(true);
      return;
    }
    if (!opened) {
      setCheckoutUrl(validatedUrl);
      setPopupBlocked(true);
    }
    setPreviousEnd(previous => previous ?? data.checkoutPassEnd ?? data.passEnd ?? 0);
    change("waiting");
  }

  async function join(data: AccountView, approved = choices) {
    const nextAction = resolveUnjoinedHostAction(data);
    if (nextAction === "switch") {
      open("switch");
      return;
    }
    if (nextAction === "start") {
      setApprovedStart({
        signature: consentSignature(data.drives, approved, false),
        modes: { ...approved },
      });
    }
    let result: AccountView | null;
    if (nextAction === "start") result = await run({ op: "start", driveModes: approved });
    else if (nextAction === "preview") result = await run({ op: "preview", driveModes: approved });
    else result = await run({ op: "join-viewer" });
    if (!result || !active.current) return;
    if (result.preview) {
      const nextDriveIdsKey = JSON.stringify(result.preview.drives.map(d => d.id).sort());
      if (consentedSignature !== null && nextDriveIdsKey !== driveIdsKey) {
        setConsentedSignature(null);
        setPreview(undefined);
        change("consent");
        return;
      }
      setPreview(result.preview);
      change("merge");
    } else if (result.phase === "preparing") { setUploadTick(0); change("uploading"); }
    else if (previousEnd !== null && result.enabled && result.phase === "mounted") change("done");
    else home(result);
  }

  async function recheck() {
    setPollError(false);
    const result = await run({ op: "check" });
    if (!result || !active.current) return;
    if (result.enabled) {
      if (result.access.view === "cinema" && (previousEnd === null ||
          paymentConfirmed(previousEnd, result.passEnd, result.serverNow))) {
        if (previousEnd !== null) { setPopupBlocked(false); setCheckoutUrl(null); change("done"); }
        else { close(); refresh(); }
      }
      return;
    }
    if (result.accountState === "wiping" || result.accountState === "preparing") {
      wasPendingAccount.current = true;
      change("waiting");
      return;
    }
    if (paymentConfirmed(previousEnd ?? 0, result.passEnd, result.serverNow)) {
      setPopupBlocked(false);
      setCheckoutUrl(null);
      // Compare strictly against the snapshot (drives + hasCinema) the user approved.
      if (consent && consentedSignature === consentSignature(result.drives, modes, Boolean(result.hasCinema))) {
        change("consent");
        await join(result);
      } else {
        setConsentedSignature(null);
        change("consent");
      }
    } else if (wasPendingAccount.current && previousEnd === null) {
      wasPendingAccount.current = false;
      change("consent");
    } else change("waiting");
  }

  const cancelButton = (title: string) => <button type="button" ref={safe} className="m2-sync-safe"
    disabled={disabled} onClick={() => void cancel()}>{title}</button>;
  const safeAction = remove ? "保留账号" : "取消";
  switch (step) {
    case "tv": return <TvPairingDialog verify={() => { clearMessage(); change("email"); }} />;
    case "quick": return <QuickLoginCode />;
    case "receipt": return <Receipt />;
    case "scan": return <><QuickLoginScanner busy={disabled} onEmail={() => open("email")} onTicket={ticket => {
      void run({ op: "redeem", ticket }).then(data => {
        if (!data || !active.current) return;
        home(data);
      });
    }} />{progress}</>;
    case "retain": return <Summary title="先保留这台设备的片库" body="检测到旧开发版同步配置。片库和网盘仍在本机，旧云端副本无法通过邮箱恢复。确认后将停用旧连接，之后可用邮箱重新加入或新建影院。">
      <Button className="w-full" disabled={disabled} onClick={async () => {
        if (await run({ op: "retain-local", confirm: true })) { refresh(); change("email"); }
      }}>保留本机片库并继续</Button>
      {cancelButton("暂不处理")}
    </Summary>;
    case "email": return <form onSubmit={e => { e.preventDefault(); void send(); }}>
      <DialogTitle>用邮箱继续</DialogTitle>
      <DialogDescription>{mobile ? "输入电脑或 NAS 主机上使用的邮箱。" : s.enabled ? "请验证这座影院的持有人邮箱。"
        : "一个邮箱就是你和这座影院的账号。第一次用会自动开通，已有账号会直接登录。"}</DialogDescription>
      <label className="m2-field-label" htmlFor="cinema-email">邮箱地址</label>
      <input className="m2-input mb-5 w-full" id="cinema-email" autoComplete="email" type="email" inputMode="email" maxLength={254}
        placeholder="name@example.com" required autoFocus disabled={disabled} value={email} onChange={e => edit(e.currentTarget.value)} />
      <Button type="submit" className="w-full" disabled={!email.trim() || disabled}><Mail size={17} />发送验证码</Button>
    </form>;
    case "otp": return <EmailCode address={sensitive ? account?.email ?? "当前邮箱" : email} busy={disabled} resendAt={resendAt}
      onVerify={code => void verify(code)} onResend={() => void send()} onSwap={sensitive ? undefined : () => { clearMessage(); change("email"); }} />;
    case "consent": {
      const state = account ?? s;
      const paid = (state.passEnd ?? 0) > state.serverNow;
      const localPreparingHost = state.phase === "preparing" && state.role === "host";
      const creating = (!state.hasCinema || localPreparingHost) && !mobile;
      const pending = state.accountState === "wiping" || (state.accountState === "preparing" && !localPreparingHost);
      if (pending || mobile || (!paid && !mayBill)) return <Summary title={pending ? "正在更新影院状态" : "确认影院状态"}
        body={state.accountState === "wiping" ? "云端副本正在清理，旧副本无法恢复。" : "请等待主机准备好，再重新检查状态。"}>
        <Button className="w-full" disabled={disabled} onClick={() => void recheck()}>重新检查状态</Button>
      </Summary>;
      if (!creating && state.surface === "desktop" && state.accountState !== "needs_host") {
        let viewerLabel = "确认加入影院";
        if (!paid) viewerLabel = "去开通通行证";
        else if (busy === "join-viewer") viewerLabel = "正在加入影院…";
        return <Summary title="加入这座影院"
          body="已找到这座影院。这台电脑将作为观影设备，直接同步影院的片库、观看进度、共享网盘和 Cue 偏好。本机原有的单机数据会隔离保留，不会上传，退出影院后仍可恢复。">
          {progress}
          <Button className="w-full" disabled={disabled || !account} onClick={() => {
            if (!account) return;
            if (paid) void join(account); else change("checkout");
          }}>{viewerLabel}</Button>
          {cancelButton("暂不加入")}
        </Summary>;
      }
      let actionLabel = "开始同步";
      if (busy === "start") actionLabel = "正在启动首次同步…";
      else if (!paid) actionLabel = "去开通通行证";
      else if (account?.hasCinema && !creating) actionLabel = "继续连接影院";
      return <Summary title={creating ? machine + "将成为影院主机" : "确认同步范围"} body={creating
        ? "主机负责找片、巡检和派单。手机或另一台电脑用同一个邮箱登录后，会成为观影设备。"
        : "已找到这座影院。请核对本机网盘的共享范围，本机已有的片库会先让你预览。"}>
        <DriveChoices drives={drives} modes={modes} disabled={disabled} choose={(id, mode) => { setModes({ ...modes, [id]: mode }); setConsentedSignature(null); }} />
        <p className="m2-pref-note">巡影托管影院密钥。原始 Cue 聊天、附件和私网连接器留在本机。</p>
        <label className="m2-sync-confirm"><input type="checkbox" checked={consent} disabled={disabled || !account}
          onChange={e => setConsentedSignature(e.currentTarget.checked ? currentConsent : null)} />{creating
            ? "我已确认以上网盘范围，同意把" + machine + "设为影院主机" : "我已核对每个网盘，同意按以上范围同步"}</label>
        {progress}
        <Button disabled={!consent || !account || disabled} className="w-full" onClick={() => {
          if (account && paid) void join(account); else if (mayBill) change("checkout");
        }}>{actionLabel}</Button>
        {cancelButton("暂不加入")}
      </Summary>;
    }
    case "merge": {
      if (!preview) return null;
      const finish = async (choice: "merge" | "cloud-only") => {
        const result = await run({ op: "join", choice, revision: preview.revision, driveModes: choice === "merge" ? choices : {} });
        if (result) home(result);
      };
      return <Summary title="保留这台电脑的片库" body={<>本机 {preview.local} 部，影院 {preview.remote} 部，其中 {preview.overlap} 部相同。退出影院后可以恢复原库。</>}>
        {progress}
        {s.holder && <button className="m2-cinema-choice" disabled={disabled} onClick={() => void finish("merge")}>
          <span>合并片库<span className="m2-pref-note">合并后共 {preview.merged} 部。保留双方片源，冲突时优先使用影院进度。</span></span><ChevronRight size={18} /></button>}
        <button className="m2-cinema-choice" disabled={disabled} onClick={() => void finish("cloud-only")}>
          <span>仅使用云端片库<span className="m2-pref-note">原库留在本机，不上传任何本机作品。</span></span><ChevronRight size={18} /></button>
        {error && <button className="m2-sync-safe" onClick={async () => {
          const result = await run({ op: "preview" });
          if (!result || !active.current) return;
          if (!result.preview) {
            setPreview(undefined);
            home(result);
            return;
          }
          const nextDriveIdsKey = JSON.stringify(result.preview.drives.map(d => d.id).sort());
          if (nextDriveIdsKey !== JSON.stringify(preview.drives.map(d => d.id).sort())) {
            setConsentedSignature(null);
            setPreview(undefined);
            change("consent");
            return;
          }
          setPreview(result.preview);
        }}>刷新预览</button>}
        {cancelButton("暂不加入")}
      </Summary>;
    }
    case "checkout": {
      if (!mayBill) return <Summary title="验证邮箱" body="请重新验证影院持有人的邮箱。">
        <Button className="w-full" onClick={() => open("email")}>用邮箱继续</Button>
      </Summary>;
      return <Summary title={s.enabled ? "续费同步通行证" : "开通同步通行证"}
        body={<>在浏览器核对邮箱 <strong>{account?.email}</strong> 和金额后，再确认付款。</>}>
        <fieldset disabled={disabled} aria-label="选择时长">
          {(["year", "month"] as const).map(planKey => {
            const item = PASS_PLANS[planKey];
            return <label className="m2-plan-opt" key={planKey}>
              <input type="radio" name="duration" checked={duration === planKey} onChange={() => setDuration(planKey)} />
              <span><b>{item.label}</b><small>{item.days} 天 · {item.monthlyEquivalentYuan ? `折合每月约 ¥${item.monthlyEquivalentYuan}` : "与年卡权益相同"}</small></span>
              {item.badge && <em>{item.badge}</em>}<strong><sup>¥</sup>{item.priceYuan}</strong>
            </label>;
          })}
        </fieldset>
        <p className="m2-sync-fineprint">一次付清，不自动续费。核实付款后生效，续费顺延。到期后本机照常使用，网盘原片和本地片库不受影响。</p>
        {launchError && <p className="m2-sync-error" role="alert">未能打开结账页，请重试。</p>}
        <Button className="mt-4 w-full" disabled={disabled} onClick={() => void checkout()}>
          {busy === "checkout" ? "正在准备结账页…" : "前往浏览器支付 ¥" + PASS_PLANS[duration].priceYuan}
        </Button>
        {cancelButton("稍后再说")}
      </Summary>;
    }
    case "waiting": {
      if (progress) return <Summary title="加入这座影院" body="通行证已生效。">{progress}</Summary>;
      const wiping = account?.accountState === "wiping";
      const pending = wiping || account?.accountState === "preparing";
      if (!mayBill || previousEnd === null || pending) return <Summary title={wiping ? "正在清理云端副本" : "等主机准备好"}
        body={wiping ? "旧云端副本无法恢复，请等清理完成后再继续。" : "主机完成首次同步后，再检查一次。"}>
        <Button className="w-full" variant="secondary" disabled={disabled} onClick={() => void recheck()}><RefreshCw size={16} />重新检查状态</Button>
      </Summary>;
      const safeCheckoutUrl = checkoutUrl && checkoutTarget(checkoutUrl, duration) ? checkoutUrl : null;
      return <Summary title="等待付款核实" body="付款完成后这里会自动继续。已付款请勿重复支付。">
        <ol className="m2-sync-waits">
          <li className={popupBlocked ? "on" : "done"}>打开结账页</li><li className={popupBlocked ? undefined : "on"} aria-current="step">等待核实付款</li>
          <li>{s.enabled ? "更新通行证有效期" : s.hasCinema ? "继续连接影院" : "把这台设为影院主机"}</li>
        </ol>
        {popupBlocked && safeCheckoutUrl && <div className="mb-3 space-y-2">
          <p className="m2-pref-note" role="status">未能确认新窗口是否已打开。如未看到结账页，请点击下方链接：</p>
          <Button asChild className="w-full"><a href={safeCheckoutUrl} target="_blank" rel="noopener noreferrer">打开结账页</a></Button>
        </div>}
        {launchError && <p className="m2-sync-error" role="alert">未能打开结账页，请重试。</p>}
        {pollError && !error && <p className="m2-sync-error" role="status">暂时无法自动核实付款状态，稍后会自动重试，也可以手动检查。</p>}
        <Button className="w-full" variant="secondary" disabled={disabled} onClick={() => void checkout()}>重新打开结账页</Button>
        <button type="button" className="m2-sync-safe mt-2" disabled={disabled} onClick={() => void recheck()}>重新检查状态</button>
      </Summary>;
    }
    case "uploading": {
      const uploading = s.phase === "preparing" && !!s.preparingActive;
      const failMsg = !uploading && s.preparingError ? syncError(s.preparingError) : "";
      const needsImportConsent = !sensitive && s.preparingError === "incomplete_snapshot";
      const retryUpload = async () => {
        if (needsImportConsent) {
          const latest = await run({ op: "read" });
          if (!latest || !active.current) return;
          if (latest.enabled && latest.phase === "mounted") {
            completeUpload(latest);
            return;
          }
          const latestDrives = latest.drives ?? [];
          const approvedModes = approvedStart?.modes;
          const approvedIdsMatches = approvedStart !== null && approvedModes !== undefined &&
            latestDrives.length === Object.keys(approvedModes).length &&
            latestDrives.every(d => Object.hasOwn(approvedModes, d.storageId)) &&
            approvedStart.signature === consentSignature(latestDrives, approvedModes, false);
          if (!approvedModes || !approvedIdsMatches) {
            setConsentedSignature(null);
            change("consent");
            return;
          }
          const res = await run({ op: "start", driveModes: approvedModes });
          if (!res || !active.current) return;
          if (res.enabled && res.phase === "mounted") completeUpload(res);
          else if (res.phase === "preparing") setUploadTick(n => n + 1);
          return;
        }
        const res = await run({ op: "sync" });
        if (!res || !active.current) return;
        if (res.enabled && res.phase === "mounted") completeUpload(res);
        else if (res.phase === "preparing") setUploadTick(n => n + 1);
      };
      return <Summary
        title={uploading ? "正在加密上传片库" : "首次同步尚未完成"}
        body={uploading
          ? "首次同步需要把片库与外挂字幕加密上传到影院，片库较大时可能需要一两分钟。你可以留在这里等待，也可以先关闭窗口，后台会自动完成。"
          : "上次加密上传未能完成。可以点击下方按钮继续把剩余内容同步到影院。"}>
        {uploading && <ol className="m2-sync-waits">
          <li className="done">已确认主机与网盘范围</li>
          <li className="on" aria-current="step">正在后台加密上传片库与字幕</li>
          <li>上传完成后自动启用多端同步</li>
        </ol>}
        {!uploading && failMsg && <p className="m2-sync-error" role="alert">{failMsg}</p>}
        {!uploading && <Button className="w-full" disabled={disabled} onClick={() => void retryUpload()}>继续完成上传</Button>}
        <button type="button" className="m2-sync-safe" onClick={close}>
          {uploading ? "先关闭，后台继续上传" : "稍后再说"}
        </button>
      </Summary>;
    }
    case "done": return <Summary title={start === "checkout" ? "同步已续费" : "同步已开通"}
      body={<>{s.passEnd ? <>同步有效至 <strong>{new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "long" }).format(s.passEnd)}</strong>（北京时间）。</> : null}
        现在用同一个邮箱登录手机或另一台电脑，就能接着看。</>}>
      <Button className="w-full" onClick={() => account ? home(account) : close()}>开始使用</Button>
    </Summary>;
    case "roster": {
      const devices = account?.devices ?? [];
      const count = devices.length || s.used;
      const full = count >= s.limit;
      const rosterFresh = !!account?.online && account.observedAt != null &&
        account.serverNow >= account.observedAt - 60_000 &&
        account.serverNow - account.observedAt <= PRESENCE_ONLINE_WINDOW_MS;
      const hostOnline = rosterFresh && devices.some(d => d.role === "host" &&
        classifyDevicePresence(d.lastSeenAt, account.serverNow) === "online");
      return <Summary title="影院设备" body={full
        ? "影院已有 5 台设备。先移除一台不再使用的设备，随后重新检查。"
        : `当前已连接 ${count} / ${s.limit} 台设备，还可以加入 ${s.limit - count} 台。`}>
        {account && <SyncRoster status={account} />}
        <Button variant="secondary" className="mt-4 w-full" disabled={disabled} onClick={() => open("consent")}>继续连接影院</Button>
        {s.holder && !hostOnline && <button className="m2-sync-safe" onClick={() => open("replace")}>替换失联的主机</button>}
      </Summary>;
    }
    case "account": return <Summary title="账号与同步" body={s.holder ? account?.email ?? "邮箱登录" : "快捷登录 · 观影设备"}>
      {s.holder && <button className="m2-sync-danger" onClick={() => open("delete")}>注销账号</button>}
      <button className="m2-sync-safe" onClick={() => open("leave")}>退出登录</button>
      <button className="m2-sync-safe" onClick={() => open("privacy")}>数据与隐私</button>
    </Summary>;
    case "switch": case "replace": {
      const blockedByLocal = !s.enabled && (s.hasLocalLibrary || s.hasLocalDrives);
      return <Summary title="将这台设为影院主机？" body={blockedByLocal
        ? "本机已有片库或网盘，无法直接切换为主机。请先退出当前步骤并完成合并预览确认。"
        : "新主机将接手找片和追更。旧主机尚未上传的变化无法找回，仅在原机登录的网盘和私网连接器需要重新连接。"}>
        {!blockedByLocal && start === "switch" && s.enabled && <label className="m2-sync-confirm"><input type="checkbox" checked={plan === "takeover"}
          onChange={e => select(e.currentTarget.checked ? "takeover" : "handoff")} />原主机已失联，按上次同步的版本接管</label>}
        {!blockedByLocal && start === "replace" && <p className="m2-pref-note">将移除故障主机并使用它的席位。</p>}
        <Button className="w-full" disabled={disabled || !s.holder || blockedByLocal} onClick={() => {
          if (!s.enabled && start !== "replace") select("takeover");
          void send();
        }}>发送邮箱验证码</Button>
        {cancelButton("取消")}
      </Summary>;
    }
    case "leave": return <Summary title={s.role === "host" ? "主机退出同步组？" : "退出这座影院？"} body={mobile
      ? "只清除这台手机上的共享副本。其他设备上的影院和网盘原片不受影响。"
      : <>{s.role === "host" ? "其他设备将暂停连接，直到设置新主机。" : "本机将清除影院共享副本、缓存和共享登录。"}
        {s.hasLocalLibrary ? "原有片库和独立登录会保留。" : s.hasLocalDrives ? "保留本机独立登录的网盘。" : "退出后回到本机独立使用。"}网盘原片不会删除。</>}>
      <Button className="w-full" variant="danger" disabled={disabled} onClick={async () => {
        const result = await run({ op: "leave" });
        if (result) { close(); if (mobile) refresh(); else window.location.replace("/"); }
      }}>{mobile ? "退出登录" : "确认退出"}</Button>
      {cancelButton("取消")}
    </Summary>;
    case "delete": case "wipe": case "final": {
      const final = step === "final";
      return <div className="m2-sync-decision">
        <DialogTitle>{remove ? final ? "永久注销这个账号？" : "注销巡影同步账号？" : final ? "确认永久清空？" : "清空云端数据？"}</DialogTitle>
        <DialogDescription>
          {final && <><strong>{account?.email}</strong> 已通过验证。此操作无法撤销。<br /></>}
          {remove ? <>将永久删除同步账号和云端片库副本，<br />解绑全部设备，剩余同步时长作废。<br /></>
            : <>所有设备将断开，云端片库、进度、偏好和共享登录会被删除。账号与剩余时长保留。<br /></>}
          <strong>网盘原片和电脑本地片库不受影响。</strong>
        </DialogDescription>
        <p className="m2-pref-note">{final && remove ? "仅依法保留必要的结算凭证。" : "需要重新验证邮箱，再由你最后确认。"}</p>
        <Button className="w-full" variant={final ? "danger" : "secondary"} disabled={disabled || !account?.mayRequestOwnDeletion}
          onClick={() => void (final ? confirm() : send())}>
          {final ? remove ? "确认永久注销" : "确认清空云端数据" : "发送邮箱验证码"}
        </Button>
        {cancelButton(safeAction)}
      </div>;
    }
    case "privacy": case "help": return <Summary title={step === "privacy" ? "数据与隐私" : "登录同一座影院"}
      body={step === "privacy" ? "片库、进度和 Cue 偏好会加密同步。巡影托管影院密钥。原始聊天和附件不参与同步。账号持有人可在「账号与同步」中注销账号。"
        : "使用影院持有人的邮箱登录，或扫描主机「影院设备」中的快捷登录二维码。二维码仅用于登录。"}>
      <Button onClick={close} className="w-full"><ShieldCheck size={16} />知道了</Button>
    </Summary>;
    default: return null;
  }
}

async function submitDiscard(issued: { id: string; scope: string }) {
  await submitSyncRequest({ op: "discard-intent", proof: issued.id }, issued.scope);
}

export function SyncDialogs() {
  const { screen, summary, trigger, close, open, run, busy, error, notice } = useCinemaAccount();
  const [step, setStep] = useState<Step | null>(screen);
  useEffect(() => { setStep(screen); }, [screen]);
  if (!screen) return null;
  const dismiss = async () => {
    if (busy && step !== "quick" && !(step === "scan" && busy !== "redeem")) return;
    if ((step === "merge" || summary?.phase === "preview") && !await run({ op: "cancel" })) return;
    close();
  };
  return <Dialog open onOpenChange={value => { if (!value) void dismiss(); }}>
    <DialogContent className={`m2-sync-sheet m2-sync-${screen}`}
      onCloseAutoFocus={e => { e.preventDefault(); trigger()?.focus(); }}
      onOpenAutoFocus={e => {
        const safe = (e.currentTarget as HTMLElement).querySelector<HTMLElement>(".m2-sync-safe");
        if (safe) { e.preventDefault(); safe.focus(); }
      }}>
      <Flow key={screen} start={screen} onStep={setStep} />
      <button className="m2-sync-close" aria-label="关闭" type="button" onClick={() => void dismiss()}><X size={18} /></button>
      {error && <p role="alert" className="m2-sync-error">{error}</p>}
      {error && summary?.holder && summary.hasCinema && !summary.enabled && screen !== "roster" && <button type="button" onClick={() => {
        open("roster");
      }} className="m2-sync-safe"><MonitorSmartphone size={16} />查看设备</button>}
      {notice && <p role="status" className="m2-sync-feedback"><Check size={15} />{notice}</p>}
    </DialogContent>
  </Dialog>;
}
