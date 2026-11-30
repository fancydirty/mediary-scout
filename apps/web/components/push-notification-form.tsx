"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Bell, ExternalLink, LoaderCircle, Trash2 } from "lucide-react";
import {
  clearPushChannelAction,
  savePushSettingsAction,
  testPushNotificationAction,
} from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

const CHANNELS = [
  {
    key: "bark",
    label: "Bark (iOS)",
    placeholder: "粘贴 Bark Key",
    help: "iPhone App Store 安装 Bark → 打开复制 Key",
    link: "https://apps.apple.com/cn/app/bark/id1403753865",
  },
  {
    key: "serverchan",
    label: "Server酱 Turbo",
    placeholder: "粘贴 SendKey",
    help: "微信扫码登录 → 复制 SendKey（免费 5 条/天）",
    link: "https://sct.ftqq.com",
  },
  {
    key: "wecom",
    label: "企业微信群机器人",
    placeholder: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...",
    help: "企业微信群 → 添加机器人 → 复制 Webhook",
    link: "https://developer.work.weixin.qq.com/document/path/91770",
  },
  {
    key: "webhook",
    label: "通用 Webhook",
    placeholder: "https://你的接收端/endpoint",
    help: "自定义接收端 URL，接收 POST JSON",
    link: null,
  },
] as const;

export function PushNotificationForm({ configured }: { configured: Record<string, boolean> }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  // Saved keys are NEVER echoed back as plaintext — inputs start empty and show
  // a masked "already saved" placeholder. The user only types to UPDATE a key.
  const [values, setValues] = useState<Record<string, string>>({});
  const [savedChannels, setSavedChannels] = useState(configured);
  const [testResult, setTestResult] = useState<string | null>(null);
  const resultTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showTransientResult = (text: string, ms: number) => {
    if (resultTimerRef.current) {
      clearTimeout(resultTimerRef.current);
    }
    setTestResult(text);
    resultTimerRef.current = setTimeout(() => {
      resultTimerRef.current = null;
      setTestResult(null);
    }, ms);
  };

  useEffect(() => {
    return () => {
      if (resultTimerRef.current) {
        clearTimeout(resultTimerRef.current);
      }
    };
  }, []);

  const handleSave = () => {
    startTransition(async () => {
      const r = await runAction(
        () => savePushSettingsAction(values),
        (msg) => {
          showTransientResult(`❌ ${msg}`, 3000);
        },
      );
      if (!r.ok) return;
      const result = r.value;
      if (result.success) {
        const next = { ...savedChannels };
        for (const [key, value] of Object.entries(values)) {
          if (value.trim()) next[key] = true;
        }
        setSavedChannels(next);
        setValues({}); // re-mask: drop the just-typed plaintext from the inputs
        router.refresh();
      }
      showTransientResult(result.success ? "✅ 保存成功" : `❌ ${result.message}`, 3000);
    });
  };

  const handleClear = (key: string) => {
    startTransition(async () => {
      const r = await runAction(
        () => clearPushChannelAction(key),
        (msg) => {
          showTransientResult(`❌ ${msg}`, 3000);
        },
      );
      if (!r.ok) return;
      const result = r.value;
      if (result.success) {
        setSavedChannels((prev) => ({ ...prev, [key]: false }));
        setValues((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        showTransientResult("✅ 已清除", 3000);
        router.refresh();
      } else {
        showTransientResult(`❌ ${result.message}`, 3000);
      }
    });
  };

  const handleTest = () => {
    startTransition(async () => {
      const r = await runAction(
        () => testPushNotificationAction(values),
        (msg) => {
          showTransientResult(`❌ ${msg}`, 5000);
        },
      );
      if (!r.ok) return;
      const result = r.value;
      showTransientResult(
        result.success
          ? `✅ 测试通知已发送到 ${result.sentTo?.join("、") ?? "已配置渠道"}`
          : `❌ ${result.message}`,
        5000,
      );
    });
  };

  return (
    <div className="flex flex-col gap-3.5">
      {CHANNELS.map((channel) => (
        <div className="flex flex-col gap-1.5" key={channel.key}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <strong className="text-[13px] font-semibold text-[var(--m2-ink)]">{channel.label}</strong>
            <span className="text-xs text-[var(--m2-ink-3)]">
              {channel.help}
              {channel.link ? (
                <>
                  {" · "}
                  <a
                    href={channel.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-0.5 text-[var(--m2-accent-text)] hover:underline"
                  >
                    获取方法 <ExternalLink size={11} aria-hidden />
                  </a>
                </>
              ) : null}
            </span>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              type="text"
              className="m2-input flex-1"
              placeholder={savedChannels[channel.key] ? "已保存 ••••••（留空则保持不变）" : channel.placeholder}
              value={values[channel.key] ?? ""}
              onChange={(e) => setValues({ ...values, [channel.key]: e.target.value })}
              disabled={isPending}
            />
            {savedChannels[channel.key] ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="shrink-0 self-start sm:self-auto"
                title="清除该渠道"
                onClick={() => handleClear(channel.key)}
                disabled={isPending}
              >
                <Trash2 size={13} aria-hidden />
                清除
              </Button>
            ) : null}
          </div>
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        <Button variant="primary" size="sm" type="button" onClick={handleSave} disabled={isPending}>
          {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <Bell size={14} aria-hidden />}
          保存配置
        </Button>
        <Button variant="secondary" size="sm" type="button" onClick={handleTest} disabled={isPending}>
          发送测试通知
        </Button>
        {testResult ? <span className="text-xs text-[var(--m2-ink-2)]">{testResult}</span> : null}
      </div>
    </div>
  );
}
