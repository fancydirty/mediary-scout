"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Row } from "./settings/companion-ui";
import { ReleaseBanner } from "./settings/release-banner";
import { Switch } from "./ui/switch";
import type { DesktopUpdateState } from "../../desktop/src/update-check";
import { getDesktopBridge } from "../lib/desktop-player";
import { CLIENT_INSTALLERS } from "../../desktop/src/release-distribution";
import type { UpdateView } from "../lib/update-state";
import { Button } from "./ui/button";

const restarting = "正在保存进度并重启…";

const installHint = {
  dmg: "下载后打开 .dmg，先从菜单栏图标退出巡影，再把新版拖进「应用程序」替换。数据和设置都会保留。",
  exe: "Windows 安装包尚未签名，请手动下载。下载后运行安装包，它会先关掉正在运行的巡影再安装。数据和设置都会保留。",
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
  restartSupported?: boolean;
}) {
  const { state, status, tag, download } = input;
  const ready = input.restartSupported === true && state?.status === "ready" && state.canRestartToUpdate === true;
  const applying = Boolean(input.applying || state?.status === "applying");
  const checking = state?.status === "checking";
  const downloading = state?.status === "downloading";
  const verifying = state?.status === "verifying";
  const failedCheck = state?.status === "error";
  const verificationFailed = state?.status === "manual" && state.reason === "verification";
  const downloadFailed = state?.status === "manual" && state.reason === "download";
  const latest = state?.status === "latest" || ((!state || state.status === "idle") && status === "latest");
  const rawAsset = latest || checking || downloading || verifying || applying || ready || failedCheck || verificationFailed
    ? null
    : state?.download ?? download;
  const asset = rawAsset?.file ? rawAsset : null;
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

function useUpdateSource() {
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  const [starting, setStarting] = useState(false);
  const [canCheck, setCanCheck] = useState(false);
  const [restartSupported, setRestartSupported] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [automatic, setAutomatic] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const generation = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.isDesktop) return;
    let current = true;
    setCanCheck(typeof bridge.checkDesktopUpdate === "function");
    const supported = bridge.supportsVerifiedUpdates === true &&
      !!bridge.applyDesktopUpdate && !!bridge.getDesktopUpdateState && !!bridge.onDesktopUpdateState;
    setRestartSupported(supported);
    if (supported && bridge.getDevicePreferences && bridge.setDevicePreference) {
      void bridge.getDevicePreferences().then(prefs => {
        if (current && typeof prefs.autoDownloadUpdates === "boolean") setAutomatic(prefs.autoDownloadUpdates);
      }, () => { if (current) setSaveError(true); });
    }
    const listen = ++generation.current;
    const unsubscribe = bridge.onDesktopUpdateState?.(next => {
      if (!current) return;
      ++generation.current;
      setState(next);
      if (["ready", "applying", "checking", "latest"].includes(next.status)) setApplyError(null);
    });
    void bridge.getDesktopUpdateState?.().then(next => {
      if (current && listen === generation.current) setState(next);
    }, () => {
      if (current && listen === generation.current) setState({ status: "error", canRestartToUpdate: false });
    });
    return () => { current = false; ++generation.current; unsubscribe?.(); };
  }, []);
  const ready = restartSupported && state?.status === "ready" && state.canRestartToUpdate === true;
  const applying = starting || state?.status === "applying";

  async function apply() {
    const bridge = getDesktopBridge();
    if (!ready || applying || inFlight.current || !bridge?.applyDesktopUpdate) return;
    inFlight.current = true;
    setStarting(true);
    setApplyError(null);
    const id = ++generation.current;
    try {
      const next = await bridge.applyDesktopUpdate();
      if (id === generation.current) setState(next);
      if (next.status !== "applying") setApplyError(next.reason === "install"
        ? "更新未完成，已保留当前版本。" : "暂无法重启更新，请到设置中查看。");
    } catch {
      setApplyError("更新未能启动，已保留当前版本。");
      if (id === generation.current) setState(installFailedFallback(state));
      const snapshot = generation.current;
      try {
        const next = await bridge.getDesktopUpdateState?.();
        if (next && snapshot === generation.current) setState(next);
      } catch { /* Keep the safe manual fallback. */ }
    } finally {
      inFlight.current = false;
      setStarting(false);
    }
  }
  async function check() {
    const bridge = getDesktopBridge();
    if (inFlight.current || !bridge?.checkDesktopUpdate) return;
    inFlight.current = true;
    setApplyError(null);
    const id = ++generation.current;
    try {
      const next = await bridge.checkDesktopUpdate();
      if (id === generation.current) setState(next);
    } catch {
      if (id === generation.current) setState({ status: "error", canRestartToUpdate: false });
    } finally { inFlight.current = false; }
  }
  async function save(next: boolean) {
    const bridge = getDesktopBridge();
    if (automatic === undefined || saving || !bridge?.setDevicePreference) return;
    setSaving(true);
    setSaveError(false);
    try {
      const prefs = await bridge.setDevicePreference("autoDownloadUpdates", next);
      if (prefs.autoDownloadUpdates !== next) throw Error();
      setAutomatic(next);
    } catch { setSaveError(true); }
    finally { setSaving(false); }
  }
  return { state, ready, applying, canCheck, restartSupported, applyError, dismissApplyError: () => setApplyError(null),
    automatic, saving, save, saveError, apply, check };
}

