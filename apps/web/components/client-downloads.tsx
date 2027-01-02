"use client";

import { useEffect, useState, type MouseEventHandler } from "react";
import Image from "next/image";
import { ArrowRight, Check, Copy, Download, Laptop, Loader2, Monitor, MonitorSmartphone, Smartphone, Tv } from "lucide-react";
import type { ClientDownloads } from "../lib/release-feed-server";
import { CLIENT_INSTALLERS } from "../../desktop/src/release-distribution";
import { copyText } from "../lib/copy-text";
import { SyncPage } from "./settings/sync-ui";
import { useCinemaAccount, type Status, type SyncScreen } from "./settings/sync-client";
import { needsHostSetup, trialUsed } from "./settings/sync-payment";
import { canOfferTrial, type ReleaseForSync } from "./trial-hint";

export function ClientDownloadEntry({ solo, onClick }: { solo: boolean; onClick: MouseEventHandler<HTMLButtonElement> }) {
  return <button type="button" className="m2-client-entry" onClick={onClick} aria-label="下载客户端" aria-haspopup="dialog">
    <span><Download size={16} aria-hidden />下载客户端</span>
    {solo && <small>macOS · Windows · Android · Android TV</small>}
  </button>;
}

const platforms = {
  macos: { name: "macOS", icon: Laptop, file: "DMG" },
  windows: { name: "Windows", icon: Monitor, file: "EXE" },
  android: { name: "Android", icon: Smartphone, file: "APK" },
  androidTv: { name: "Android TV", icon: Tv, file: "APK" },
};
type Platform = keyof ClientDownloads;
type Links = ClientDownloads & { androidQr: string | null };
const fallback: Links = { ...CLIENT_INSTALLERS, androidQr: null };

// Resolve only when the sheet, TV form or playback limitation is visible.
// The existing release cache coalesces lookups without slowing down the shell.
function useDownloads() {
  const [links, show] = useState<Links>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let active = true;
    void fetch("/api/client-downloads", { signal: controller.signal, redirect: "error", cache: "no-store" })
      .then(res => res.ok ? res.json() : fallback)
      .then(data => { if (active) show(data); })
      .catch(() => { if (active) show(fallback); })
      .finally(() => clearTimeout(timer));
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, []);
  return links;
}

function CopyLink({ platform, url }: { platform: Platform; url: string | undefined }) {
  const [result, set] = useState("");
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => set(""), 2200);
    return () => clearTimeout(timer);
  }, [result]);
  return <button type="button" className="m2-client-copy" aria-live="polite"
    aria-label={`${result || "复制链接"} · ${platforms[platform].name}`}
    onClick={async () => { set(await copyText(url ?? fallback[platform]).catch(() => false) ? "已复制" : "复制失败"); }}>
    {result === "已复制" ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
    {result || "复制链接"}
  </button>;
}

function DownloadLink({ platform, url, compact, label }: { platform: Platform; url: string | undefined; compact?: boolean; label?: string }) {
  const { name, file } = platforms[platform];
  return <a className="m2-client-link" href={url ?? fallback[platform]} rel="noopener noreferrer"
    aria-label={label ?? name + " · 下载 " + file}>
    <Download aria-hidden size={15} />
    {label ?? (compact ? name : "下载 " + file)}
  </a>;
}

function AndroidDownload({ links }: { links: Links | undefined }) {
  return <div className="m2-client-phone">
    {links?.androidQr ? <Image unoptimized width={160} height={160} src={links.androidQr} alt="Android 下载二维码" />
      : !links && <span className="m2-client-loading"><Loader2 size={23} className="animate-spin motion-reduce:animate-none" aria-hidden /></span>}
    <div>
      <strong><Smartphone size={19} aria-hidden />Android</strong>
      <DownloadLink platform="android" url={links?.android} />
      <CopyLink platform="android" url={links?.android} />
    </div>
  </div>;
}

export function ClientDownloadsPage({ back }: { back?: () => void }) {
  const links = useDownloads();
  return <SyncPage title={back ? "下载 Android 客户端" : "下载客户端"} back={back}>
    <div className="m2-client-list" aria-busy={!links}>
      <AndroidDownload links={links} />
      {!back && (["macos", "windows", "androidTv"] as const).map(platform => {
        const { name, icon: Icon } = platforms[platform];
        return <div className="m2-client-row" key={platform}>
          <strong><Icon size={19} aria-hidden />{name}</strong>
          {platform === "androidTv" && <CopyLink platform={platform} url={links?.[platform]} />}
          <DownloadLink platform={platform} url={links?.[platform]} />
        </div>;
      })}
    </div>
  </SyncPage>;
}

export function TvDownload() {
  const links = useDownloads();
  return <div className="m2-pair-install" aria-busy={!links}>
    <span>电视还没装巡影？</span>
    <DownloadLink compact platform="androidTv" url={links?.androidTv} />
    <CopyLink platform="androidTv" url={links?.androidTv} />
  </div>;
}

export function playbackSyncScreen(s: Status): SyncScreen | null {
  if (!s || s.surface === "mobile" || s.upgradeRequired || s.deletionPending) return null;
  if (s.legacy) return "retain";
  if (s.canIssue) return "quick";
  if (s.canAddTv || s.phase === "preparing") return "setup-tv";
  if (s.mayBill && (s.expired || trialUsed(s))) return "checkout";
  if (s.enabled) return "connect";
  if (needsHostSetup(s)) return "resume-host";
  return s.holder ? "consent" : "email";
}

export function PlaybackDownloads({ release }: { release: ReleaseForSync }) {
  const links = useDownloads();
  const account = useCinemaAccount();
  const screen = playbackSyncScreen(account?.summary);
  const offer = canOfferTrial(account?.summary);
  return <div className="m2-playback-downloads" aria-busy={!links}>
    <section>
      <h3><Laptop size={21} aria-hidden />就在电脑上看</h3>
      <p>桌面客户端内置原生 mpv，4K HDR 与特效字幕直连播放，永久免费</p>
      <div>
        <DownloadLink platform="macos" label="下载 macOS 版" url={links?.macos} />
        <DownloadLink platform="windows" label="下载 Windows 版" url={links?.windows} />
      </div>
    </section>
    <section>
      <h3><MonitorSmartphone size={21} aria-hidden />去手机或客厅电视上看</h3>
      <p>{offer ? "同步片库、看到哪一秒和双语字幕，直接免费试 7 天（不用先付钱）" : "同步片库、看到哪一秒和双语字幕"}</p>
      <div>
        {screen && <button type="button" disabled={!!account.busy} onClick={() =>
          release(() => account.open(screen, document.querySelector<HTMLElement>(".m2-devices")))}>
          {offer ? "免费体验 7 天" : "连接手机或电视"}<ArrowRight size={15} aria-hidden />
        </button>}
        <DownloadLink platform="android" label="Android 手机" url={links?.android} />
        <DownloadLink platform="androidTv" label="Android TV" url={links?.androidTv} />
      </div>
    </section>
  </div>;
}
