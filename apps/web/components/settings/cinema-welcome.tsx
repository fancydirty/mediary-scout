"use client";

import { useEffect, useId, useState, useTransition } from "react";
import { ArrowRight, ChevronRight, Laptop, Mail, MonitorSmartphone, Server, TvMinimal } from "lucide-react";
import { beginStandaloneCinemaAction } from "../../app/actions";
import { saveTelemetryOptInAction } from "../../app/diagnostics-actions";
import { MediaryWordmark } from "../mediary-brand";
import { PulsePayloadPreviewDialog } from "./diagnostics-controls";
import { useCinemaAccount, type SyncScreen } from "./sync-client";
import { isTrialOnly } from "../../lib/sync/device-summary";
import { needsHostSetup, trialUsed, TRIAL_SETUP, TRIAL_STARTED, TRIAL_TITLE, TRIAL_USED } from "./sync-payment";
import { LivingRoom, TrialIntro, TrialTerms } from "./sync-showcase";

export function CinemaWelcome({
  desktop,
  telemetryEnvDisabled = false,
}: {
  desktop: boolean;
  telemetryEnvDisabled?: boolean;
}) {
  const { open, summary, screen } = useCinemaAccount();
  // A small library can mount directly without passing through the lock page.
  // Keep pairing in front until the user closes it, then leave first-run setup.
  useEffect(() => {
    if (summary?.active && !screen) window.location.replace("/");
  }, [summary?.active, screen]);
  const setup = summary && needsHostSetup(summary);
  const trial = setup && isTrialOnly(summary);
  const used = summary?.mayBill && trialUsed(summary);
  const offer = summary && summary.surface !== "mobile" && !summary.holder;
  const Local = desktop ? Laptop : Server;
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

  function handleOpenAccount(screen: SyncScreen) {
    if (telemetryOptIn && !telemetryEnvDisabled) {
      void saveTelemetryOptInAction(true);
    }
    open(screen);
  }

  return (
    <main className="m2-welcome">
      <div className="m2-welcome-bar"><MediaryWordmark /></div>
      <div className="m2-welcome-main">
        <div className="m2-welcome-stage">
          <h1>{offer ? TRIAL_TITLE : trial ? TRIAL_STARTED : "欢迎来到 Mediary"}</h1>
          {offer && <p><TrialIntro /></p>}
          <LivingRoom />
          {summary && summary.surface !== "mobile" && <button className="m2-welcome-tv" type="button" disabled={pending}
            onClick={() => handleOpenAccount("setup-tv")}><TvMinimal size={19} aria-hidden />连接客厅电视<ChevronRight size={16} aria-hidden /></button>}
        </div>
        <div className="min-w-0">
          <div className="m2-welcome-choices">
            <button className="m2-cinema-choice" type="button" disabled={pending} onClick={begin}>
              <Local size={25} aria-hidden />
              <span>{pending ? "正在准备…" : "先用这台电脑 / NAS"}
                <span className="m2-pref-note">免费连接网盘、自动找片追更与本机原画播放，以后随时都能加设备。</span>
              </span><ChevronRight size={18} aria-hidden />
            </button>
            {offer && <button className="m2-cinema-choice" data-trial type="button" disabled={pending}
              onClick={() => handleOpenAccount("email")}>
              <MonitorSmartphone size={25} aria-hidden />
              <span>免费体验 7 天多端同步
                <span className="m2-pref-note">把手机和客厅电视连进来一起看，不用先付钱。</span>
              </span><ArrowRight size={18} aria-hidden />
            </button>}
            {summary && <button className="m2-cinema-choice" type="button" disabled={pending}
              onClick={() => handleOpenAccount(setup ? "resume-host" : used ? "checkout" : summary.holder ? "consent" : "email")}>
              <Mail size={25} aria-hidden />
              <span>{setup ? "把本机设为影院主机" : used ? "购买时长" : summary.holder ? "继续设置同步" : "登录已有影院账号"}
                <span className="m2-pref-note">{trial ? TRIAL_SETUP : used ? TRIAL_USED : setup ? "同步通行证已生效。确认网盘范围后开始同步。" : "带上已有的片库、观看进度和 Cue 记住的口味偏好。"}</span>
              </span><ChevronRight size={18} aria-hidden />
            </button>}
          </div>
          {offer && <p className="m2-welcome-terms"><TrialTerms limit={summary.limit} /></p>}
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
