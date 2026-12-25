"use client";

import { useEffect, useState } from "react";
import type { DesktopUpdateState } from "../../desktop/src/update-check";
import { getDesktopBridge } from "../lib/desktop-player";
import { PUBLIC_RELEASES_LATEST_PAGE } from "../lib/release-version";
import type { UpdateView } from "../lib/update-state";
import { Button } from "./ui/button";

const restarting = "正在保存进度并重启…";

const installHint = {
  dmg: "下载后打开 .dmg，先从菜单栏图标退出巡影，再把新版拖进「应用程序」替换。数据和设置都会保留。",
  exe: "Windows 安装包尚未签名，请手动下载。下载后运行安装包，它会先关掉正在运行的巡影再安装。数据和设置都会保留。",
  page: "在发布页下载对应系统的安装包。数据和设置都会保留。",
};

function installFailedFallback(prev: DesktopUpdateState | null): DesktopUpdateState {
  return {
    ...(prev?.currentVersion ? { currentVersion: prev.currentVersion } : {}),
    ...(prev?.tag ? { tag: prev.tag } : {}),
    ...(prev?.download ? { download: prev.download } : {}),
    status: "manual",
    reason: "install",
    canRestartToUpdate: false,
  };
}

export function resolveDesktopUpdateView(input: {
  state: DesktopUpdateState | null;
  status: UpdateView["status"];
  tag: string | undefined;
  download: UpdateView["download"];
  applying?: boolean;
}) {
  const { state, status, tag, download } = input;
  const ready = state?.status === "ready" && state.canRestartToUpdate === true;
  const applying = Boolean(input.applying || state?.status === "applying");
  const checking = state?.status === "checking";
  const downloading = state?.status === "downloading";
  const verifying = state?.status === "verifying";
  const failedCheck = state?.status === "error";
  const verificationFailed = state?.status === "manual" && state.reason === "verification";
  const downloadFailed = state?.status === "manual" && state.reason === "download";
  const latest = state?.status === "latest" || ((!state || state.status === "idle") && status === "latest");
  const asset = latest || checking || downloading || verifying || applying || ready || failedCheck || verificationFailed
    ? null
    : state?.download ?? download;
  const version = failedCheck ? undefined : state?.tag ?? tag;
  let message = status === "unknown" ? "无法确认是否最新" : "暂时查不到新版本";
  if (applying) message = restarting;
  else if (ready) message = `新版本 ${version} 已在后台下载并验签就绪`;
  else if (checking) message = "正在检查更新…";
  else if (downloading) message = `正在后台下载 ${version}${state.percent === undefined ? "…" : " · " + state.percent + "%"}`;
  else if (verifying) message = `正在验证 ${version} 的签名和公证…`;
  else if (failedCheck) message = "检查更新失败，请稍后重试。";
  else if (latest) message = "已是最新";
  else if (state?.reason === "location") message = "当前应用位置无法原地更新。";
  else if (verificationFailed) message = "安装包安全签名校验未通过，已拦截自动更新。";
  else if (downloadFailed) message = "后台下载失败，请重新检查或手动下载安装包。";
  else if (state?.reason === "install") message = "更新未完成，已保留当前版本。";
  else if (version) message = "有新版本 " + version;
  const showFallbackLink = !asset && !latest && !ready && !checking && !downloading &&
    !verifying && !applying && !verificationFailed;
  const checkLabel = failedCheck || verificationFailed ? "重新检查" : "检查更新";
  return {
    ready,
    applying,
    checking,
    downloading,
    verifying,
    failedCheck,
    verificationFailed,
    downloadFailed,
    latest,
    asset,
    message,
    showFallbackLink,
    checkLabel,
  };
}

