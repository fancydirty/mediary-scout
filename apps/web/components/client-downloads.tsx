"use client";

import { useEffect, useState, type MouseEventHandler } from "react";
import Image from "next/image";
import { ArrowUpRight, Check, Copy, Download, Laptop, Loader2, Monitor, Smartphone, Tv } from "lucide-react";
import type { ClientDownloads } from "../lib/release-feed-server";
import { PUBLIC_RELEASES_LATEST_PAGE } from "../lib/release-version";
import { copyText } from "../lib/copy-text";
import { SyncPage } from "./settings/sync-ui";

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
const fallback: Links = { macos: PUBLIC_RELEASES_LATEST_PAGE, windows: PUBLIC_RELEASES_LATEST_PAGE,
  android: PUBLIC_RELEASES_LATEST_PAGE, androidTv: PUBLIC_RELEASES_LATEST_PAGE, androidQr: null };

// Resolve only when the sheet, TV form or playback limitation is visible.
// The existing release cache coalesces lookups without slowing down the shell.
function useDownloads() {
  const [links, show] = useState<Links>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let active = true;
    void fetch("/api/client-downloads", { signal: controller.signal, redirect: "error" })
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
  return <button type="button" className="m2-client-copy" disabled={!url} aria-live="polite"
    aria-label={`${result || "复制链接"} · ${platforms[platform].name}`}
    onClick={async () => { if (url) set(await copyText(url).catch(() => false) ? "已复制" : "复制失败"); }}>
    {result === "已复制" ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
    {result || "复制链接"}
  </button>;
}

function DownloadLink({ platform, url, compact }: { platform: Platform; url: string | undefined; compact?: boolean }) {
  const { name, file } = platforms[platform];
  const direct = url && url !== PUBLIC_RELEASES_LATEST_PAGE;
  const Icon = !url ? Loader2 : direct ? Download : ArrowUpRight;
  return <a className="m2-client-link" href={url} target="_blank" rel="noopener noreferrer"
    aria-label={name + (direct ? " · 下载 " + file : " · 查看发布页")} aria-disabled={!url}>
    <Icon aria-hidden size={15} className={!url ? "animate-spin motion-reduce:animate-none" : undefined} />
    {compact ? name : direct ? "下载 " + file : "查看发布页"}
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

export function PlaybackDownloads() {
  const links = useDownloads();
  return <div className="m2-playback-downloads" aria-busy={!links}>
    <span>原画直连播放</span>
    {(["macos", "windows", "android"] as const).map(platform =>
      <DownloadLink compact key={platform} platform={platform} url={links?.[platform]} />)}
  </div>;
}
