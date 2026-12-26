"use client";

import Image from "next/image";
import { useEffect, useState, useTransition } from "react";
import { saveDesktopAutoplayAction } from "../../app/actions";
import { getDesktopBridge, type DevicePreferences } from "../../lib/desktop-player";
import { readWebPlaybackPreferences, saveWebPlaybackPreferences, type WebPlaybackPreferences } from "../../lib/web-playback-preferences";
import { Switch } from "../ui/switch";
import { Picker, Row, Segments, State } from "./companion-ui";

type LocalPlayback = WebPlaybackPreferences & Partial<Pick<DevicePreferences, "openAtLogin" | "keepRunning">>;
const languages = [
  ["preferred", "跟随影片"], ["zh", "中文优先"], ["hans", "简体中文优先"], ["hant", "繁体中文优先"],
  ["bilingual", "双语优先"], ["embedded", "内嵌优先"], ["off", "默认关闭"],
] as const;
const sizes = [["sm", "小"], ["md", "标准"], ["lg", "大"]] as const;
const speeds = [["1", "1×"], ["1.25", "1.25×"], ["1.5", "1.5×"], ["2", "2×"]] as const;
const unavailable = "暂时无法读取播放器设置，请重新打开巡影。";

export function PlaybackPreview({ prefs }: { prefs: WebPlaybackPreferences }) {
  const language = languages.find(([id]) => id === prefs.subtitles)?.[1];
  const size = sizes.find(([id]) => id === prefs.subtitleSize)?.[1];
  return <div className="playback-preview" data-size={prefs.subtitleSize} aria-live="polite">
    <Image src="/cinema-sky.avif" unoptimized fill alt="" />
    <div>
      {prefs.subtitles !== "off" && <span>
        {prefs.subtitles === "hant" ? "風起時，雲層緩緩散開。" : "风起时，云层缓缓散开。"}
        {prefs.subtitles === "bilingual" && <small lang="en">The wind rises and the clouds part.</small>}
      </span>}
      <small>{prefs.speed}×　·　{language}　·　{size}</small>
    </div>
  </div>;
}

function renderPlaybackStatus(desktop: boolean, available: boolean | undefined) {
  if (!desktop) return <State>在此浏览器播放</State>;
  if (available === undefined) return <State busy>正在检查播放器</State>;
  if (available) return <State>独立播放器可用</State>;
  return <State tone="warn">播放器不可用</State>;
}

export function PlaybackPreferences({ desktop, autoplayNext = true }: { desktop: boolean; autoplayNext?: boolean }) {
  const [prefs, setPrefs] = useState<LocalPlayback>();
  const [available, setAvailable] = useState<boolean>();
  const [error, setError] = useState("");
  const [pending, save] = useTransition();

  useEffect(() => {
    let current = true;
    async function load() {
      if (!desktop) return readWebPlaybackPreferences();
      const bridge = getDesktopBridge();
      if (!bridge?.getDevicePreferences || !bridge.setDevicePreference) throw new Error();
      const [local, player] = await Promise.all([
        bridge.getDevicePreferences(), bridge.isMpvAvailable?.().catch(() => null),
      ]);
      if (current) setAvailable(player?.available === true);
      return { ...local, autoplayNext };
    }
    void load().then(value => { if (current) setPrefs(value); }, () => {
      if (current) { setAvailable(false); setError(unavailable); }
    });
    return () => { current = false; };
  }, [desktop, autoplayNext]);

  function change<K extends keyof LocalPlayback>(key: K, value: NonNullable<LocalPlayback[K]>) {
    if (!prefs || pending || prefs[key] === value) return;
    const previous = prefs;
    setError("");
    setPrefs({ ...prefs, [key]: value });
    save(async () => {
      try {
        if (!desktop) {
          setPrefs(saveWebPlaybackPreferences({ [key]: value }));
        } else if (key === "autoplayNext") {
          const result = await saveDesktopAutoplayAction(Boolean(value));
          if (!result.success) { setPrefs(previous); setError(result.message ?? "未能保存连播设置。"); }
        } else {
          const bridge = getDesktopBridge();
          if (!bridge?.setDevicePreference) throw new Error();
          const updated = await bridge.setDevicePreference(key as keyof DevicePreferences, value);
          setPrefs({ ...previous, ...updated });
        }
      } catch {
        setPrefs(previous);
        setError("未能保存到这台设备，请重试。");
      }
    });
  }

  return <section aria-busy={pending || (!prefs && !error)}>
    <div className="setting-heading between"><h2>播放</h2>
      {renderPlaybackStatus(desktop, available)}
    </div>
    {!prefs && <div className={"playback-preview" + (error ? "" : " animate-pulse motion-reduce:animate-none")}>
      <Image src="/cinema-sky.avif" unoptimized fill alt="" />
      {error && <div role="alert"><small>{error}</small></div>}
    </div>}
    {prefs && <>
      <PlaybackPreview prefs={prefs} />
      <Row name="默认倍速">
        <Segments label="默认倍速" options={speeds} disabled={pending} value={String(prefs.speed)}
          onChange={v => change("speed", Number(v) as LocalPlayback["speed"])} />
      </Row>
      <Row name="字幕">
        <Picker label="字幕偏好" options={languages} value={prefs.subtitles} disabled={pending} onChange={v => change("subtitles", v)} />
      </Row>
      <Row name="字幕大小">
        <Segments label="字幕大小" options={sizes} disabled={pending} value={prefs.subtitleSize} onChange={v => change("subtitleSize", v)} />
      </Row>
      <Row name="自动播放下一集">
        <Switch id="desktop-next" aria-label="自动播放下一集" checked={prefs.autoplayNext} disabled={pending} onCheckedChange={v => change("autoplayNext", v)} />
      </Row>
      {desktop && <section className="setting-group">
        <h3>启动与后台</h3>
        <Row name="登录系统时启动巡影">
          <Switch id="desktop-start" aria-label="登录系统时启动巡影" checked={!!prefs.openAtLogin} disabled={pending}
            onCheckedChange={v => change("openAtLogin", v)} />
        </Row>
        <Row name="关闭窗口后继续运行" hint={prefs.keepRunning ? "留在后台处理同步与任务。" : "关窗会退出巡影。"}>
          <Switch id="desktop-background" aria-label="关闭窗口后继续运行" checked={!!prefs.keepRunning} disabled={pending}
            onCheckedChange={v => change("keepRunning", v)} />
        </Row>
      </section>}
    </>}
    {error && prefs && <p role="alert" className="notice warn">{error}</p>}
  </section>;
}
