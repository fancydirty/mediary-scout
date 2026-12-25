"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { PRESENCE_ONLINE_WINDOW_MS } from "@media-track/workflow/sync";
import { CLIENT_UPGRADE_MESSAGE, deviceSummary, newerSummary, type DeviceSummary } from "../../lib/sync/device-summary";
import type { AccountView, ManagedAction } from "../../lib/sync/v2-actions";
import { useRouter } from "../../lib/use-router";

export type SyncScreen = "email" | "scan" | "consent" | "account" | "quick" | "tv" | "checkout" | "leave" | "retain" |
  "switch" | "replace" | "wipe" | "delete" | "receipt" | "privacy" | "help" | "roster";
export type RequestAction = ManagedAction | { op: "read" };
export type Status = DeviceSummary | null | undefined;
export type Reply = { ok: true; status: AccountView | null } | { ok: false; code: string };

export async function submitSyncRequest(action: RequestAction, scope?: string): Promise<Reply> {
  const get = action.op === "read";
  const revoke = action.op === "revoke-quick";
  try {
    const res = await fetch("/api/sync/v2", {
      method: get ? "GET" : revoke ? "DELETE" : "POST", cache: "no-store", credentials: "same-origin",
      redirect: "manual", keepalive: revoke || action.op === "discard-intent",
      headers: { "Content-Type": "application/json", ...(scope ? { "X-Mediary-View": scope } : {}) },
      ...(!get && !revoke ? { body: JSON.stringify(action) } : {}),
    });
    if (revoke && res.status === 204) return { ok: true, status: null };
    const data = await res.json();
    if (!res.ok || !data.ok || !data.status) return { ok: false, code: data.code ?? "sync_unavailable" };
    return { ok: true, status: data.status };
  } catch { return { ok: false, code: "sync_unavailable" }; }
}

const errors: Record<string, string> = {
  client_upgrade_required: CLIENT_UPGRADE_MESSAGE,
  invalid_email: "请检查邮箱地址。", invalid_input: "请检查输入的内容。",
  invalid_code: "验证码不对，请核对最新邮件。", otp_expired: "验证码已失效，请重新发送。",
  ticket_expired: "二维码已使用或已过期，请让主机重新显示。", mail_unavailable: "邮件暂时无法送达，请稍后再试。",
  rate_limited: "操作较频繁，请稍后再试。", busy: "还有任务正在处理，完成后再试。",
  missing_lease_pins: "当前版本尚未配置同步验证，单机功能照常可用。",
  email_required: "请先验证影院持有人的邮箱。", unauthorized: "登录已失效，请重新验证邮箱。",
  forbidden: "这台设备无权执行此操作。", challenge_required: "请重新发送邮箱验证码。",
  intent_expired: "本次验证已失效，请重新验证邮箱。", drive_consent_required: "网盘有变化，请重新确认登录方式。",
  partition_changed: "当前影院已切换，请重新打开。", local_changed: "本机数据有变化，请重新检查。",
  assignment_changed: "主机已变更，请重新检查状态。", device_evicted: "这台设备已移出影院。",
  device_limit_reached: "影院已有 5 台设备。请先移除一台不再使用的设备。",
  preview_required: "本机已有片库或网盘。请先保留原库并确认加入范围。",
  preview_changed: "片库有变化，请刷新合并预览。", already_exists: "已找到这座影院，请重新检查状态。",
  drain_required: "请先在原主机选择这台电脑并确认移交。旧主机失联时可使用故障接管。",
  invalid_target: "请确认目标电脑已用邮箱登录并且在线。", needs_host: "等主机准备好后再试。",
  insufficient_space: "本机剩余空间不足，尚未切换主机。", leave_before_switch: "请使用当前影院的邮箱，切换账号前请先退出。",
  cinema_wiping: "正在清理云端数据，请稍后再试。", payment_required: "同步已暂停，请重新检查状态。",
  receipt_unavailable: "本机已没有可查询的回执。", incomplete_snapshot: "同步尚未完成，请稍后再试。",
  order_not_queued: "任务已开始或已结束，无法取消。", legacy_library: "请先确认保留本机片库。",
};

