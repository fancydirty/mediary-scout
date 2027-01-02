"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { PRESENCE_ONLINE_WINDOW_MS } from "@media-track/workflow/sync";
import { CLIENT_UPGRADE_MESSAGE, deviceSummary, newerSummary, validTrialEnd, type DeviceSummary } from "../../lib/sync/device-summary";
import type { AccountView, ManagedAction } from "../../lib/sync/v2-actions";
import { useRouter } from "../../lib/use-router";
import { hostPreference } from "../../lib/sync/host-links-client";
import { canCreateHost } from "./sync-payment";

export type SyncScreen = "email" | "scan" | "consent" | "resume-host" | "account" | "downloads" | "quick" | "tv" | "setup-tv" | "connect" | "checkout" | "leave" | "retain" |
  "switch" | "replace" | "wipe" | "delete" | "receipt" | "privacy" | "help" | "roster" | "sharing";
export type RequestAction = ManagedAction | { op: "read" };
export type Status = DeviceSummary | null | undefined;
export type Reply = { ok: true; status: AccountView | null } | { ok: false; code: string };

export const SYNC_STATUS_ENDPOINT = "/api/sync/status";
export const MOBILE_HOST_GUIDE = "请先在电脑或 NAS 上用同一邮箱登录，在「设置 → 多端同步」里设置影院主机。";
const PREPARING_UPLOAD_NOTICE = "已在后台继续加密上传片库…";

function resolveEntranceScope(summary: Status): string | null | undefined {
  if (summary === undefined) return undefined;
  if (summary?.enabled && !summary.expired) return summary.scope;
  return null;
}

export async function fetchSyncStatus(scope: string, signal: AbortSignal): Promise<Response> {
  return fetch(SYNC_STATUS_ENDPOINT, {
    cache: "no-store", credentials: "same-origin", signal,
    headers: { "X-Mediary-Join-View": scope },
  });
}

export async function submitSyncRequest(action: RequestAction, scope?: string, options?: { signal?: AbortSignal }): Promise<Reply> {
  const get = action.op === "read";
  const revoke = action.op === "revoke-quick";
  const signal = options?.signal;
  async function request(): Promise<Reply> {
    const res = await fetch("/api/sync/v2", {
      method: get ? "GET" : revoke ? "DELETE" : "POST", cache: "no-store", credentials: "same-origin",
      redirect: "manual", keepalive: revoke || action.op === "discard-intent",
      headers: { "Content-Type": "application/json", ...(scope ? { "X-Mediary-View": scope } : {}) },
      ...(signal ? { signal } : {}),
      ...(!get && !revoke ? { body: JSON.stringify(action) } : {}),
    });
    if (revoke && res.status === 204) return { ok: true, status: null };
    const data = await res.json();
    if (revoke || !res.ok || !data.ok || !data.status) return { ok: false, code: data.code ?? "sync_unavailable" };
    if (data.status.surface === "mobile" || !data.status.mayRequestOwnDeletion || !validTrialEnd(data.status.trialEndsAt)) {
      delete data.status.trialEndsAt;
    }
    return { ok: true, status: data.status };
  }
  let abort: (() => void) | undefined;
  try {
    if (!signal) return await request();
    signal.throwIfAborted();
    // Also bound a stalled body/transport which fails to settle on abort.
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([request(), cancelled]);
  } catch { return { ok: false, code: "sync_unavailable" }; }
  finally { if (abort) signal?.removeEventListener("abort", abort); }
}

const errors: Record<string, string> = {
  client_upgrade_required: CLIENT_UPGRADE_MESSAGE,
  invalid_email: "请检查邮箱地址。", invalid_input: "请检查输入的内容。",
  invalid_code: "验证码不对，请核对最新邮件。", otp_expired: "验证码已失效，请重新发送。",
  ticket_expired: "二维码已使用或已过期，请让主机重新显示。", mail_unavailable: "邮件暂时无法送达，请稍后再试。",
  rate_limited: "操作较频繁，请稍后再试。", busy: "还有任务正在处理，完成后再试。",
  missing_subtitle: "本机有外挂字幕文件缺失，请恢复文件或移除失效的字幕记录后重试。",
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
  host_preview_unavailable: "当前同步服务还不能预览主机合并范围。更新同步服务后再试，本机片库未改动。",
  cinema_not_ready: "主机还在准备片库，请稍后重新检查。",
  mailbox_full: "影院云端空间已满，无法继续上传。本机待同步内容已保留。",
  drive_not_found: "网盘已变化，请重新打开网盘共享。",
  share_pending: "未能确认共享是否已上传，请重新检查状态。",
  drive_not_shared: "组内没有可用的共享登录，已保留本机登录方式。请在主机检查这个网盘。",
  order_not_queued: "任务已开始或已结束，无法取消。", legacy_library: "请先确认保留本机片库。",
};