const UpdateContext = createContext<ReturnType<typeof useUpdateSource> | null>(null);

export function DesktopUpdateProvider({ children }: { children: ReactNode }) {
  const value = useUpdateSource();
  return <UpdateContext.Provider value={value}>{children}</UpdateContext.Provider>;
}

export function DesktopUpdatePill() {
  const update = useContext(UpdateContext);
  if (!update) return null;
  const { state, ready, applying, applyError, dismissApplyError, apply } = update;
  if (applyError && !ready && !applying) {
    return <Button size="sm" variant="secondary" className="m2-desktop-update" role="alert"
      title={applyError} onClick={dismissApplyError}>{applyError}</Button>;
  }
  if (!ready && !applying) return null;
  return <Button size="sm" className="m2-desktop-update" disabled={applying} aria-busy={applying}
    title={"巡影 " + (state?.tag ?? "")} onClick={() => void apply()}>
    {applying ? restarting : "↑ 新版本已就绪 · 重启更新"}
  </Button>;
}

export function DesktopDownloadPreference() {
  const update = useContext(UpdateContext);
  if (!update?.restartSupported) return null;
  return <>
    {update.automatic !== undefined && <Row name="自动下载已验证的更新" hint="下载后仍由你决定何时重启。">
      <Switch aria-label="自动下载已验证的更新" checked={update.automatic} disabled={update.saving} onCheckedChange={update.save} />
    </Row>}
    {update.saveError && <p role="alert" className="notice warn">暂时无法读写自动下载设置，请稍后重试。</p>}
  </>;
}

function renderDesktopUpdateActions(
  vm: ReturnType<typeof resolveDesktopUpdateView>,
  source: ReturnType<typeof useUpdateSource> | null,
  active: boolean,
  platform: "macos" | "windows" | null,
) {
  if (vm.ready || vm.applying) {
    return <Button className="button" disabled={vm.applying} onClick={() => void source?.apply()}>
      {vm.applying ? "正在重启…" : "重启并完成更新"}
    </Button>;
  }
  if (vm.asset?.file) {
    return <Button className="button" asChild>
      <a href={vm.asset.url} rel="noopener noreferrer">{vm.asset.file === "dmg" ? "下载 DMG" : "下载 EXE"}</a>
    </Button>;
  }
  const fallback = vm.showFallbackLink && platform ? (
    <Button className="button" variant={source?.canCheck ? "ghost" : undefined} asChild>
      <a href={CLIENT_INSTALLERS[platform]} rel="noopener noreferrer">{platform === "windows" ? "下载 EXE" : "下载 DMG"}</a>
    </Button>
  ) : null;
  if (!source?.canCheck) return fallback;
  return <>
    <Button className="button" disabled={active} onClick={() => void source.check()}>
      {active ? "检查中…" : vm.checkLabel}
    </Button>
    {fallback}
  </>;
}

export function DesktopUpdateControls({ label, status, tag, download, platform }: {
  platform: "macos" | "windows" | null;
  label: string; status: UpdateView["status"]; tag: string | undefined; download: UpdateView["download"];
}) {
  const source = useContext(UpdateContext);
  const state = source?.state ?? null;
  const vm = resolveDesktopUpdateView({ state, status, tag, download, applying: !!source?.applying,
    restartSupported: !!source?.restartSupported });
  const active = vm.downloading || vm.verifying || vm.checking;
  return <>
    <ReleaseBanner version={state?.currentVersion ?? label} status={vm.message}>
      {renderDesktopUpdateActions(vm, source, active, platform)}
    </ReleaseBanner>
    {vm.downloading && <progress className="mb-3 h-1.5 w-full accent-accent" max={100} value={state?.percent} aria-label="新版本下载进度" />}
    {vm.asset?.file && <p className="m2-pref-note">{installHint[vm.asset.file]}
      {source?.canCheck && <button type="button" className="textbtn ml-2" onClick={() => void source.check()}>重新检查</button>}</p>}
    {source?.applyError && <p className="notice warn" role="alert">{source.applyError}</p>}
  </>;
}