export function syncError(code: string) {
  return errors[code] ?? "暂时无法确认同步状态，请检查网络后重试。";
}

interface AccountActions {
  summary: Status;
  account: AccountView | null;
  busy: string;
  error: string;
  notice: string;
  screen: SyncScreen | null;
  observe: (summary: Status) => void;
  open: (screen: SyncScreen, trigger?: HTMLElement | null) => void;
  run: (action: RequestAction, options?: { silent?: boolean }) => Promise<AccountView | null>;
  close: () => void;
  trigger: () => HTMLElement | null;
  clearMessage: () => void;
  refresh: () => void;
}
const Context = createContext<AccountActions | null>(null);
export const useCinemaAccount = () => useContext(Context)!;

export function CinemaAccountProvider({ initial, children }: { initial: Status; children: ReactNode }) {
  const [summary, setSummary] = useState(initial);
  const [account, setAccount] = useState<AccountView | null>(null);
  const [screen, show] = useState<SyncScreen | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const origin = useRef<HTMLElement | null>(null);
  const pending = useRef(false);
  const silentPending = useRef(false);
  const actionSeq = useRef(0);
  const queuedObservation = useRef<Status>(undefined);
  const current = useRef(initial);
  const router = useRouter();
  const clearMessage = useCallback(() => { setError(""); setNotice(""); }, []);
  const observe = useCallback((next: Status) => {
    const before = current.current;
    if (next === undefined && before) return;
    if (pending.current) {
      if (next && (!queuedObservation.current || next.revision >= queuedObservation.current.revision)) {
        queuedObservation.current = next;
      }
      return;
    }
    if (!next || !before) {
      current.current = next;
      setSummary(next);
      if (next === null) { setAccount(null); show(null); }
      return;
    }
    if (next.revision < before.revision) return;
    if (next.scope !== before.scope) {
      setAccount(null);
      show(null);
      clearMessage();
      router.refresh();
    }
    current.current = next;
    setSummary(next);
  }, [clearMessage, router]);
  useEffect(() => { observe(initial); }, [initial, observe]);

  // An existing activity refresh supplies updates. A one-shot local cutoff
  // also protects a viewer while the browser is disconnected or suspended.
  useEffect(() => {
    if (!summary || summary.access.view !== "cinema") return;
    const { until } = summary.access;
    const captured = Date.now();
    const end = captured + Math.max(0, until - summary.serverNow);
    const stale = summary.fresh && summary.observedAt != null
      ? captured + Math.max(1, summary.observedAt + PRESENCE_ONLINE_WINDOW_MS + 1 - summary.serverNow) : Infinity;
    const cutoff = () => {
      if (current.current !== summary) return;
      if (Date.now() < end) {
        if (Date.now() >= stale) {
          const next: DeviceSummary = { ...summary, serverNow: summary.serverNow + Date.now() - captured, fresh: false,
            canIssue: false, canAddTv: false, roster: summary.roster.map(r => ({ ...r, presence: "unknown" })) };
          current.current = next;
          setSummary(next);
        }
        return;
      }
      const expired = summary.passEnd != null && until >= summary.passEnd;
      const host = summary.role === "host";
      const next: DeviceSummary = { ...summary, active: false, fresh: false, canIssue: false, canAddTv: false, expired,
        serverNow: until, roster: [], used: 0, access: host
          ? { view: "solo", scope: "current-host", cloud: false }
          : { view: "locked", cause: expired ? "expired" : "recheck" } };
      current.current = next;
      setSummary(next);
      setAccount(null);
      show(null);
    };
    const timer = setTimeout(cutoff, Math.max(0, Math.min(stale, end) - Date.now()) + 1);
    document.addEventListener("visibilitychange", cutoff);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", cutoff); };
  }, [summary]);

  const run = useCallback(async (action: RequestAction, options?: { silent?: boolean }) => {
    const silent = options?.silent === true && action.op === "read";
    if (current.current === null) return null;
    if (silent) {
      if (pending.current || silentPending.current) return null;
      const before = current.current;
      const seq = actionSeq.current;
      silentPending.current = true;
      try {
        const reply = await submitSyncRequest(action, before?.scope);
        const live = current.current;
        if (actionSeq.current !== seq || live?.scope !== before?.scope) return null;
        if (!reply.ok || !reply.status) return null;
        const next = deviceSummary(reply.status);
        if (live && newerSummary(live, next, before!.scope) !== next) return null;
        current.current = next;
        setSummary(next);
        const { proof: _proof, qr: _qr, preview: _preview, tvPreview: _tv, tvDecision: _decision,
          checkout: _checkout, checkoutPassEnd: _checkoutPassEnd, ...details } = reply.status;
        setAccount(details);
        if (before && (before.access.view === "locked") !== (next.access.view === "locked")) router.refresh();
        return reply.status;
      } finally {
        silentPending.current = false;
      }
    }
    if (pending.current) return null;
    const before = current.current;
    actionSeq.current += 1;
    pending.current = true;
    setBusy(action.op);
    clearMessage();
    try {
      const reply = await submitSyncRequest(action, before?.scope);
      const live = current.current;
      if (live?.scope !== before?.scope) return null;
      if (!reply.ok) {
        const tv = action.op === "tv-preview" || action.op === "tv-decide";
        if (tv && reply.code === "ticket_expired") setError("未确认或已失效，请核对电视上最新的短码。");
        else if (tv && ["assignment_changed", "device_limit_reached", "conflict"].includes(reply.code)) {
          setError("影院设备有变化，请重新输入短码并核对。");
        } else setError(syncError(reply.code));
        if (["assignment_changed", "partition_changed", "device_evicted", "unauthorized", "device_limit_reached"].includes(reply.code)) router.refresh();
        return null;
      }
      if (!reply.status) return null;
      const next = deviceSummary(reply.status);
      if (live && newerSummary(live, next, before!.scope) !== next) return null;
      current.current = next;
      setSummary(next);
      // One-use assets and confirmation handles belong to the active dialog.
      // TV pairing responses intentionally omit account details (email, drives, orders).
      if (action.op !== "tv-preview" && action.op !== "tv-decide") {
        const { proof: _proof, qr: _qr, preview: _preview, tvPreview: _tv, tvDecision: _decision,
          checkout: _checkout, checkoutPassEnd: _checkoutPassEnd, ...details } = reply.status;
        setAccount(details);
      }
      if (action.op === "sync" && !next.upgradeRequired) {
        if (next.phase === "preparing" && next.preparingActive) {
          setNotice("已在后台继续加密上传片库…");
        } else {
          setNotice(next.active && next.fresh ? "已同步，内容是最新的" : "未能同步，正在显示上次的设备记录。");
        }
      }
      if (action.op === "check" && next.access.view === "locked" && !next.upgradeRequired) {
        setNotice(next.expired ? "同步仍处于暂停状态。" : "暂时无法确认影院状态。");
      }
      if (before && (before.access.view === "locked") !== (next.access.view === "locked")) router.refresh();
      return reply.status;
    } finally {
      pending.current = false;
      setBusy("");
      const queued = queuedObservation.current;
      queuedObservation.current = undefined;
      if (queued) {
        const live = current.current;
        if (!live || live.scope !== queued.scope || newerSummary(live, queued, live.scope) === queued) {
          observe(queued);
        }
      }
    }
  }, [clearMessage, observe, router]);

  function open(next: SyncScreen, trigger?: HTMLElement | null) {
    if (!screen) origin.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    clearMessage();
    show(next);
  }
  const close = useCallback(() => {
    show(null);
    clearMessage();
  }, [clearMessage]);

  return <Context.Provider value={{ summary, account, screen, busy, error, notice, observe, open, close, clearMessage,
    run, trigger: () => origin.current, refresh: router.refresh }}>
    {children}
  </Context.Provider>;
}
