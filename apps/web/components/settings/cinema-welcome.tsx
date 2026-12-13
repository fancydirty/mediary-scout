"use client";

import { useId, useState, useTransition } from "react";
import { ChevronRight, HardDrive, MonitorSmartphone } from "lucide-react";
import { beginStandaloneCinemaAction } from "../../app/actions";
import type { SyncStatusSnapshot } from "../../lib/sync-types";
import { CueFace, MediaryWordmark } from "../mediary-brand";
import { PhonePairing } from "./phone-pairing";
import { SyncPanel } from "./sync-panel";

function Projection() {
  const id = useId().replaceAll(":", "");
  const fill = (name: string) => `url(#${id}-${name})`;
  return (
    <div className="m2-projection" aria-hidden>
      <svg viewBox="0 0 380 280" fill="none">
        <defs>
          <linearGradient id={id + "-screen"} x1="0%" y1="0%" x2="91%" y2="100%">
            <stop stopColor="#659183" /><stop offset=".5" stopColor="#254e41" /><stop offset="1" stopColor="#101c18" />
          </linearGradient>
          <linearGradient id={id + "-rim"} x1="0%" y1="0%" x2="80%" y2="100%">
            <stop stopColor="#c3ede0" /><stop offset="1" stopColor="#476357" stopOpacity=".34" />
          </linearGradient>
          <radialGradient id={id + "-light"}>
            <stop stopColor="#55947b" stopOpacity=".34" /><stop offset="1" stopColor="#55947b" stopOpacity="0" />
          </radialGradient>
        </defs>
        <rect width="380" height="280" fill={fill("light")} />
        <g>{[-17,-10,-3,4,11].map((angle,i) => (
          <rect key={angle} x={69+i*4} y={61+i*3} width={222} height={134} rx={18} transform={`rotate(${angle} 190 180)`}
            fill={i === 4 ? fill("screen") : "#101d19"} stroke={fill("rim")} strokeWidth={1.4} opacity={0.12+0.22*i} />
        ))}</g>
      </svg>
      <div><CueFace size={88} /></div>
    </div>
  );
}

export function CinemaWelcome({ status, desktop }: { status: SyncStatusSnapshot; desktop: boolean }) {
  const [step, setStep] = useState<"intro" | "scan" | "code">("intro");
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  function begin() {
    setError("");
    start(async () => {
      try {
        const result = await beginStandaloneCinemaAction();
        if (result.success) window.location.replace("/settings");
        else setError(result.message || "请重新打开片库。");
      } catch {
        setError("未能保存设置，请再试一次。");
      }
    });
  }
  return (
    <main className="m2-welcome">
      <div className="m2-welcome-bar"><MediaryWordmark /></div>
      <div className="m2-welcome-main">
        {step !== "scan" && <Projection />}
        <div className="min-w-0">
          {step === "scan" ? <PhonePairing back={() => setStep("intro")} manual={() => setStep("code")} /> :
            step === "code" ? <SyncPanel initialStatus={status} onBack={() => setStep("intro")} /> : (
            <>
              <h1 className="mb-7 text-[30px] leading-tight font-semibold tracking-[-.02em]">欢迎来到 Mediary</h1>
              <div className="divide-y divide-rule">
                <button className="m2-cinema-choice" type="button" disabled={pending}
                  onClick={() => { setError(""); setStep("scan"); }}>
                  <MonitorSmartphone size={25} aria-hidden />
                  <span>连接已有影院<span className="m2-pref-note">带上你的片库、观看进度和影伴记忆。</span></span>
                  <ChevronRight size={18} aria-hidden />
                </button>
                <button className="m2-cinema-choice" type="button" disabled={pending} onClick={begin}>
                  <HardDrive size={25} aria-hidden />
                  <span>{pending ? "正在准备…" : desktop ? "在这台电脑上开始" : "在这里开始"}
                    <span className="m2-pref-note">连接网盘，建立自己的片库。以后也能添加设备。</span>
                  </span>
                  <ChevronRight size={18} aria-hidden />
                </button>
              </div>
              {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
            </>
          )}
        </div>
      </div>
    </main>
  );
}
