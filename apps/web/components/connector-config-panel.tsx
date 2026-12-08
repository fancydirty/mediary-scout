"use client";

import { useState, useTransition, type FormEvent } from "react";
import {
  addConnectorAction,
  dismissLegacyDiscoveryUpgradeHintAction,
  removeConnectorAction,
  reprobeConnectorAction,
  toggleConnectorAction,
} from "../app/actions";
import type { StoredConnectorItem } from "../lib/connector-registry";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

type ConnectorHealth = NonNullable<StoredConnectorItem["lastHealth"]>["status"];
const HEALTH_PILLS = {
  ok: { label: "正常", className: "m2-badge-ok" },
  degraded: { label: "部分降级", className: "m2-badge-warn" },
  fault: { label: "连接异常", className: "m2-badge-danger" },
} satisfies Record<ConnectorHealth, { label: string; className: string }>;

const CHANNEL_LABELS = {
  "115": "115", quark: "夸克", uc: "UC", guangya: "光鸭", "123": "123", tianyi: "天翼", magnet: "磁力",
} satisfies Record<StoredConnectorItem["manifest"]["capabilities"]["media"][number], string>;

type ActionResult = { ok: true } | { ok: false; message: string };
type Feedback = { ok: boolean; message: string };

function ActionFeedback({ feedback }: { feedback: Feedback | null }) {
  return (
    <div role="status" className={`text-xs ${feedback ? "mt-2" : ""} ${feedback?.ok ? "text-[var(--m2-ink-2)]" : "text-[var(--m2-danger)]"}`}>
      {feedback?.message}
    </div>
  );
}

