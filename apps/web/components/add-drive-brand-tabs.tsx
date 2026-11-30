"use client";

import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Pan115QrConnect } from "./pan115-qr-connect";
import { QuarkQrConnect } from "./quark-qr-connect";
import { QuarkCookieConnect } from "./quark-cookie-connect";
import { CloudFamilyCookieConnect } from "./cloud-family-cookie-connect";
import { CloudFamilyQrConnect } from "./cloud-family-qr-connect";
import { GuangYaTokenConnect } from "./guangya-token-connect";
import { GuangYaQrConnect } from "./guangya-qr-connect";
import { TianyiQrConnect } from "./tianyi-qr-connect";
import { TianyiSsonConnect } from "./tianyi-sson-connect";
import { Pan123QrConnect } from "./pan123-qr-connect";
import { Pan123TokenConnect } from "./pan123-token-connect";

type Brand = "pan115" | "quark" | "uc" | "guangya" | "tianyi" | "pan123";

/** 品牌图库瓦片的静态元数据:图标走 /brands/<key>.svg,
 *  authNote 把认证方式前置到选择时刻(选之前就知道要扫码还是粘贴)。加新品牌:此表加一行 + Brand 联合 + 下方连接区分支 + /brands svg(完整触点见加品牌清单)。 */
const BRAND_TILES: Array<{ key: Brand; label: string; authNote: string }> = [
  { key: "pan115", label: "115 网盘", authNote: "扫码登录" },
  { key: "quark", label: "夸克网盘", authNote: "扫码 / 粘 cookie" },
  { key: "uc", label: "UC 网盘", authNote: "扫码 / 粘 cookie" },
  { key: "guangya", label: "光鸭云盘", authNote: "扫码 / 粘 token" },
  { key: "tianyi", label: "天翼云盘", authNote: "扫码 / SSON" },
  { key: "pan123", label: "123 网盘", authNote: "扫码 / 粘 token" },
];

function FallbackDisclosure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group mt-5 border-t border-[var(--m2-rule-subtle)] pt-4">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-[var(--m2-ink-2)] transition-colors hover:text-[var(--m2-ink)] [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          aria-hidden
          className="shrink-0 transition-transform duration-150 group-open:rotate-90"
        />
        {label}
      </summary>
      <div className="mt-3.5">{children}</div>
    </details>
  );
}

/** Settings「添加网盘」:集成图库式品牌选择(图标 + 名称 + 认证方式瓦片),选中后
 *  瓦片下方展开该品牌的连接区。115/夸克/UC/光鸭/天翼/123 均支持扫码(除 115 外
 *  各品牌折叠手动凭证回退——QR 的凭证兑换是易碎跳)。Each bound drive becomes
 *  its own isolated workspace (tree model).
 *  defaultBrand:首盘用户传 "pan115" 直接引导扫码;已有盘时传 null,连接区收起,
 *  点瓦片才展开(添加是低频动作,别让 115 连接区常驻占位)。再点选中瓦片可收起。 */
export function AddDriveBrandTabs({ defaultBrand = "pan115" }: { defaultBrand?: Brand | null }) {
  const [brand, setBrand] = useState<Brand | null>(defaultBrand);

  return (
    <div className="min-w-0">
      <div
        className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6"
        role="group"
        aria-label="选择网盘品牌"
      >
        {BRAND_TILES.map((tile) => {
          const selected = brand === tile.key;
          return (
            <button
              key={tile.key}
              type="button"
              className={`group relative flex min-h-[96px] min-w-0 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-2xl border px-3 py-3.5 text-center transition-[background-color,border-color,box-shadow] duration-150 ${
                selected
                  ? "border-[var(--m2-accent)] bg-[var(--m2-accent-soft)] shadow-[inset_0_0_0_1px_var(--m2-accent-ring)]"
                  : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] hover:border-[var(--m2-rule-strong)] hover:bg-[var(--m2-paper-3)]"
              }`}
              onClick={() => setBrand(selected ? null : tile.key)}
              aria-pressed={selected}
            >
              {selected ? (
                <span
                  aria-hidden
                  className="absolute top-2.5 right-2.5 h-1.5 w-1.5 rounded-full bg-[var(--m2-accent)]"
                />
              ) : null}
              {/* 已注册品牌必有 svg(加品牌 touch-point 清单项);alt 空,名称由下方文字承担。 */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                className="h-10 w-10 shrink-0 rounded-[11px] object-contain drop-shadow-[0_6px_14px_rgba(0,0,0,0.36)]"
                src={`/brands/${tile.key}.svg`}
                alt=""
                width={40}
                height={40}
              />
              <span className="text-[13px] font-semibold leading-tight text-[var(--m2-ink)]">
                {tile.label}
              </span>
              <span
                className={`text-[11px] leading-tight ${
                  selected ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-ink-3)]"
                }`}
              >
                {tile.authNote}
              </span>
            </button>
          );
        })}
      </div>

      {brand === "pan115" ? (
        <div className="m2-card-subtle m2-form-col mt-4 p-4 sm:p-5">
          <Pan115QrConnect />
        </div>
      ) : brand === "uc" ? (
        <div className="m2-card-subtle m2-form-col mt-4 p-4 sm:p-5">
          <CloudFamilyQrConnect brand="uc" />
          <FallbackDisclosure label="扫码不行？手动粘 cookie">
            <CloudFamilyCookieConnect brand="uc" />
          </FallbackDisclosure>
        </div>
      ) : brand === "guangya" ? (
        <div className="m2-card-subtle m2-form-col mt-4 p-4 sm:p-5">
          <GuangYaQrConnect />
          <FallbackDisclosure label="扫码不行？手动粘 token">
            <GuangYaTokenConnect />
          </FallbackDisclosure>
        </div>
      ) : brand === "tianyi" ? (
        <div className="m2-card-subtle m2-form-col mt-4 p-4 sm:p-5">
          <TianyiQrConnect />
          <FallbackDisclosure label="扫码不行？手动粘 SSON cookie">
            <TianyiSsonConnect />
          </FallbackDisclosure>
        </div>
      ) : brand === "pan123" ? (
        <div className="m2-card-subtle m2-form-col mt-4 p-4 sm:p-5">
          <Pan123QrConnect />
          <FallbackDisclosure label="扫码不行？手动粘 token">
            <Pan123TokenConnect />
          </FallbackDisclosure>
        </div>
      ) : brand === "quark" ? (
        <div className="m2-card-subtle m2-form-col mt-4 p-4 sm:p-5">
          <QuarkQrConnect />
          <FallbackDisclosure label="扫码不行？手动粘 cookie">
            <QuarkCookieConnect />
          </FallbackDisclosure>
        </div>
      ) : null}
    </div>
  );
}
