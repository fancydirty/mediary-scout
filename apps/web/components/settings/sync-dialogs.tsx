"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Check, ChevronRight, Mail, MonitorSmartphone, RefreshCw, ShieldCheck } from "lucide-react";
import { classifyDevicePresence, PRESENCE_ONLINE_WINDOW_MS } from "@media-track/workflow/sync";
import { Button } from "../ui/button";
import { ClientDownloadsPage } from "../client-downloads";
import { SyncLine, SyncPage as Summary, SyncSheet } from "./sync-ui";
import { DriveChoices, DriveSharing, ManageCinema } from "./sync-management";
import type { AccountView, DriveChoice, ManagedAction } from "../../lib/sync/v2-actions";
import { getDesktopBridge } from "../../lib/desktop-player";
import type { SyncDriveCredentialMode } from "../../lib/sync-types";
import { EmailCode } from "./sync-otp";
import { QuickLoginCode, QuickLoginScanner } from "./quick-login";
import { fetchSyncStatus, MOBILE_HOST_GUIDE, resumePreparing, submitSyncRequest, syncError, useCinemaAccount, type SyncScreen } from "./sync-client";
import { canCreateHost, checkoutTarget, needsHostSetup, PASS_PLANS, paymentConfirmed, trialUsed,
  TRIAL_SETUP, TRIAL_STARTED, TRIAL_USED, watchPayment, type PassPlan } from "./sync-payment";
import { SyncRoster } from "./sync-roster";
import { TvPairingDialog } from "./sync-tv";
import { deviceSummary, isTrialOnly, type DeviceSummary } from "../../lib/sync/device-summary";

export { DriveChoices, driveName, leaveLabel } from "./sync-management";
type Modes = Record<string, SyncDriveCredentialMode>;

export function joinProgressLabel(progress?: DeviceSummary["syncProgress"]) {
  if (!progress?.pulled) return "正在验证席位并连接影院…";
  const stage = progress.hasMore ? "正在同步加密片库" : "正在挂载片库";
  return `${stage} · 已接收 ${progress.pulled.toLocaleString("zh-CN")} 条记录…`;
}

export function watchJoinProgress(scope: string, publish: (value: NonNullable<DeviceSummary["syncProgress"]>) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout>;
  let last: DeviceSummary["syncProgress"];
  function stop() {
    controller.abort();
    clearTimeout(timer);
    if (typeof window !== "undefined") window.removeEventListener("pagehide", stop);
  }
  async function poll() {
    try {
      const res = await fetchSyncStatus(scope, signal);
      if (res.status === 409 || res.status === 401 || res.status === 403) return stop();
      const data = res.ok && await res.json();
      const next = data?.status?.syncProgress;
      if (!signal.aborted && data.ok && Number.isSafeInteger(next?.pulled) && next.pulled >= 0 && typeof next.hasMore === "boolean") {
        if (!last || next.pulled > last.pulled || (next.pulled === last.pulled && last.hasMore && !next.hasMore)) {
          last = { pulled: next.pulled, hasMore: next.hasMore };
          publish(last);
        }
      }
    } catch { /* A missed status sample does not fail the join. */ }
    if (!signal.aborted) timer = setTimeout(() => { void poll(); }, 350);
  }
  if (typeof window !== "undefined") window.addEventListener("pagehide", stop);
  void poll();
  return stop;
}

