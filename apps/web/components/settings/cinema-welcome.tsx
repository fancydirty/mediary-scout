"use client";

import { useId, useState, useTransition } from "react";
import { ChevronRight, HardDrive, Mail } from "lucide-react";
import { beginStandaloneCinemaAction } from "../../app/actions";
import { saveTelemetryOptInAction } from "../../app/diagnostics-actions";
import { CueFace, MediaryWordmark } from "../mediary-brand";
import { PulsePayloadPreviewDialog } from "./diagnostics-controls";
import { useCinemaAccount } from "./sync-client";
import { needsHostSetup } from "./sync-payment";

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

export function CinemaWelcome({
  desktop,
  telemetryEnvDisabled = false,
}: {
  desktop: boolean;
  telemetryEnvDisabled?: boolean;
}) {
  const { open, summary } = useCinemaAccount();
  const setup = summary && needsHostSetup(summary);
  const telemetryInputId = useId();
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const [telemetryOptIn, setTelemetryOptIn] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  function begin() {
    setError("");
    start(async () => {
      try {
        const result = telemetryOptIn
          ? await beginStandaloneCinemaAction({ telemetryOptIn: true })
          : await beginStandaloneCinemaAction();
        if (result.success) window.location.replace("/settings");
        else setError(result.message || "请重新打开片库。");
      } catch {
        setError("未能保存设置，请再试一次。");
      }
    });
  }

  function handleOpenAccount() {
    if (telemetryOptIn && !telemetryEnvDisabled) {
      void saveTelemetryOptInAction(true);
    }
    open(setup ? "resume-host" : summary?.holder ? "consent" : "email");
  }

  let startLabel = desktop ? "在这台电脑上开始" : "在这里开始";
  if (pending) startLabel = "正在准备…";
  return (
    <main className="m2-welcome">
      <div className="m2-welcome-bar"><MediaryWordmark /></div>
      <div className="m2-welcome-main">
        <Projection />
        <div className="min-w-0">
          <h1 className="mb-7 text-[30px] leading-tight font-semibold tracking-[-.02em]">欢迎来到 Mediary</h1>
          <div className="divide-y divide-rule">
            <button className="m2-cinema-choice" type="button" disabled={pending} onClick={begin}>
              <HardDrive size={25} aria-hidden />
              <span>{startLabel}
                <span className="m2-pref-note">连接网盘，建立自己的片库。以后也能添加设备。</span>
              </span><ChevronRight size={18} aria-hidden />
            </button>
            {summary && <button className="m2-cinema-choice" type="button" disabled={pending}
              onClick={handleOpenAccount}>
              <Mail size={25} aria-hidden />
              <span>{setup ? "将本机设为影院主机" : summary.holder ? "继续设置同步" : "登录已有账号"}
                <span className="m2-pref-note">{setup ? "同步通行证已生效。确认网盘范围后开始同步。" : "带上你的片库、观看进度和影伴记忆。"}</span></span>
              <ChevronRight size={18} aria-hidden />
            </button>}
          </div>
          {!telemetryEnvDisabled && (
            <div className="m2-welcome-telemetry">
              <input
                id={telemetryInputId}
                type="checkbox"
                checked={telemetryOptIn}
                disabled={pending}
                onChange={(e) => setTelemetryOptIn(e.target.checked)}
              />
              <div className="min-w-0 flex-1">
                <label htmlFor={telemetryInputId}>
                  发送匿名诊断数据，帮助改进巡影（可选，随时可关）
                </label>
                {" · "}
                <button
                  type="button"
                  className="m2-welcome-link"
                  onClick={() => setPreviewOpen(true)}
                >
                  查看将发送的数据
                </button>
              </div>
            </div>
          )}
          {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
        </div>
      </div>
      {previewOpen && <PulsePayloadPreviewDialog onClose={() => setPreviewOpen(false)} />}
    </main>
  );
}
