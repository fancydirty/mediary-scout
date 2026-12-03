import { Suspense } from "react";
import type { Metadata } from "next";
import { Analytics } from "@vercel/analytics/next";
import "@fontsource-variable/geist";
import "@fontsource-variable/fraunces";
import "./mediary-2.css";
import { AccountIdentityLoader } from "../components/account-identity-loader";
import { CinemaPersistentShell } from "../components/cinema-shell";
import { isDemoMode } from "../lib/demo-mode";

export const metadata: Metadata = {
  title: "巡影 · Mediary",
  description: "你的私人影院与影伴——找片、追更、配字幕、直接播放。",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    // suppressHydrationWarning: browser extensions (e.g. 沉浸式翻译) and our
    // saved theme script set attributes on <html> before React hydrates.
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{const t=localStorage.getItem('mediary-theme');if(t==='obsidian'||t==='spotify'){document.documentElement.setAttribute('data-theme',t);}}catch{}",
          }}
        />
      </head>
      <body className="flex min-h-[100dvh] flex-col" suppressHydrationWarning>
        {isDemoMode() ? (
          <div className="m2-demo-banner">
            只读演示 · 数据为示例 · 不执行真实获取 ·{" "}
            {/* 回链主站:demo 站已被 Google 索引却零回链,权重完全没回流。
                锚文本用「官网」是刻意的 —— 两站都叫 Mediary Scout,这个词
                帮搜索引擎判断哪个域名是主实体,消除实体混淆。 */}
            <a href="https://mediaryscout.app">Mediary Scout 官网</a> ·{" "}
            <a href="https://github.com/fancydirty/mediary-scout" target="_blank" rel="noreferrer">
              想真用 → GitHub 自部署
            </a>
          </div>
        ) : null}
        <Suspense fallback={<div className="min-h-dvh bg-[var(--m2-paper)]" />}>
          <CinemaPersistentShell
            accountSlot={
              <Suspense fallback={null}>
                <AccountIdentityLoader />
              </Suspense>
            }
          >
            {children}
          </CinemaPersistentShell>
        </Suspense>
        {/* Vercel Web Analytics — DEMO deploy only: gated on isDemoMode() so a
            self-hosted instance never loads the Vercel insights script (no 404 /
            no third-party beacon off-Vercel). */}
        {isDemoMode() ? <Analytics /> : null}
      </body>
    </html>
  );
}