function JoinProgress({ scope }: { scope: string }) {
  const [progress, setProgress] = useState<DeviceSummary["syncProgress"]>();
  useEffect(() => watchJoinProgress(scope, setProgress), [scope]);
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

type Step = SyncScreen | "android-download" | "otp" | "switch-otp" | "merge" | "final" | "waiting" | "uploading" | "tv-ready" | "done";

function tvStep(s: DeviceSummary): Step {
  if (s.surface === "mobile" || s.upgradeRequired) return "tv-ready";
  if (s.legacy) return "retain";
  if (s.phase === "preparing" && s.role === "host") return "uploading";
  if (!s.holder) return "email";
  if (s.accountState === "wiping" || (!s.enabled && s.accountState === "preparing")) return "waiting";
  if (s.mayBill && (trialUsed(s) || s.expired)) return "checkout";
  return s.enabled ? "tv-ready" : "consent";
}

export function resolveUnjoinedHostAction(
  data: Pick<AccountView, "enabled" | "hasCinema" | "phase" | "role" | "surface" | "accountState" | "hasLocalLibrary" | "hasLocalDrives" | "drives" | "preparingError" | "epoch" | "mergePending">,
  replaceHost = false,
): "start" | "join-viewer" | "preview" | "switch" | "sync" {
  const resumingPreparingHost = data.phase === "preparing" && data.role === "host";
  if (resumingPreparingHost && (data.mergePending || data.preparingError === "local_changed")) return "preview";
  if (resumingPreparingHost && (data.epoch ?? 0) > 1 && data.preparingError === "incomplete_snapshot") return "sync";
  if (!data.hasCinema || resumingPreparingHost) return "start";
  if (data.surface === "nas" || data.accountState === "needs_host" || replaceHost) {
    const unjoinedWithLocal = !data.enabled && (data.hasLocalLibrary || data.hasLocalDrives || data.drives.length > 0);
    return unjoinedWithLocal ? "preview" : "switch";
  }
  return "join-viewer";
}

export function resolveHostImportPlan(
  plan: "handoff" | "takeover" | "replace",
  enabled: boolean,
  used: number,
  limit: number,
): "takeover" | "replace" {
  return plan === "replace" || (!enabled && used >= limit) ? "replace" : "takeover";
}

export function consentSignature(drives: readonly DriveChoice[], modes: Modes, hasCinema: boolean) {
  const sorted = drives.map(d => [d.storageId, d.provider, d.label, modes[d.storageId] ?? d.mode] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify({ hasCinema: Boolean(hasCinema), drives: sorted });
}
export function hostPreviewMatchesApproval(
  approvedDrives: readonly DriveChoice[],
  approvedModes: Modes,
  approvedSignature: string,
  returned: Pick<AccountView, "drives" | "hasCinema">,
): boolean {
  const expectedIds = JSON.stringify(approvedDrives.map(d => d.storageId).sort());
  const returnedIds = JSON.stringify(returned.drives.map(d => d.storageId).sort());
  if (returnedIds !== expectedIds) return false;
  return consentSignature(returned.drives, approvedModes, Boolean(returned.hasCinema)) === approvedSignature;
}
export const MAX_SILENT_REFRESH_RETRIES = 3;
export interface SilentRefreshState {
  inFlight: string | null;
  settled: string | null;
  settledAccountKey?: string | null;
  attempts: Map<string, number>;
}
export function dialogAccountKey(account: AccountView | null): string | null {
  return account ? `${account.scope}:${account.revision}:${account.detailsRevision ?? ""}` : null;
}
export function nextSilentRefreshAttempt(
  read: boolean,
  summary: DeviceSummary | null | undefined,
  account: AccountView | null,
  state: SilentRefreshState,
): { token: string; attempt: number } | null {
  if (state.inFlight !== null) return null;
  const currentKey = dialogAccountKey(account);
  if (state.settled !== null && state.settledAccountKey !== undefined && state.settledAccountKey !== currentKey) {
    state.settled = null;
    state.settledAccountKey = null;
  }
  const token = shouldRefreshDialogAccount(read, summary, account, state.settled);
  if (!token) return null;
  const attempt = (state.attempts.get(token) ?? 0) + 1;
  if (attempt > MAX_SILENT_REFRESH_RETRIES) return null;
  return { token, attempt };
}
export function shouldRefreshDialogAccount(
  read: boolean,
  summary: DeviceSummary | null | undefined,
  account: AccountView | null,
  lastRequestedRevision: string | null,
): string | null {
  if (!read || !summary?.detailsRevision || !account) return null;
  if (summary.scope !== account.scope) return null;
  if (summary.detailsRevision === account.detailsRevision) return null;
  const token = `${summary.scope}:${summary.detailsRevision}`;
  return lastRequestedRevision === token ? null : token;
}
export function staleSyncSuccess(step: Step, summary: DeviceSummary | null | undefined) {
  return step === "done" && (!summary?.active || summary.expired || !summary.passEnd ||
    summary.passEnd <= summary.serverNow || summary.accountState === "expired" || summary.accountState === "evicted");
}

function Flow({ start, onStep }: { start: SyncScreen; onStep?: (step: Step) => void }) {
  const { summary: s, account, run, busy, close, back, open, refresh, clearMessage, error } = useCinemaAccount();
  const setupTv = start === "setup-tv";
  const [step, changeState] = useState<Step>(() => setupTv && s ? tvStep(s) : start);
  const change = (next: Step) => { changeState(next); onStep?.(next); };
  const [email, edit] = useState("");
  const [resendAt, resend] = useState(0);
  const [modes, setModes] = useState<Modes>({});
  const [consentedSignature, setConsentedSignature] = useState<string | null>(null);
  const [duration, setDuration] = useState<PassPlan>("year");
  const [previousEnd, setPreviousEnd] = useState<number | null>(null);
  const [launchError, setLaunchError] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const [pollError, setPollError] = useState(false);
  const [uploadTick, setUploadTick] = useState(0);
  const [approvedStart, setApprovedStart] = useState<{ scope: string; signature: string; modes: Modes } | null>(null);
  const wasPendingAccount = useRef(false);
  const [plan, select] = useState<"handoff" | "takeover" | "replace">(start === "replace" ? "replace" : "handoff");
  const [preview, setPreview] = useState<AccountView["preview"]>();
  const [hostPreview, setHostPreview] = useState<AccountView["hostPreview"]>();
  const [hostApprovedModes, setHostApprovedModes] = useState<Modes>({});
  const [hostImport, setHostImport] = useState<Extract<ManagedAction, { op: "switch" }>["hostImport"]>();
  const refreshState = useRef<SilentRefreshState>({ inFlight: null, settled: null, attempts: new Map() });
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [refreshTick, setRefreshTick] = useState(0);
  const proof = useRef<{ id: string; scope: string } | null>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const read = (setupTv && !!s?.holder && step !== "tv-ready") || start === "consent" || start === "resume-host" || start === "wipe" || start === "delete" || start === "switch" || start === "replace" ||
    start === "account" || start === "roster" || start === "checkout" || start === "sharing";
  const loadingHost = (step === "resume-host" || (setupTv && step === "consent")) && s && needsHostSetup(s) &&
    (!account || account.scope !== s.scope || account.passEnd !== s.passEnd || !account.mayRequestOwnDeletion);
  const active = useRef(true);
  const disabled = !!busy;
  const progress = s && ["join-viewer", "preview", "join", "redeem"].includes(busy) && <JoinProgress key={busy + s.scope} scope={s.scope} />;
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
      const loadReplacePreview = start === "replace" && !!s && !s.enabled && s.phase === "account" &&
        s.holder && s.hasCinema && s.surface === "desktop" && s.accountState !== "needs_host" &&
        !hostImport && (s.passEnd ?? 0) > s.serverNow;
      if (loadReplacePreview) void run({ op: "preview", replaceHost: true });
      else if (read && (!account || loadingHost || start === "roster" || start === "replace")) {
        void run({ op: start === "roster" ? "roster" : "read" });
      }
    }, 0);
    return () => {
      active.current = false;
      clearTimeout(timer);
      if (retryTimer.current) clearTimeout(retryTimer.current);
      const issued = proof.current;
      if (issued) void submitDiscard(issued);
    };
  }, []);

  useEffect(() => {
    if (busy) return;
    const next = nextSilentRefreshAttempt(read, s, account, refreshState.current);
    if (!next) return;
    const tracker = refreshState.current;
    tracker.inFlight = next.token;
    tracker.attempts.set(next.token, next.attempt);
    void run({ op: "read" }, { silent: true }).then(result => {
      if (tracker.inFlight === next.token) tracker.inFlight = null;
      if (!active.current) return;
      if (result) {
        tracker.settled = next.token;
        tracker.settledAccountKey = dialogAccountKey(result);
        tracker.attempts.delete(next.token);
        return;
      }
      if (next.attempt < MAX_SILENT_REFRESH_RETRIES) {
        if (retryTimer.current) clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(() => {
          retryTimer.current = undefined;
          if (active.current) setRefreshTick(n => n + 1);
        }, 500 * 2 ** (next.attempt - 1));
      }
    });
  }, [read, s, account, busy, run, refreshTick]);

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
    if (setupTv) {
      change("tv-ready");
      return;
    }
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
  // A successful switch consumed the intent and revoked control. Its old
  // dialog may still be open when we need an ordinary owner login.
  const preparingHost = s.phase === "preparing" && s.role === "host";
  const sensitive = remove || start === "wipe" || (!preparingHost && (step === "switch" || step === "replace" || step === "switch-otp"));
  const purpose = remove ? "delete_account" : start === "wipe" ? "wipe_cinema" : "switch_host";
  const drives = account?.drives ?? [];
  const choices = Object.fromEntries(drives.map(d => [d.storageId, modes[d.storageId] ?? d.mode]));
  const currentConsent = consentSignature(drives, modes, Boolean(account?.hasCinema));
  const driveIdsKey = JSON.stringify(drives.map(d => d.storageId).sort());
  const consent = consentedSignature !== null && consentedSignature === currentConsent;
  const home = (data: AccountView) => {
    if (data.enabled && data.phase === "mounted") {
      if (setupTv) { change("tv-ready"); return; }
      if (window.location.pathname === "/welcome") window.location.replace("/");
      else { close(); refresh(); }
    }
  };
  const cancel = async () => {
    if (s.phase === "preview" && (step === "merge" || step === "consent" || step === "resume-host")) {
      if (!await run({ op: "cancel" })) return;
    }
    back();
  };

  async function send() {
    const data = await run(sensitive ? { op: "challenge", purpose } : { op: "send", email: email.trim() });
    if (!data || !active.current) return;
    const waitMs = data.resendAt && data.serverNow ? Math.max(0, data.resendAt - data.serverNow) : 60_000;
    resend(Date.now() + waitMs);
    change(sensitive && purpose === "switch_host" ? "switch-otp" : "otp");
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
      const result = await run({ op: "switch", mode: plan, confirm: true, code, ...(hostImport && { hostImport }) });
      if (result) {
        if (result.phase === "preparing") { setUploadTick(0); change("uploading"); }
        else home(result);
      }
    } else {
      const data = await run({ op: "verify", code });
      if (!data || !active.current) return;
      if (data.enabled && data.phase === "preparing" && (data.preparingError === "incomplete_snapshot" || data.preparingError === "local_changed")) {
        change("consent");
        return;
      }
      if (setupTv) {
        if (data.enabled && data.phase === "mounted") {
          const checked = await run({ op: "check" }, { expectedScope: data.scope });
          if (!active.current) return;
          change(checked ? tvStep(deviceSummary(checked)) : "tv-ready");
        } else change(tvStep(deviceSummary(data)));
        return;
      }
      if (data.enabled) {
        const checked = await run({ op: "check" });
        if (checked && (start === "tv" || start === "quick")) change(start);
        else if (checked) { close(); refresh(); }
        else if (active.current) change("account");
      } else if (mobile) { close(); refresh(); }
      else if (data.accountState === "wiping" || data.accountState === "preparing") change("waiting");
      else change(data.mayBill && trialUsed(deviceSummary(data)) ? "checkout" : "consent");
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
    setCheckoutUrl(null);
    // Electron denies renderer windows even when it forwards the HTTPS URL
    // to the OS. Only a regular browser can reserve a tab during activation.
    const desktop = getDesktopBridge()?.isDesktop === true;
    let tab: Window | null = null;
    try {
      if (!desktop) tab = window.open("about:blank", "_blank");
      if (tab) tab.opener = null;
    } catch {
      tab?.close();
      tab = null;
    }
    const data = await run({ op: "checkout", plan: duration });
    if (!active.current || !data?.mayBill || data.surface === "mobile" ||
        !data.checkout || !checkoutTarget(data.checkout, duration)) {
      tab?.close();
      if (active.current && data) setLaunchError(true);
      return;
    }
    if (!data.enabled && paymentConfirmed(previousEnd ?? s?.passEnd ?? 0, data.passEnd, data.serverNow)) {
      tab?.close();
      await continueAfterCheck(data);
      return;
    }
    if (data.enabled && previousEnd !== null && paymentConfirmed(previousEnd, data.checkoutPassEnd ?? null, data.serverNow)) {
      tab?.close();
      await recheck();
      return;
    }
    const validatedUrl = data.checkout;
    try {
      if (tab && !tab.closed) {
        tab.location.replace(validatedUrl);
      } else {
        const openedWindow = window.open(validatedUrl, "_blank", "noopener,noreferrer");
        if (!desktop && !openedWindow) setCheckoutUrl(validatedUrl);
      }
    } catch {
      tab?.close();
      setCheckoutUrl(validatedUrl);
    }
    setPreviousEnd(previous => previous ?? data.checkoutPassEnd ?? data.passEnd ?? 0);
    change("waiting");
  }

  const replacingHost = plan === "replace";
  async function join(data: AccountView, approved = choices) {
    const nextAction = resolveUnjoinedHostAction(data, replacingHost);
    if (nextAction === "switch") {
      if (setupTv) change(replacingHost ? "replace" : "switch");
      else open(replacingHost ? "replace" : "switch");
      return;
    }
    const approvedSignature = consentedSignature ?? consentSignature(data.drives, approved, Boolean(data.hasCinema));
    const options = { expectedScope: data.scope };
    let result: AccountView | null;
    if (nextAction === "start") result = await run({ op: "start", driveModes: approved }, options);
    else if (nextAction === "preview") result = await run({ op: "preview", driveModes: approved, ...(replacingHost && { replaceHost: true }) }, options);
    else if (nextAction === "sync") result = await run({ op: "sync" });
    else result = await run({ op: "join-viewer" });
    if (!result || !active.current) return;
    if (nextAction === "start" && result.phase === "preparing") {
      // Starting creates a partition. Only that preparation can reuse this approval.
      setApprovedStart({ scope: result.scope, signature: consentSignature(data.drives, approved, false), modes: { ...approved } });
    }
    if (result.hostPreview) {
      if (!hostPreviewMatchesApproval(data.drives, approved, approvedSignature, result)) {
        setConsentedSignature(null);
        setHostPreview(undefined);
        setHostImport(undefined);
        setHostApprovedModes({});
        change("consent");
        return;
      }
      setHostApprovedModes({ ...approved });
      setHostPreview(result.hostPreview);
      change("merge");
    } else if (result.preview) {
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
    else if (!setupTv && previousEnd !== null && result.enabled && result.phase === "mounted") change("done");
    else home(result);
  }

  async function recheck(approval?: string) {
    setPollError(false);
    const result = await run({ op: "check" }, { signal: AbortSignal.timeout(15_000) });
    if (!result || !active.current) return;
    await continueAfterCheck(result, approval);
  }

  async function continueAfterCheck(result: AccountView, approval = consent ? consentedSignature : null) {
    if (result.enabled) {
      if (setupTv && (previousEnd === null || paymentConfirmed(previousEnd, result.passEnd, result.serverNow))) {
        setCheckoutUrl(null);
        change(tvStep(deviceSummary(result)));
        return;
      }
      if (result.access.view === "cinema" && (previousEnd === null ||
          paymentConfirmed(previousEnd, result.passEnd, result.serverNow))) {
        if (previousEnd !== null) { setCheckoutUrl(null); change("done"); }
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
      setCheckoutUrl(null);
      change("consent");
      // A pass is not permission to share a new drive, change accounts or
      // join a cinema created on a different host during checkout.
      if (result.scope === s?.scope && result.surface === s.surface && !mobile && result.mayRequestOwnDeletion &&
          !result.upgradeRequired && approval && approval === consentSignature(result.drives, modes, Boolean(result.hasCinema))) {
        const approvedForResult = Object.fromEntries(result.drives.map(d => [d.storageId, modes[d.storageId] ?? d.mode]));
        await join(result, approvedForResult);
      } else {
        setConsentedSignature(null);
      }
    } else if (previousEnd === null && !mobile && result.mayBill && trialUsed(deviceSummary(result))) {
      change("checkout");
    } else if (step === "resume-host" || mobile) {
      setConsentedSignature(null);
      change("consent");
    } else if (wasPendingAccount.current && previousEnd === null) {
      wasPendingAccount.current = false;
      change("consent");
    } else change("waiting");
  }

  const cancelButton = (title: string) => <button type="button" ref={safe} data-safe className="m2-sync-safe"
    disabled={disabled} onClick={() => void cancel()}>{title}</button>;
  const safeAction = remove ? "保留账号" : "取消";
  switch (step) {
    case "downloads": return <ClientDownloadsPage />;
    // Leaving QuickLoginCode unmounts it and revokes the old ticket. Going
    // back still requires the current host permission and a fresh issue.
    case "android-download": return <ClientDownloadsPage back={() => change("quick")} />;
    case "account": return <ManageCinema s={s} />;
    case "sharing": {
      if (!s.holder || !account || account.scope !== s.scope || !account.mayRequestOwnDeletion) {
        return <Summary title="网盘共享"
          body={error ? "暂时无法读取，请稍后重试。" : "正在核对影院状态…"}>
          {error && <Button onClick={() => void run({ op: "read" })}>重新读取</Button>}
        </Summary>;
      }
      return <DriveSharing account={account} />;
    }
    case "setup-tv": case "tv-ready": case "tv": return <TvPairingDialog
      verify={() => { clearMessage(); change("email"); }} recheck={() => void recheck()} />;
    case "connect": return <Summary title="连接手机或电视"
      body="手机或平板可扫描主机「影院设备」里的二维码，或用同一邮箱登录；客厅电视用短码连接。">
      {s.role === "host" && <Button disabled={disabled} onClick={async () => {
        const result = await run({ op: "check" });
        if (!result || !active.current) return;
        const latest = deviceSummary(result);
        if (latest.canIssue) open("quick");
        else if (latest.canAddTv) open("setup-tv");
      }}>重新检查状态</Button>}
      <button className="m2-sync-safe" onClick={() => open("downloads")}>下载客户端</button>
    </Summary>;
    case "quick": {
      if (s.canIssue) return <QuickLoginCode onDownload={() => change("android-download")} />;
      const verify = s.canAddTv && s.used < s.limit && !s.holder;
      let quickBody = "请确认主机在线且同步已启用。";
      if (verify) quickBody = "请先验证影院持有人的邮箱，再显示二维码。";
      else if (s.used >= s.limit) quickBody = "影院设备已满，请先移除不再使用的设备。";
      return <Summary title="快捷登录" body={quickBody}
        footer={<Button onClick={verify ? () => change("email") : close}>{verify ? "验证邮箱" : "关闭"}</Button>} />;
    }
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
    case "email": {
      let emailBody = "新用户验证邮箱即自动开启 7 天多端同步体验，不用先付钱；已有账号直接登录即可。";
      if (mobile) emailBody = "输入电脑或 NAS 主机上使用的邮箱。";
      else if (setupTv) emailBody = "先用邮箱把这台电脑（或 NAS）设为影院主机，接着就能输入电视上的 8 位短码。首次使用直接免费体验 7 天，不用先付钱。";
      else if (s.enabled) emailBody = "请验证这座影院的持有人邮箱。";
      return <Summary title={setupTv ? "连接客厅电视" : mobile || s.enabled ? "用邮箱继续" : "用邮箱开启多端同步"} body={emailBody}>
      <form onSubmit={e => { e.preventDefault(); void send(); }}>
        <label className="m2-field-label" htmlFor="cinema-email">邮箱地址</label>
        <input className="m2-input mb-5 w-full" id="cinema-email" autoComplete="email" type="email" inputMode="email" maxLength={254}
          placeholder="name@example.com" required autoFocus disabled={disabled} value={email} onChange={e => edit(e.currentTarget.value)} />
          <Button type="submit" className="w-full" disabled={!email.trim() || disabled}><Mail size={17} />发送邮箱验证码</Button>
      </form>
    </Summary>;
    }
    case "switch-otp": case "otp": return <><EmailCode address={sensitive ? account?.email ?? "当前邮箱" : email} busy={disabled} resendAt={resendAt}
      onVerify={code => void verify(code)} onResend={() => void send()} onSwap={sensitive ? undefined : () => { clearMessage(); change("email"); }} />
      {hostImport && error && <button type="button" className="m2-sync-safe" disabled={disabled}
        onClick={async () => {
          if (!await run({ op: "check" }) || !active.current) return;
          setHostImport(undefined);
          setHostPreview(undefined);
          setConsentedSignature(null);
          change("consent");
        }}>重新预览合并范围</button>}
    </>;
    case "resume-host": case "consent": {
      if (loadingHost) return <Summary title={isTrialOnly(s) ? TRIAL_STARTED : "同步通行证已生效"} body={error ? "未能读取本机网盘，请重试。" : "正在读取本机网盘…"}>
        {error && <Button disabled={disabled} onClick={() => void run({ op: "read" })}>重新读取</Button>}
      </Summary>;
      const state = account ?? s;
      const paid = (state.passEnd ?? 0) > state.serverNow;
      const localPreparingHost = state.phase === "preparing" && state.role === "host";
      const resolvingLocalChange = localPreparingHost && (state.preparingError === "local_changed" || account?.mergePending);
      const creating = (!state.hasCinema || localPreparingHost) && !mobile;
      const newHost = creating && paid && !localPreparingHost;
      const trial = newHost && isTrialOnly(s);
      const resuming = step === "resume-host" && needsHostSetup(s) && paid && creating;
      const pending = state.accountState === "wiping" || (state.accountState === "preparing" && !localPreparingHost && !replacingHost);
      if (pending || mobile || (!paid && !mayBill)) return <Summary title={pending ? "正在更新影院状态" : "确认影院状态"}
        body={state.accountState === "wiping" ? "云端副本正在清理，旧副本无法恢复。" :
          mobile && !state.hasCinema && !pending ? MOBILE_HOST_GUIDE : "请等待主机准备好，再重新检查状态。"}>
        <Button className="w-full" disabled={disabled} onClick={() => void recheck()}>重新检查状态</Button>
        {pending && state.accountState === "preparing" && !mobile && s.holder && !s.enabled && s.hasCinema && (
          <button type="button" className="m2-sync-safe" disabled={disabled} onClick={() => open("roster")}>查看设备</button>
        )}
      </Summary>;
      if (!creating && state.surface === "desktop" && state.accountState !== "needs_host" && !replacingHost) {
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
      if (resolvingLocalChange) actionLabel = busy === "preview" ? "正在读取变更…" : "预览变更范围";
      else if (replacingHost && !creating && paid) actionLabel = busy === "preview" ? "正在读取合并范围…" : "预览合并范围";
      else if (busy === "start") actionLabel = "正在启动首次同步…";
      else if (!paid) actionLabel = "去开通通行证";
      else if (newHost && setupTv) actionLabel = "设为主机并继续连电视";
      else if (trial) actionLabel = "把本机设为影院主机";
      else if (account?.hasCinema && !creating) actionLabel = "继续连接影院";
      let consentBody = "已找到这座影院。请核对本机网盘的共享范围，本机已有的片库会先让你预览。";
      if (resolvingLocalChange) consentBody = "本机片库在接管后发生变动。请核对网盘共享范围，再预览变更或选择仅使用云端片库。";
      else if (newHost && setupTv) consentBody = "勾选允许电视直连播放的网盘，设为影院主机后马上就能配对电视。";
      else if (trial) consentBody = TRIAL_SETUP;
      else if (newHost) consentBody = "同步通行证已生效，无需再次付款。确认网盘范围并设置主机后，手机和其他设备就能加入。";
      else if (creating) consentBody = "主机负责找片、巡检和派单。手机或另一台电脑用同一个邮箱登录后，会成为观影设备。";
      else if (replacingHost) consentBody = "将移除故障主机并使用它的席位。请先核对本机网盘的共享范围，再预览合并范围。";
      return <Summary size="large" title={trial ? TRIAL_STARTED : creating ? machine + "将成为影院主机" : "确认同步范围"} body={consentBody}>
        <DriveChoices drives={drives} modes={modes} disabled={disabled} choose={(id, mode) => { setModes({ ...modes, [id]: mode }); setConsentedSignature(null); }} />
        <p className="m2-pref-note">巡影托管影院密钥。原始 Cue 聊天、附件和私网连接器留在本机。</p>
        {resuming ? <Button className="mt-4 w-full" disabled={disabled}
          onClick={() => recheck(currentConsent)}>
          {disabled ? "正在核对影院状态…" : trial ? "把本机设为影院主机" : "同意以上网盘范围并设为影院主机"}
        </Button> : <>
          <label className="m2-sync-confirm"><input type="checkbox" checked={consent} disabled={disabled || !account}
            onChange={e => setConsentedSignature(e.currentTarget.checked ? currentConsent : null)} />{creating
              ? "我已确认以上网盘范围，同意把" + machine + "设为影院主机" : "我已核对每个网盘，同意按以上范围同步"}</label>
          {progress}
          <Button disabled={!consent || !account || disabled} className="w-full" onClick={() => {
            if (account && paid) void join(account); else if (mayBill) change("checkout");
          }}>{actionLabel}</Button>
        </>}
        {cancelButton("暂不加入")}
      </Summary>;
    }
    case "merge": {
      if (hostPreview) {
        const resumingHostMerge = s.enabled && s.phase === "preparing" && s.role === "host";
        const choose = async (choice: "merge" | "cloud-only") => {
          const selectedModes = choice === "merge" ? hostApprovedModes : {};
          if (resumingHostMerge) {
            const res = await run({ op: "resolve-merge", choice, revision: hostPreview.revision, driveModes: selectedModes });
            if (!res || !active.current) return;
            if (res.enabled && res.phase === "mounted") home(res);
            else if (res.phase === "preparing") { setUploadTick(0); change("uploading"); }
            return;
          }
          const nextPlan = resolveHostImportPlan(plan, s.enabled, account?.devices?.length ?? s.used, s.limit);
          setHostImport({ choice, revision: hostPreview.revision, driveModes: selectedModes });
          select(nextPlan);
          change(nextPlan === "replace" ? "replace" : "switch");
        };
        const previewBody = resumingHostMerge
          ? <>本机 {hostPreview.local} 部作品、{hostPreview.drives} 个网盘，影院 {hostPreview.remote} 部作品。无需重复切换主机，确认后继续挂载。</>
          : <>本机 {hostPreview.local} 部作品、{hostPreview.drives} 个网盘，影院 {hostPreview.remote} 部作品。验证并确认接管后才会读取影院片库。</>;
        return <Summary title="预览合并范围" body={previewBody}>
          <SyncLine name="合并片库" hint="按已确认的网盘范围合并。重复作品保留双方片源，进度以影院为准。"
            disabled={disabled} onClick={() => void choose("merge")} />
          <SyncLine name="仅使用云端片库" hint="本机原库单独保留，不上传本机作品。"
            disabled={disabled} onClick={() => void choose("cloud-only")} />
          {cancelButton("取消")}
        </Summary>;
      }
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
        <Button className="w-full" onClick={() => setupTv ? change("email") : open("email")}>用邮箱继续</Button>
      </Summary>;
      return <Summary title={isTrialOnly(s) || trialUsed(s) ? "购买时长" : s.enabled ? "续费同步通行证" : "开通同步通行证"}
        body={<>{isTrialOnly(s) && <span className="m2-trial-extension">现在购买时长，剩下的免费体验时间会一秒不少地顺延上去。</span>}
          {trialUsed(s) && <span className="m2-trial-used">{TRIAL_USED}</span>}
          在浏览器核对邮箱 <strong>{account?.email}</strong> 和金额后，再确认付款。</>}>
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
        {!wiping && (account?.accountState === "preparing" || s.accountState === "preparing") && s.holder && !s.enabled && s.hasCinema && (
          <button type="button" className="m2-sync-safe" disabled={disabled} onClick={() => open("roster")}>查看设备</button>
        )}
      </Summary>;
      const safeCheckoutUrl = checkoutUrl && checkoutTarget(checkoutUrl, duration) ? checkoutUrl : null;
      return <Summary title="等待付款核实" body="请在浏览器完成付款，再回到这里。巡影会自动检查，已付款请勿重复支付。">
        <ol className="m2-sync-waits">
          <li className={safeCheckoutUrl ? "on" : "done"}>打开结账页</li><li className={safeCheckoutUrl ? undefined : "on"} aria-current="step">等待核实付款</li>
          <li>{s.enabled ? "更新通行证有效期" : s.hasCinema ? "继续连接影院" : "把这台设为影院主机"}</li>
        </ol>
        {safeCheckoutUrl && <div className="mb-3 space-y-2">
          <p className="m2-pref-note" role="status">未能确认新窗口是否已打开。如未看到结账页，请点击下方链接：</p>
          <Button asChild className="w-full"><a href={safeCheckoutUrl} target="_blank" rel="noopener noreferrer">打开结账页</a></Button>
        </div>}
        {launchError && <p className="m2-sync-error" role="alert">未能打开结账页，请重试。</p>}
        {pollError && !error && <p className="m2-sync-error" role="status">暂时无法自动核实付款状态，稍后会自动重试，也可以手动检查。</p>}
        <Button className="w-full" variant={safeCheckoutUrl ? "secondary" : "primary"} disabled={disabled} onClick={() => void recheck()}>我已付款，检查状态</Button>
        <button type="button" className="m2-sync-safe mt-2" disabled={disabled} onClick={() => void checkout()}>重新打开结账页</button>
      </Summary>;
    }
    case "uploading": {
      const uploading = (s.phase === "preparing" && !!s.preparingActive) || (s.enabled && s.phase === "mounted");
      const failMsg = !uploading && s.preparingError ? syncError(s.preparingError) : "";
      const needsImportConsent = s.preparingError === "incomplete_snapshot" || s.preparingError === "local_changed";
      const retryUpload = async () => {
        if (needsImportConsent && (s.preparingError === "local_changed" || account?.mergePending || (s.needsEmail && !s.holder))) {
          clearMessage();
          setConsentedSignature(null);
          setHostImport(undefined);
          setHostPreview(undefined);
          setHostApprovedModes({});
          await resumePreparing({ needsConsent: true, summary: s, open: change, run });
          return;
        }
        if (needsImportConsent && (account?.epoch ?? 0) <= 1) {
          const latest = await run({ op: "read" });
          if (!latest || !active.current) return;
          if (latest.enabled && latest.phase === "mounted") {
            completeUpload(latest);
            return;
          }
          const latestDrives = latest.drives ?? [];
          const approvedModes = approvedStart?.modes;
          const approvedIdsMatches = approvedStart?.scope === latest.scope && approvedModes !== undefined &&
            latestDrives.length === Object.keys(approvedModes).length &&
            latestDrives.every(d => Object.hasOwn(approvedModes, d.storageId)) &&
            approvedStart.signature === consentSignature(latestDrives, approvedModes, false);
          if (!approvedModes || !approvedIdsMatches) {
            setConsentedSignature(null);
            change("consent");
            return;
          }
          const res = await run({ op: "start", driveModes: approvedModes }, { expectedScope: latest.scope });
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
        title={uploading ? setupTv ? "正在把片库准备好…" : "正在加密上传片库" : "首次同步尚未完成"}
        body={uploading
          ? setupTv ? "片库和外挂字幕正在加密同步，马上跳到电视短码输入页。" : "首次同步需要把片库与外挂字幕加密上传到影院，片库较大时可能需要一两分钟。你可以留在这里等待，也可以先关闭窗口，后台会自动完成。"
          : "上次加密上传未能完成。可以点击下方按钮继续把剩余内容同步到影院。"}>
        {uploading && setupTv && <div className="m2-tv-upload" role="progressbar" aria-label="正在加密上传片库" />}
        {uploading && !setupTv && <ol className="m2-sync-waits">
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
      let rosterBody = `当前已连接 ${count} / ${s.limit} 台设备，还可以加入 ${s.limit - count} 台。`;
      if (s.enabled) rosterBody = `已连接 ${count} / ${s.limit} 台设备。`;
      else if (full) rosterBody = `影院已有 ${s.limit} 台设备。先移除一台不再使用的设备，随后重新检查。`;
      return <Summary title="影院设备" body={rosterBody}>
        {account && <SyncRoster status={account} />}
        {!s.enabled && <Button variant="secondary" className="mt-4 w-full" disabled={disabled} onClick={() => open("consent")}>继续连接影院</Button>}
        {s.holder && !s.enabled && (!hostOnline || account?.accountState === "preparing" || s.accountState === "preparing") && <button className="m2-sync-safe" onClick={() => open("replace")}>替换失联的主机</button>}
      </Summary>;
    }
    case "switch": case "replace": {
      const isReplace = plan === "replace";
      const blockedByLocal = !hostImport && !s.enabled && (s.hasLocalLibrary || s.hasLocalDrives || drives.length > 0);
      return <Summary size="confirm" title="将这台设为影院主机？" body={blockedByLocal
        ? "本机已有片库或网盘，无法直接切换为主机。请先退出当前步骤并完成合并预览确认。"
        : "新主机将接手找片和追更。旧主机尚未上传的变化无法找回，仅在原机登录的网盘和私网连接器需要重新连接。"}>
        {!blockedByLocal && !isReplace && start === "switch" && s.enabled && <label className="m2-sync-confirm"><input type="checkbox" checked={plan === "takeover"}
          onChange={e => select(e.currentTarget.checked ? "takeover" : "handoff")} />原主机已失联，按上次同步的版本接管</label>}
        {!blockedByLocal && isReplace && <p className="m2-pref-note">将移除故障主机并使用它的席位。</p>}
        {blockedByLocal && isReplace
          ? <Button className="w-full" disabled={disabled || !s.holder} onClick={() => change("consent")}>先预览合并范围</Button>
          : <Button className="w-full" disabled={disabled || !s.holder || blockedByLocal} onClick={() => {
              if (!s.enabled && !isReplace) select("takeover");
              void send();
            }}>发送邮箱验证码</Button>}
        {cancelButton("取消")}
      </Summary>;
    }
    case "leave": return <Summary size="confirm" title={s.role === "host" ? "主机退出同步组？" : "退出这座影院？"} body={mobile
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
      let confirmTitle = "清空云端数据？";
      let confirmLabel = "发送邮箱验证码";
      if (remove) confirmTitle = final ? "永久注销这个账号？" : "注销巡影同步账号？";
      else if (final) confirmTitle = "确认永久清空？";
      if (final) confirmLabel = remove ? "确认永久注销" : "确认清空云端数据";
      const confirmNote = final ? null : "需要重新验证邮箱，再由你最后确认。";
      const confirmEffect = remove
        ? <>将永久删除同步账号和云端片库副本，<br />解绑全部设备，剩余同步时长作废。<br /></>
        : <>所有设备将断开，云端片库、进度、偏好和共享登录会被删除。账号与剩余时长保留。<br /></>;
      return <Summary size="confirm" title={confirmTitle} body={<>
          {final && <><strong>{account?.email}</strong> 已通过验证。此操作无法撤销。<br /></>}
          {confirmEffect}
          <strong>网盘原片和电脑本地片库不受影响。</strong>
        </>}>
        <div className="m2-sync-decision">
          {confirmNote ? <p className="m2-pref-note">{confirmNote}</p> : null}
          <Button className="w-full" variant={final ? "danger" : "secondary"} disabled={disabled || !s.holder || account?.scope !== s.scope || !account.mayRequestOwnDeletion || (!remove && s.role !== "host")}
            onClick={() => void (final ? confirm() : send())}>
            {confirmLabel}
          </Button>
          {cancelButton(safeAction)}
        </div>
      </Summary>;
    }
    case "privacy": return <Summary title="数据与隐私">
      <SyncLine name="加密同步" hint="片库、进度、共享字幕、Cue 偏好和允许共享的当前对话模型。" />
      <SyncLine name="仅在此设备" hint="聊天原文、附件、图片缓存、仅本机可用的服务商凭据。" />
      <SyncLine name="仅在主机" hint="私有连接器、局域网模型、字幕服务密钥。" />
    </Summary>;
    case "help": return <Summary title="登录同一座影院"
      body="使用影院持有人的邮箱登录，或用手机巡影扫描影院主机「影院设备」中的快捷登录二维码。">
      <Button onClick={close} className="w-full"><ShieldCheck size={16} />知道了</Button>
    </Summary>;
    default: return null;
  }
}

async function submitDiscard(issued: { id: string; scope: string }) {
  await submitSyncRequest({ op: "discard-intent", proof: issued.id }, issued.scope);
}

export function SyncDialogs() {
  const { screen, summary, trigger, back, open, run, busy, error, notice } = useCinemaAccount();
  const [step, setStep] = useState<Step | null>(screen);
  useEffect(() => { if (screen) setStep(screen); }, [screen]);
  const stage = step === "setup-tv" && summary ? tvStep(summary) : step;
  const offered = useRef<string | null>(null);
  const scope = summary && canCreateHost(summary) ? summary.scope : null;
  const paid = !!summary && needsHostSetup(summary);
  const offerSetup = useEffectEvent(() => open("resume-host"));
  useEffect(() => {
    if (!scope || busy) return;
    if (paid) {
      // Never reopen a dismissed consent sheet or reuse consent after unmount.
      if (screen && screen !== "setup-tv" && stage !== "consent" && stage !== "resume-host") return;
      if (!screen && offered.current !== scope) offerSetup();
      offered.current = scope;
      return;
    }
    if (screen) return;
    const controller = new AbortController();
    const stop = watchPayment(async () => {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      await run({ op: "check" }, { silent: true, signal });
    }, undefined, stage === "waiting" ? "dismissed" : "restart");
    return () => { stop(); controller.abort(); };
  }, [scope, paid, screen, stage, busy, run]);
  if (!screen) return null;
  const dismiss = async () => {
    if (busy && stage !== "quick" && stage !== "android-download" && stage !== "downloads" && !(stage === "scan" && busy !== "redeem")) return;
    if (summary?.phase === "preview" && (stage === "merge" || stage === "consent" || stage === "resume-host") && !await run({ op: "cancel" })) return;
    back();
  };
  const tvStage = stage === "tv-ready" ? "pair" : stage === "uploading" ? "upload" :
    stage === "email" || stage === "otp" ? "verify" : "share";
  return <SyncSheet dismiss={() => void dismiss()} restore={trigger}
    className={screen === "setup-tv" ? "m2-tv-flow is-" + tvStage : ""}>
    <Flow key={screen} start={screen} onStep={setStep} />
    {error && <p role="alert" className="m2-sync-error">{error}</p>}
    {error && summary?.holder && summary.hasCinema && !summary.enabled && screen !== "roster" && <button type="button" onClick={() => {
      open("roster");
    }} className="m2-sync-safe"><MonitorSmartphone size={16} />查看设备</button>}
    {notice && <p role="status" className="m2-sync-feedback"><Check size={15} />{notice}</p>}
  </SyncSheet>;
}