export function ConnectorConfigPanel({ connectors }: { connectors: StoredConnectorItem[] }) {
  const router = useRouter();
  const [bearerToken, setBearerToken] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [pending, startTransition] = useTransition();

  function mutate(action: () => Promise<ActionResult>, successMessage: string, onSuccess?: () => void) {
    setFeedback(null);
    startTransition(async () => {
      const outcome = await runAction(action, (message) => setFeedback({ ok: false, message }));
      if (!outcome.ok) return;
      const result = outcome.value;
      setFeedback(result.ok ? { ok: true, message: successMessage } : result);
      if (result.ok) onSuccess?.();
      // A failed probe also writes health, so re-read the list after either result.
      router.refresh();
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const baseUrl = String(new FormData(form).get("baseUrl") ?? "").trim();
    const token = bearerToken.trim();
    mutate(
      () => addConnectorAction({ baseUrl, ...(token ? { bearerToken: token } : {}) }),
      "连接器已保存。",
      () => {
        form.reset();
        setBearerToken("");
      },
    );
  }

  return (
    <div aria-busy={pending}>
      {connectors.length ? (
        <ul className="divide-y divide-[var(--m2-rule-subtle)]" aria-label="已接入的资源连接器">
          {connectors.map((item) => {
            const { name, version, capabilities } = item.manifest;
            const status = item.lastHealth?.status;
            const health = status ? HEALTH_PILLS[status] : { label: "尚未检测", className: "" };
            return (
              <li key={item.id} className="flex flex-col gap-3 py-3 first:pt-0 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-semibold [overflow-wrap:anywhere]">{name}</span>
                    <span className="m2-tabular text-xs text-[var(--m2-ink-2)]">v{version}</span>
                    <span className={`m2-badge ${health.className}`}>{health.label}</span>
                    {item.hasToken ? <span className="m2-badge">已配密钥</span> : null}
                  </div>
                  <div className="font-mono text-xs text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">{item.baseUrl}</div>
                  <div className="flex flex-wrap gap-1.5" aria-label="连接器能力">
                    {capabilities.media.map((channel) => <span key={channel} className="m2-badge">{CHANNEL_LABELS[channel]}</span>)}
                    {capabilities.subtitles === "text-v1" ? <span className="m2-badge">免Key字幕</span> : null}
                  </div>
                  {status && status !== "ok" && item.lastHealth?.message ? (
                    <p className="text-xs leading-relaxed text-[var(--m2-ink-2)] [overflow-wrap:anywhere]">{item.lastHealth.message}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
                  <Button variant="ghost" size="sm" disabled={pending} aria-label={`检测 ${name}`} onClick={() => mutate(() => reprobeConnectorAction(item.id), "检测通过。")}>检测</Button>
                  <Button variant="ghost" size="sm" disabled={pending} aria-label={`移除 ${name}`} onClick={() => mutate(() => removeConnectorAction(item.id), "连接器已移除。")}>移除</Button>
                  {item.hasToken ? <Button variant="ghost" size="sm" disabled={pending} aria-label={`清除 ${name} 的密钥`} onClick={() => mutate(() => addConnectorAction({ baseUrl: item.baseUrl, bearerToken: "" }), "密钥已清除。")}>清除密钥</Button> : null}
                  <Switch checked={item.enabled} disabled={pending} aria-label={`启用 ${name}`} onCheckedChange={(enabled) => mutate(() => toggleConnectorAction({ connectorId: item.id, enabled }), enabled ? "连接器已启用。" : "连接器已停用。")} />
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mb-3 text-sm text-[var(--m2-ink-2)]">尚未接入资源连接器。</p>
      )}
      <form onSubmit={submit} className="border-t border-[var(--m2-rule-subtle)] pt-3">
        <div className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <label className="min-w-0">
            <span className="m2-field-label">连接器地址 URL</span>
            <input className="m2-input w-full" type="url" name="baseUrl" aria-label="资源连接器地址" placeholder="https://example.com 或 http://127.0.0.1:8787" {...settingsNoAutofill} required disabled={pending} />
          </label>
          <label className="min-w-0">
            <span className="m2-field-label">访问密钥（Bearer Token，可选）</span>
            <input className="m2-input w-full m2-secret-masked" type="text" aria-label="资源连接器访问密钥" placeholder="无鉴权留空；更新同地址时留空保留原密钥" value={bearerToken} onChange={(event) => setBearerToken(event.currentTarget.value)} {...settingsNoAutofill} disabled={pending} />
          </label>
          <Button variant="primary" size="sm" type="submit" className="justify-self-start" disabled={pending}>{pending ? "处理中…" : "接入连接器"}</Button>
        </div>
      </form>
      <ActionFeedback feedback={feedback} />
    </div>
  );
}

export function LegacyDiscoveryUpgradeNotice({
  legacyHint, connectorCount,
}: {
  legacyHint: { hasDbLegacy: boolean; hasEnvLegacy: boolean };
  connectorCount: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  if (!legacyHint.hasDbLegacy && (!legacyHint.hasEnvLegacy || connectorCount > 0)) return null;

  function dismiss() {
    setFeedback(null);
    startTransition(async () => {
      const outcome = await runAction(dismissLegacyDiscoveryUpgradeHintAction, (message) => setFeedback({ ok: false, message }));
      if (!outcome.ok) return;
      if (outcome.value.ok) router.refresh();
      else setFeedback(outcome.value);
    });
  }

  return (
    <div className="mb-4 flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-y border-[var(--m2-rule-subtle)] py-3">
      <div className="min-w-0 flex-1 space-y-1 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
        <p>旧版内置搜索设置已停用。要继续自动搜索，请在下方添加兼容 Mediary Connector 协议的服务地址。</p>
        {legacyHint.hasEnvLegacy ? <p>可从部署环境移除 <code>PANSOU_BASE_URL</code> 和 <code>HAISOU_API_KEY</code>；应用已不再读取它们来搜索。</p> : null}
        <p>从旧版 Docker 部署升级时，替换 Compose 文件后，运行 <code>docker compose up -d --remove-orphans</code> 启动新版并清理旧容器。</p>
        <ActionFeedback feedback={feedback} />
      </div>
      <Button variant="ghost" size="sm" disabled={pending} onClick={dismiss}>不再提示</Button>
    </div>
  );
}
