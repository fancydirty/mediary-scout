"use client";

import { useEffect, useState, useTransition } from "react";
import { Activity, FileDown } from "lucide-react";
import {
  previewPulsePayloadAction,
  saveTelemetryOptInAction,
} from "../../app/diagnostics-actions";
import { copyText } from "../../lib/copy-text";
import type { PulsePayloadV1 } from "../../lib/diagnostics/pulse-schema";
import { PULSE_ENDPOINT_URL } from "../../lib/diagnostics/pulse-schema";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Row, SettingsDialog } from "./companion-ui";

export interface DiagnosticsViewProps {
  optIn: boolean;
  envDisabled: boolean;
}

type PreviewState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      endpoint: string;
      persistedInstallId: boolean;
      optIn: boolean;
      envDisabled: boolean;
      payload: PulsePayloadV1;
    };

export function PulsePayloadPreviewDialog({ onClose }: { onClose: () => void }) {
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await previewPulsePayloadAction();
        if (cancelled) return;
        if (res.ok) {
          setState({
            status: "ready",
            endpoint: res.endpoint,
            persistedInstallId: res.persistedInstallId,
            optIn: res.optIn,
            envDisabled: res.envDisabled,
            payload: res.payload,
          });
        } else {
          setState({ status: "error", message: res.message || "暂时无法生成预览数据。" });
        }
      } catch {
        if (!cancelled) {
          setState({ status: "error", message: "暂时无法读取诊断快照，请稍后再试。" });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const formattedJson =
    state.status === "ready" ? JSON.stringify(state.payload, null, 2) : "";

  function handleCopy() {
    if (!formattedJson) return;
    void (async () => {
      if (await copyText(formattedJson)) {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }
    })();
  }

  let statusHint = "正在读取本机实时白名单快照…";
  if (state.status === "ready") {
    if (state.envDisabled) {
      statusHint =
        "当前已由环境变量 MEDIARY_TELEMETRY_DISABLED 锁定关闭，下方 installId 为预览占位符，不会发送任何数据。";
    } else if (!state.optIn || !state.persistedInstallId) {
      statusHint =
        "当前处于关闭状态，下方 installId 为预览占位符；开启后将随机生成匿名 UUID，关闭时立即删除。不包含任何片名、文件名、路径、Cookie、密钥、网址、IP 或对话文本。";
    } else {
      statusHint =
        "当前已开启。关闭时立即删除本机匿名 installId。不包含任何片名、文件名、路径、Cookie、密钥、网址、IP 或对话文本。";
    }
  } else if (state.status === "error") {
    statusHint = state.message;
  }

  const endpoint = state.status === "ready" ? state.endpoint : PULSE_ENDPOINT_URL;

  return (
    <SettingsDialog
      title="查看将发送的数据"
      body={statusHint}
      onClose={onClose}
      footer={
        <>
          <Button data-safe variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={!formattedJson}
            onClick={handleCopy}
          >
            {copied ? "已复制 JSON" : "复制 JSON"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="!m-0 m2-pref-note">
          目标端点：<code>POST {endpoint}</code>
        </p>
        {state.status === "ready" ? (
          <pre className="m2-theater-scroll m2-tabular m-0 max-h-[min(56dvh,480px)] overflow-auto rounded-xl border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] p-3.5 text-xs leading-relaxed text-[var(--m2-ink)]">
            <code>{formattedJson}</code>
          </pre>
        ) : state.status === "loading" ? (
          <p className="!m-0 m2-pref-note" role="status">
            正在生成当前实例预览…
          </p>
        ) : null}
      </div>
    </SettingsDialog>
  );
}

export function DiagnosticsSection({ initial }: { initial?: DiagnosticsViewProps | undefined }) {
  const optInProp = initial?.optIn ?? false;
  const envDisabled = initial?.envDisabled ?? false;
  const router = useRouter();
  const [enabled, setEnabled] = useState(optInProp);
  const [error, setError] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    setEnabled(optInProp);
  }, [optInProp]);

  function handleToggle(next: boolean) {
    if (envDisabled || pending) return;
    setError("");
    startTransition(async () => {
      try {
        const result = await saveTelemetryOptInAction(next);
        setEnabled(result.enabled);
        if (result.ok) {
          router.refresh();
        } else {
          setError(result.message);
        }
      } catch {
        setError("未能保存诊断设置，请稍后再试。");
      }
    });
  }

  function handleExportBundle() {
    window.location.assign("/api/diagnostics/bundle");
  }

  return (
    <section id="diagnostics" className="setting-group">
      <h3>诊断与隐私</h3>
      <Row
        icon={Activity}
        name="匿名诊断与体验改进"
        hint={
          envDisabled
            ? "已由环境变量 MEDIARY_TELEMETRY_DISABLED 锁定关闭，不会发送任何数据。"
            : "每日发送一次网盘品牌枚举、功能开关与脱敏错误码计数，默认关闭。关闭时立即删除匿名安装 ID。"
        }
      >
        <div className="flex shrink-0 items-center gap-3.5">
          <button
            type="button"
            className="textbtn"
            onClick={() => setPreviewOpen(true)}
          >
            查看将发送的数据
          </button>
          <Switch
            aria-label="匿名诊断与体验改进"
            checked={envDisabled ? false : enabled}
            disabled={envDisabled || pending}
            onCheckedChange={handleToggle}
          />
        </div>
      </Row>
      {error && (
        <p className="notice warn" role="alert">
          {error}
        </p>
      )}
      <Row
        id="export-diagnostics"
        icon={FileDown}
        name="导出脱敏诊断报告"
        hint="下载本机连接健康状态与脱敏错误码 JSON 文件，不含任何片名、路径、Cookie 或密钥。"
        onClick={handleExportBundle}
      />
      {previewOpen && (
        <PulsePayloadPreviewDialog onClose={() => setPreviewOpen(false)} />
      )}
    </section>
  );
}
