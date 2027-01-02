"use client";

import Image from "next/image";
import { useState } from "react";
import { CloudFamilyCookieConnect } from "./cloud-family-cookie-connect";
import { CloudFamilyQrConnect } from "./cloud-family-qr-connect";
import { GuangYaTokenConnect } from "./guangya-token-connect";
import { GuangYaQrConnect } from "./guangya-qr-connect";
import { PikPakQrConnect } from "./pikpak-qr-connect";
import { Pan115QrConnect } from "./pan115-qr-connect";
import { Pan123QrConnect } from "./pan123-qr-connect";
import { Pan123TokenConnect } from "./pan123-token-connect";
import { TianyiQrConnect } from "./tianyi-qr-connect";
import { TianyiSsonConnect } from "./tianyi-sson-connect";
import { Row, Segments } from "./settings/companion-ui";

export const brands = {
  pan115: ["115 网盘", ""],
  quark: ["夸克网盘", "Cookie"],
  pan123: ["123 网盘", "Token"],
  uc: ["UC 网盘", "Cookie"],
  tianyi: ["天翼云盘", "SSON"],
  guangya: ["光鸭云盘", "Token"],
  pikpak: ["PikPak 网盘", ""],
} as const;
export type DriveBrand = keyof typeof brands;

export function DriveIcon({ provider, size = 32 }: { provider: DriveBrand; size?: number }) {
  return <Image unoptimized className="drive-icon" width={size} height={size} src={"/brands/" + provider + ".svg"} alt="" />;
}

export function BrandChoices({ connected, onChoose }: { connected: string[]; onChoose: (brand: DriveBrand) => void }) {
  return <div role="group" aria-label="选择网盘品牌">
    {(Object.keys(brands) as DriveBrand[]).map(id => {
      const [label, fallback] = brands[id];
      return <Row key={id} name={label} graphic={<DriveIcon provider={id} />}
        hint={id === "pikpak" ? "扫码或打开授权页" : "扫码登录" + (fallback && " / " + fallback)} onClick={() => onChoose(id)}>
        {connected.includes(id) && <small>已连接</small>}
      </Row>;
    })}
  </div>;
}

/** Only mount the selected method. Leaving QR immediately aborts its request. */
export function DriveLogin({ provider, expected }: { provider: DriveBrand; expected?: string | undefined }) {
  const [mode, setMode] = useState<"qr" | "manual">("qr");
  const fallback = brands[provider][1];
  const manual = !!fallback && mode === "manual";
  return <div className="drive-login">
    {fallback && <Segments label="登录方式" value={mode} onChange={setMode}
      options={[["qr", "扫码登录"], ["manual", "手动填写 " + fallback]]} />}
    {provider === "pikpak" && <PikPakQrConnect expected={expected} />}
    {provider === "pan115" && <Pan115QrConnect expected={expected} />}
    {(provider === "quark" || provider === "uc") && (manual
      ? <CloudFamilyCookieConnect key={provider} brand={provider} expected={expected} />
      : <CloudFamilyQrConnect brand={provider} expected={expected} />)}
    {provider === "guangya" && (manual ? <GuangYaTokenConnect expected={expected} /> : <GuangYaQrConnect expected={expected} />)}
    {provider === "pan123" && (manual ? <Pan123TokenConnect expected={expected} /> : <Pan123QrConnect expected={expected} />)}
    {provider === "tianyi" && (manual ? <TianyiSsonConnect expected={expected} /> : <TianyiQrConnect expected={expected} />)}
  </div>;
}
