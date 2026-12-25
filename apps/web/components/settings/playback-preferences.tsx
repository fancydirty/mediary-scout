"use client";

import { useEffect, useState, useTransition, type ReactNode } from "react";
import { saveDesktopAutoplayAction } from "../../app/actions";
import { getDesktopBridge, type DevicePreferences } from "../../lib/desktop-player";
import { readWebPlaybackPreferences, saveWebPlaybackPreferences, type WebPlaybackPreferences } from "../../lib/web-playback-preferences";
import { Switch } from "../ui/switch";

type LocalPlayback = WebPlaybackPreferences & Partial<Pick<DevicePreferences, "openAtLogin" | "keepRunning">>;

function Row({ title, id, children, hint }: { title: string; id: string; children: ReactNode; hint?: string | undefined }) {
  return (
    <div className="m2-pref-row">
      <div className="min-w-0">
        <label htmlFor={id}>{title}</label>
        {hint && <p className="m2-pref-note">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

const unavailable = "暂时无法读取播放器设置，请重新打开巡影。";

export function PlaybackPreferences({ desktop, autoplayNext = true }: { desktop: boolean; autoplayNext?: boolean }) {
  const [prefs, setPrefs] = useState<LocalPlayback>();
  const [error, setError] = useState("");
  const [pending, save] = useTransition();

  useEffect(() => {
    let current = true;
    async function load() {
      const bridge = getDesktopBridge();
      if (!desktop) return readWebPlaybackPreferences();
      if (!bridge?.getDevicePreferences) throw new Error();
      const [local, player] = await Promise.all([bridge.getDevicePreferences(), bridge.isMpvAvailable?.()]);
      if (current && !player?.available) setError("播放器不可用，请检查巡影是否安装完整。");
      return { ...local, autoplayNext };
    }
    void load().then(value => { if (current) setPrefs(value); }, () => { if (current) setError(unavailable); });
    return () => { current = false; };
  }, [desktop, autoplayNext]);

  function change<K extends keyof LocalPlayback>(key: K, value: NonNullable<LocalPlayback[K]>) {
    if (!prefs || pending) return;
    setError("");
    save(async () => {
      try {
        if (!desktop) {
          setPrefs(saveWebPlaybackPreferences({ [key]: value }));
        } else if (key === "autoplayNext") {
          const result = await saveDesktopAutoplayAction(Boolean(value));
          if (!result.success) { setError(result.message ?? "未能保存连播设置。"); return; }
          setPrefs({ ...prefs, autoplayNext: Boolean(value) });
        } else {
          const bridge = getDesktopBridge();
          if (!bridge?.setDevicePreference) throw new Error();
          const updated = await bridge.setDevicePreference(key as keyof DevicePreferences, value);
          setPrefs({ ...prefs, ...updated });
        }
      } catch {
        setError("未能保存到这台设备，请重试。");
      }
    });
  }

  return (
    <section className="m2-card m2-form-col" aria-busy={pending || (!prefs && !error)}>
      <h2 className="m2-card-title">{desktop ? "在这台电脑上播放" : "在此浏览器播放"}</h2>
      {!prefs && !error && <div className="mt-5 h-48 animate-pulse rounded-xl bg-paper-1 motion-reduce:animate-none" />}
      {prefs && <>
        <fieldset className="mt-2 min-w-0" disabled={pending}>
          <Row id="playback-speed" title="默认倍速">
            <select id="playback-speed" className="m2-select m2-tabular" value={prefs.speed}
              onChange={e => change("speed", Number(e.target.value) as LocalPlayback["speed"])}>
              {[1, 1.25, 1.5, 2].map(v => <option key={v} value={v}>{v}×</option>)}
            </select>
          </Row>
          <Row id="playback-language" title="字幕">
            <select id="playback-language" className="m2-select" value={prefs.subtitles}
              onChange={e => change("subtitles", e.target.value as LocalPlayback["subtitles"])}>
              <option value="preferred">跟随影片</option>
              <option value="zh">中文优先</option>
              <option value="hans">简体中文优先</option>
              <option value="hant">繁体中文优先</option>
              <option value="bilingual">双语优先</option>
              <option value="embedded">内嵌优先</option>
              <option value="off">默认关闭</option>
            </select>
          </Row>
          <Row id="playback-sub-size" title="字幕大小">
            <select id="playback-sub-size" className="m2-select" value={prefs.subtitleSize}
              onChange={e => change("subtitleSize", e.target.value as LocalPlayback["subtitleSize"])}>
              <option value="sm">小</option><option value="md">标准</option><option value="lg">大</option>
            </select>
          </Row>
          <Row id="desktop-next" title="自动播放下一集">
            <Switch id="desktop-next" checked={prefs.autoplayNext} disabled={pending} onCheckedChange={v => change("autoplayNext", v)} />
          </Row>
        </fieldset>
        {desktop && (
          <fieldset className="mt-9 min-w-0" disabled={pending}>
            <legend className="m2-card-title mb-2">启动与后台</legend>
            <Row id="desktop-start" title="登录系统时启动巡影">
              <Switch id="desktop-start" checked={!!prefs.openAtLogin} disabled={pending} onCheckedChange={v => change("openAtLogin", v)} />
            </Row>
            <Row id="desktop-background" title="关闭窗口后继续运行"
              hint={prefs.keepRunning ? "巡影会留在后台，继续同步和处理任务。" : "关闭窗口会退出巡影，下次打开时继续同步。"}>
              <Switch id="desktop-background" checked={!!prefs.keepRunning} disabled={pending} onCheckedChange={v => change("keepRunning", v)} />
            </Row>
          </fieldset>
        )}
      </>}
      {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
    </section>
  );
}