export function syncError(code: string) {
  return errors[code] ?? "暂时无法确认同步状态，请检查网络后重试。";
}

type RunOptions = { silent?: boolean; signal?: AbortSignal; expectedScope?: string };
interface AccountActions {
  summary: Status;
  account: AccountView | null;
  busy: string;
  error: string;
  notice: string;
  screen: SyncScreen | null;
  observe: (summary: Status) => void;
  open: (screen: SyncScreen, trigger?: HTMLElement | null, status?: AccountView) => void;
  back: () => void;
  run: (action: RequestAction, options?: RunOptions) => Promise<AccountView | null>;
  close: () => void;
  trigger: () => HTMLElement | null;
  clearMessage: () => void;
  refresh: () => void;
  refreshPresence: () => Promise<void>;
}
const Context = createContext<AccountActions | null>(null);
export const useCinemaAccount = () => useContext(Context)!;

export function resumePreparing({ needsConsent, summary, open, run }: {
  needsConsent: boolean;
  summary: Pick<DeviceSummary, "needsEmail" | "holder">;
  open: AccountActions["open"];
  run: AccountActions["run"];
}) {
  if (needsConsent) {
    open(summary.needsEmail && !summary.holder ? "email" : "consent");
    return;
  }
  return run({ op: "sync" });
}

export const PREPARING_POLL_TIMEOUT_MS = 10_000;

export function preparingActionLabel(localChanged: boolean, needsConsent: boolean): string {
  if (localChanged) return "重新确认并继续";
  if (needsConsent) return "重新确认并上传";
  return "继续完成同步";
}