function useDesktopUpdate() {
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  const [starting, setStarting] = useState(false);
  const [canCheck, setCanCheck] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.isDesktop) return;
    setCanCheck(Boolean(bridge.checkDesktopUpdate));
    if (!bridge.onDesktopUpdateState || !bridge.getDesktopUpdateState) return;
    let initial = true;
    const unsubscribe = bridge.onDesktopUpdateState(next => {
      initial = false;
      setState(next);
      if (next.status === "ready" || next.status === "applying" || next.status === "checking" || next.status === "latest") {
        setApplyError(null);
      }
    });
    // An IPC event can overtake the read during hydration.
    void bridge.getDesktopUpdateState()
      .then(next => { if (initial) setState(next); })
      .catch(() => { if (initial) setState({ status: "error", canRestartToUpdate: false }); });
    return () => { initial = false; unsubscribe(); };
  }, []);
  const ready = state?.status === "ready" && state.canRestartToUpdate === true;
  const applying = starting || state?.status === "applying";
  async function apply() {
    const bridge = getDesktopBridge();
    if (!ready || applying || !bridge?.applyDesktopUpdate) return;
    setStarting(true);
    setApplyError(null);
    try {
      const next = await bridge.applyDesktopUpdate();
      setState(next);
      if (next.status !== "applying") {
        setApplyError(next.reason === "install" ? "更新未完成，已保留当前版本" : "暂无法重启更新，请到设置 → 更新查看");
      }
    } catch {
      setApplyError("更新未能启动，已保留当前版本");
      setState(installFailedFallback(state));
      try {
        if (bridge.getDesktopUpdateState) setState(await bridge.getDesktopUpdateState());
      } catch {
        // Keep the local install-failed state if refreshing authoritative state also fails.
      }
    } finally {
      setStarting(false);
    }
  }
  async function check() {
    const bridge = getDesktopBridge();
    if (!bridge?.checkDesktopUpdate) return;
    setApplyError(null);
    try { setState(await bridge.checkDesktopUpdate()); }
    catch { setState({ status: "error", canRestartToUpdate: false }); }
  }
  return { state, ready, applying, canCheck, applyError, dismissApplyError: () => setApplyError(null), apply, check };
}

export function DesktopUpdatePill() {
  const { state, ready, applying, applyError, dismissApplyError, apply } = useDesktopUpdate();
  if (applyError && !ready && !applying) {
    return <Button size="sm" variant="secondary" className="m2-desktop-update" role="alert"
      title={applyError} onClick={dismissApplyError}>
      {applyError}
    </Button>;
  }
  if (!ready && !applying) return null;
  return <Button size="sm" className="m2-desktop-update" disabled={applying} aria-busy={applying}
    title={`巡影 ${state?.tag ?? ""}`} onClick={() => void apply()}>
    {applying ? restarting : "↑ 新版本已就绪 · 重启更新"}
  </Button>;
}

export function DesktopUpdateControls({ label, status, tag, download }: {
  label: string; status: UpdateView["status"]; tag: string | undefined; download: UpdateView["download"];
}) {
  const { state, applying, canCheck, apply, check } = useDesktopUpdate();
  const vm = resolveDesktopUpdateView({ state, status, tag, download, applying });
  return <>
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="min-w-0">
        <div className="text-xs text-[var(--m2-ink-3)]">当前版本</div>
        <div className="m2-tabular mt-1 text-xl font-semibold tracking-tight">{state?.currentVersion ?? label}</div>
        <p role="status" className={`m2-tabular mt-2 text-[13px] ${vm.ready ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-ink-2)]"}`}>{vm.message}</p>
      </div>
      {vm.ready || vm.applying ? <Button disabled={vm.applying} onClick={() => void apply()}>{vm.applying ? "正在重启…" : "重启并完成更新"}</Button>
        : <div className="flex flex-wrap items-center gap-2">
          {canCheck && !vm.downloading && !vm.verifying && <Button variant="secondary" size="sm" disabled={vm.checking}
            onClick={() => void check()}>{vm.checkLabel}</Button>}
          {vm.asset && <Button size="sm" asChild><a href={vm.asset.url} target="_blank" rel="noopener noreferrer">下载新版本</a></Button>}
        </div>}
    </div>
    {vm.downloading && <progress className="mt-3 h-1.5 w-full accent-[var(--m2-accent)]" max={100} value={state?.percent}
      aria-label="新版本下载进度" />}
    {vm.asset ? <p className="m2-pref-note mt-3">{installHint[vm.asset.file ?? "page"]}</p>
      : vm.showFallbackLink &&
        <p className="m2-pref-note mt-3">可前往 <a href={PUBLIC_RELEASES_LATEST_PAGE}
          target="_blank" rel="noopener noreferrer" className="text-[var(--m2-accent-text)] hover:underline">发布页</a> 下载桌面版。</p>}
  </>;
}