// During host preparation CinemaBoundary replaces the entire settings tree
// with CinemaLock. Continue the same bounded read while that view is visible.
export function usePreparingPoll(active: boolean) {
  const { screen, busy, run } = useCinemaAccount();
  useEffect(() => {
    if (!active || screen || busy) return;
    let timer: ReturnType<typeof setTimeout>;
    let requestController: AbortController | null = null;
    let disposed = false;
    let reading = false;
    const schedule = () => {
      clearTimeout(timer);
      if (!disposed && !document.hidden && !reading) timer = setTimeout(() => {
        const controller = new AbortController();
        requestController = controller;
        const timeout = setTimeout(() => controller.abort(), PREPARING_POLL_TIMEOUT_MS);
        reading = true;
        void run({ op: "read" }, { silent: true, signal: controller.signal }).finally(() => {
          clearTimeout(timeout);
          if (requestController === controller) requestController = null;
          reading = false;
          schedule();
        });
      }, 3000);
    };
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      disposed = true;
      clearTimeout(timer);
      requestController?.abort();
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [active, busy, screen, run]);
}

export function CinemaAccountProvider({ initial, children }: { initial: Status; children: ReactNode }) {
  const [summary, setSummary] = useState(initial);
  const [account, setAccount] = useState<AccountView | null>(null);
  const [screen, show] = useState<SyncScreen | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const origin = useRef<HTMLElement | null>(null);
  const fromAccount = useRef<{ screen: SyncScreen; focusId?: string | undefined } | null>(null);
  const pending = useRef(false);
  const silentPending = useRef(false);
  const actionSeq = useRef(0);
  const queuedObservations = useRef(new Map<string, DeviceSummary>());
  const current = useRef(initial);
  const router = useRouter();
  const clearMessage = useCallback(() => { setError(""); setNotice(""); }, []);
  const syncPreparingNotice = useCallback((next: DeviceSummary) => {
    if (!(next.phase === "preparing" && next.preparingActive)) {
      setNotice(prev => prev === PREPARING_UPLOAD_NOTICE ? "" : prev);
    }
  }, []);
  const observe = useCallback((next: Status) => {
    const before = current.current;
    if (next === undefined && before) return;
    if (next === null) {
      // A revoked browser cannot wait behind an action or reuse a queued
      // snapshot from its previous login.
      actionSeq.current++;
      queuedObservations.current.clear();
      current.current = null;
      setSummary(null);
      setAccount(null);
      show(null);
      clearMessage();
      return;
    }
    if (pending.current) {
      if (next) {
        const queue = queuedObservations.current;
        const prior = queue.get(next.scope);
        if (!prior || newerSummary(prior, next, next.scope) === next) {
          queue.delete(next.scope);
          queue.set(next.scope, next);
        }
      }
      return;
    }
    if (!next || !before) {
      current.current = next;
      setSummary(next);
      if (next) syncPreparingNotice(next);
      return;
    }
    if (next.scope === before.scope && newerSummary(before, next, before.scope) !== next) return;
    if (next.scope !== before.scope) {
      setAccount(null);
      show(null);
      clearMessage();
      router.refresh();
    }
    current.current = next;
    setSummary(next);
    syncPreparingNotice(next);
  }, [clearMessage, router, syncPreparingNotice]);
  useEffect(() => { observe(initial); }, [initial, observe]);
  // Also erase a retired browser preference while the devices menu is closed.
  const entranceScope = resolveEntranceScope(summary);
  useEffect(() => { if (typeof window !== "undefined" && entranceScope !== undefined) hostPreference(entranceScope); }, [entranceScope]);

  // Access must end even while the tab is hidden or a presence read is in flight.
  useEffect(() => {
    if (!summary || summary.access.view !== "cinema") return;
    const { until } = summary.access;
    const end = Date.now() + Math.max(0, until - summary.serverNow);
    const cutoff = () => {
      if (current.current !== summary || Date.now() < end) return;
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
    const timer = setTimeout(cutoff, Math.max(0, end - Date.now()) + 1);
    document.addEventListener("visibilitychange", cutoff);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", cutoff); };
  }, [summary]);

  const run = useCallback(async (action: RequestAction, options?: RunOptions) => {
    const silent = options?.silent === true;
    const before = current.current;
    // A queued observation can change accounts before a previous action's caller resumes.
    if (before === null || (options?.expectedScope !== undefined && options.expectedScope !== before?.scope)) return null;
    const scope = options?.expectedScope ?? before?.scope;
    if (silent) {
      if (pending.current || silentPending.current) return null;
      // For an account without a cinema, check refreshes /v2/me. A plain
      // read can still hold the pre-payment snapshot across a restart.
      if (action.op !== "read" && !(action.op === "check" && before && canCreateHost(before))) return null;
      const seq = actionSeq.current;
      silentPending.current = true;
      try {
        const reply = await submitSyncRequest(action, scope, options);
        const live = current.current;
        if (actionSeq.current !== seq || live?.scope !== before?.scope) return null;
        if (!reply.ok || !reply.status || (before && reply.status.scope !== before.scope)) return null;
        const next = deviceSummary(reply.status);
        if (live && newerSummary(live, next, before!.scope) !== next) return null;
        current.current = next;
        setSummary(next);
        syncPreparingNotice(next);
        const { proof: _proof, qr: _qr, preview: _preview, hostPreview: _hostPreview, tvPreview: _tv, tvDecision: _decision,
          checkout: _checkout, checkoutPassEnd: _checkoutPassEnd, ...details } = reply.status;
        setAccount(details);
        if (before && (before.access.view === "locked") !== (next.access.view === "locked")) router.refresh();
        return reply.status;
      } finally {
        silentPending.current = false;
      }
    }
    if (pending.current) return null;
    const seq = ++actionSeq.current;
    pending.current = true;
    setBusy(action.op);
    clearMessage();
    try {
      const reply = await submitSyncRequest(action, scope, options);
      const live = current.current;
      if (actionSeq.current !== seq || live?.scope !== before?.scope) return null;
      if (!reply.ok) {
        if (action.op === "drive" && action.mode === "synced" && ["share_pending", "sync_unavailable"].includes(reply.code)) {
          // A lost browser response is ambiguous too. Never display a
          // cached local-only guarantee while re-reading the host's state.
          setAccount(previous => previous && previous.scope === before?.scope ? { ...previous,
            drives: previous.drives.map(d => d.storageId === action.storageId ? { ...d, sharePending: true } : d),
          } : previous);
        }
        const tv = action.op === "tv-preview" || action.op === "tv-decide";
        if (tv && reply.code === "ticket_expired") setError("未确认或已失效，请核对电视上最新的短码。");
        else if (tv && ["assignment_changed", "device_limit_reached", "conflict"].includes(reply.code)) {
          setError("影院设备有变化，请重新输入短码并核对。");
        } else setError(syncError(reply.code));
        if (["assignment_changed", "partition_changed", "device_evicted", "unauthorized", "device_limit_reached"].includes(reply.code)) router.refresh();
        return null;
      }
      if (!reply.status || (action.op === "read" && before && reply.status.scope !== before.scope)) return null;
      // Pairing deliberately returns no control metadata. Only the very same
      // owner and pass can reuse the trial label across this narrow response.
      if ((action.op === "tv-preview" || action.op === "tv-decide") && live?.holder && live.scope === reply.status.scope &&
          live.passEnd === reply.status.passEnd && live.trialEndsAt && reply.status.mayRequestOwnDeletion &&
          reply.status.surface === live.surface) reply.status.trialEndsAt = live.trialEndsAt;
      const next = deviceSummary(reply.status);
      if (live && live.scope === next.scope && newerSummary(live, next, live.scope) !== next) return null;
      current.current = next;
      setSummary(next);
      syncPreparingNotice(next);
      // One-use assets and confirmation handles belong to the active dialog.
      // TV pairing responses intentionally omit account details (email, drives, orders).
      if (action.op !== "tv-preview" && action.op !== "tv-decide") {
        const { proof: _proof, qr: _qr, preview: _preview, hostPreview: _hostPreview, tvPreview: _tv, tvDecision: _decision,
          checkout: _checkout, checkoutPassEnd: _checkoutPassEnd, ...details } = reply.status;
        setAccount(details);
      }
      if (action.op === "sync" && !next.upgradeRequired) {
        if (next.phase === "preparing" && next.preparingActive) {
          setNotice(PREPARING_UPLOAD_NOTICE);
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
      // A committed switch fences all observations from the former partition.
      // Revisions on different installations cannot be compared. Outside this
      // action, an independent observation can still install another scope.
      const live = current.current;
      const queue = queuedObservations.current;
      const queued = live && live.scope !== before?.scope ? queue.get(live.scope) : [...queue.values()].at(-1);
      queue.clear();
      if (queued && actionSeq.current === seq) observe(queued);
    }
  }, [clearMessage, observe, router, syncPreparingNotice]);

  const lastPresence = useRef<{ scope: string; at: number; read: Promise<void> } | null>(null);
  const refreshPresence = useCallback(async () => {
    const live = current.current;
    if (!live?.enabled || live.phase !== "mounted" || document.hidden || navigator.onLine === false) return;
    const last = lastPresence.current;
    if (last?.scope === live.scope && (silentPending.current || Date.now() - last.at < 1000)) return last.read;
    const read = run({ op: "read" }, { silent: true, signal: AbortSignal.timeout(8000) }).then(() => {});
    lastPresence.current = { scope: live.scope, at: Date.now(), read };
    await read;
  }, [run]);

  useEffect(() => {
    if (!summary?.enabled || summary.phase !== "mounted") return;
    const captured = Date.now();
    const stale = summary.fresh && summary.observedAt != null
      ? captured + Math.max(0, summary.observedAt + PRESENCE_ONLINE_WINDOW_MS - summary.serverNow) : Infinity;
    const check = () => {
      if (document.hidden || current.current !== summary) return;
      void refreshPresence().then(() => {
        // A successful read (or activity snapshot) installs its own server-clock
        // verdict. Only age out the unchanged snapshot on failure.
        if (current.current !== summary || Date.now() <= stale || pending.current || silentPending.current) return;
        const next: DeviceSummary = { ...summary, serverNow: summary.serverNow + Date.now() - captured, fresh: false,
          canIssue: false, canAddTv: false, roster: summary.roster.map(r => ({ ...r, presence: "unknown" })) };
        current.current = next;
        setSummary(next);
      });
    };
    const timer = Number.isFinite(stale) ? setTimeout(check, stale - captured + 1) : undefined;
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
    };
  }, [summary, refreshPresence]);

  function open(next: SyncScreen, trigger?: HTMLElement | null, status?: AccountView) {
    const live = current.current;
    if (status && live && status.scope === live.scope &&
      (status.revision >= live.revision || (status.detailsRevision && status.detailsRevision === live.detailsRevision))) {
      setAccount(status);
    }
    fromAccount.current = screen === "account"
      ? { screen: next, focusId: trigger?.id || (document.activeElement instanceof HTMLElement ? document.activeElement.id : undefined) }
      : null;
    if (!screen) origin.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    clearMessage();
    show(next);
  }
  const close = useCallback(() => {
    fromAccount.current = null;
    show(null);
    clearMessage();
  }, [clearMessage]);

  function back() {
    const previous = fromAccount.current;
    if (!previous) { close(); return; }
    fromAccount.current = null;
    clearMessage();
    show("account");
    const targetId = previous.focusId || ("sync-account-" + previous.screen);
    requestAnimationFrame(() => document.getElementById(targetId)?.focus({ preventScroll: true }));
  }

  return <Context.Provider value={{ summary, account, screen, busy, error, notice, observe, open, close, back, clearMessage,
    run, refreshPresence, trigger: () => origin.current, refresh: router.refresh }}>
    {children}
  </Context.Provider>;
}
