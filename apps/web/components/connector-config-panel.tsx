"use client";

import { Ellipsis } from "lucide-react";
import { useState, useTransition, type FormEvent } from "react";
import {
  addConnectorAction,
  dismissLegacyDiscoveryUpgradeHintAction,
  removeConnectorAction,
  reprobeConnectorAction,
  toggleConnectorAction,
} from "../app/actions";
import type { ServiceInput, PublicConnectorItem } from "../lib/connector-registry";
import { connectorLabel } from "../lib/service-status";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { downloadSource, SourceImportForm } from "./source-import-form";
import { Switch } from "./ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { channelNames, ConnectorCheckForm } from "./connector-check";

type ActionResult = { ok: true } | { ok: false; message: string };
type Feedback = { ok: boolean; message: string };

function ActionFeedback({ feedback }: { feedback: Feedback | null }) {
  return (
    <div role="status" className={`text-xs ${feedback ? "mt-2" : ""} ${feedback?.ok ? "text-[var(--m2-ink-2)]" : "text-[var(--m2-danger)]"}`}>
      {feedback?.message}
    </div>
  );
}

function ServiceForm({ pending, onConnect, address, onCancel }: {
  pending: boolean; onConnect: (input: ServiceInput) => void; address?: string; onCancel?: () => void;
}) {
  const [auth, setAuth] = useState(address ? "account" : "none");
  const [format, setFormat] = useState<"auto" | "connector" | "compat-search">("auto");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const read = (name: string) => String(fields.get(name) ?? "");
    const url = read("baseUrl").trim();
    const driver = address || auth === "account" ? "compat-search" as const
      : format === "auto" ? undefined : format;
    onConnect({
      baseUrl: url.includes("://") ? url : "https://" + url,
      ...(driver ? { driver } : {}),
      ...(auth === "token" ? { bearerToken: read("key").trim() } : auth === "none" && address ? { bearerToken: "" } : {}),
      ...(auth === "account" ? { account: { username: read("username").trim(), password: read("password") } } : {}),
    });
  }
  return <form onSubmit={submit} aria-label={address ? "更新登录" : "连接服务"}>
    <fieldset disabled={pending} className="min-w-0 space-y-3">
      <div className="grid min-w-0 grid-cols-1 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
        <label className="min-w-0"><span className="m2-field-label">服务地址</span>
          <input className="m2-input w-full" type="text" name="baseUrl" inputMode="url" placeholder="https://example.com"
            required maxLength={2048} defaultValue={address} readOnly={!!address} {...settingsNoAutofill} /></label>
        <label className="min-w-0"><span className="m2-field-label">认证方式</span>
          <select className="m2-select w-full" value={auth} onChange={e => setAuth(e.currentTarget.value)}>
            <option value="none">无需认证</option>
            <option value="token">访问密钥</option><option value="account">账号密码</option>
          </select>
        </label>
      </div>
      {!address && (
        <label className="block max-w-xs"><span className="m2-field-label">接口格式</span>
          <select className="m2-select w-full" value={auth === "account" ? "compat-search" : format}
            disabled={auth === "account"} onChange={e => setFormat(e.currentTarget.value as "auto" | "connector" | "compat-search")}>
            <option value="auto">自动识别（默认）</option>
            <option value="connector">标准连接器</option>
            <option value="compat-search">通用搜索接口</option>
          </select>
        </label>
      )}
      {auth === "account" ? <div key="account" className="grid gap-3 sm:grid-cols-2">
        <label className="min-w-0"><span className="m2-field-label">账号</span>
          <input className="m2-input w-full" name="username" maxLength={256} required {...settingsNoAutofill} /></label>
        <label className="min-w-0"><span className="m2-field-label">密码</span>
          <input className="m2-input w-full m2-secret-masked" type="text" name="password" maxLength={1024} required {...settingsNoAutofill} /></label>
      </div> : auth === "token" && <label key="token" className="block">
        <span className="m2-field-label">访问密钥</span>
        <input className="m2-input w-full m2-secret-masked" type="text" name="key" pattern=".*\S.*" maxLength={2048} required {...settingsNoAutofill} />
      </label>}
      <p className="m2-pref-note">填写主机能访问的服务根地址。{auth === "account" ? "账号密码只保存在这台主机。" :
        auth === "none" ? address ? "更新后会清除已有登录信息。" : "更新同一地址时会保留已有登录信息。" : "公网服务请使用 HTTPS。"}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" type="submit">{pending ? "连接中…" : address ? "更新登录" : "连接服务"}</Button>
        {onCancel && <Button size="sm" variant="ghost" onClick={onCancel}>取消</Button>}
      </div>
    </fieldset>
  </form>;
}

export function ConnectorConfigPanel({ connectors }: { connectors: PublicConnectorItem[] }) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [editor, setEditor] = useState<{ id: string; mode: "check" | "update" | "rotate" }>();
  const [menu, setMenu] = useState<string>();
  const [confirming, setConfirming] = useState<"remove" | "clear">();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [pending, startTransition] = useTransition();

  function mutate(action: () => Promise<ActionResult>, successMessage: string, onSuccess?: () => void) {
    setMenu(undefined);
    setConfirming(undefined);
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

  function saved(message: string) {
    setEditor(undefined);
    setAdding(false);
    setFeedback({ ok: true, message });
    router.refresh();
  }

  function edit(id: string, mode: "check" | "update" | "rotate") {
    setAdding(false);
    setFeedback(null);
    setMenu(undefined);
    setEditor({ id, mode });
  }

  function connect(input: ServiceInput) {
    mutate(() => addConnectorAction(input), "服务已连接。可用片名检测搜索结果。", () => {
      setAdding(false);
      setEditor(undefined);
    });
  }

  return (
    <div aria-busy={pending}>
      {connectors.length ? (
        <ul className="divide-y divide-[var(--m2-rule-subtle)]" aria-label="已接入的资源连接器">
          {connectors.map((item) => {
            const { name, version, capabilities } = item.manifest;
            const health = connectorLabel(item);
            const mode = editor?.id === item.id ? editor.mode : undefined;
            const showCheck = mode === "check" && item.enabled;
            const queryTypes = capabilities.mediaQuery?.types?.map(t => ({ movie: "电影", tv: "剧集", anime: "动画" })[t]);
            const support = [...new Set(capabilities.media.map(c => channelNames[c]))];
            if (capabilities.subtitles === "text-v1") support.push("文本字幕");
            const seen = item.lastHealth?.matched?.map(c => channelNames[c]);
            return (
              <li key={item.id} className="py-4 first:pt-1">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div className="min-w-0 flex-[1_1_240px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold [overflow-wrap:anywhere]">{name}</span>
                      <span className={`m2-badge ${health.className}`}>{health.label}</span>
                    </div>
                    <p className="m2-pref-note [overflow-wrap:anywhere]">{[queryTypes?.join("、"), seen?.length ? "上次查到 · " + seen.join("、") : support.join("、") || "未声明搜索能力"].filter(Boolean).join(" · ")}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button variant="ghost" size="sm" disabled={pending || !item.enabled} aria-label={`检测 ${name}`}
                      aria-expanded={showCheck} onClick={() => showCheck ? setEditor(undefined) : edit(item.id, "check")}>{showCheck ? "收起" : "检测"}</Button>
                    <Switch checked={item.enabled} disabled={pending} aria-label={`启用 ${name}`} onCheckedChange={(enabled) =>
                      mutate(() => toggleConnectorAction({ connectorId: item.id, enabled }), enabled ? "已启用。" : "已停用。")} />
                    <Popover open={menu === item.id} onOpenChange={open => { setMenu(open ? item.id : undefined); setConfirming(undefined); }}>
                      <PopoverTrigger asChild>
                        <Button variant="ghost" size="icon" disabled={pending} aria-label={`管理 ${name}`}><Ellipsis size={18} aria-hidden /></Button>
                      </PopoverTrigger>
                      <PopoverContent className="w-[min(300px,calc(100vw-24px))] p-4" aria-label={`管理 ${name}`}>
                        <p className="m-0 text-sm font-medium [overflow-wrap:anywhere]">{name} · v{version}</p>
                        <p className="m2-pref-note [overflow-wrap:anywhere]">{item.baseUrl}</p>
                        <p className="m2-pref-note">{[item.hasToken ? "已配置认证" : "无需认证", (item.compatible || item.definition || item.networkClass === "private") && "仅本机"].filter(Boolean).join(" · ")}</p>
                        {confirming ? (
                          <div className="mt-3">
                            <p className="text-[13px]">{confirming === "remove" ? "移除来源及本机保存的密钥？" : "清除密钥后，可能无法再查询这个服务。"}</p>
                            <div className="mt-3 flex justify-end gap-2">
                              <Button size="sm" variant="ghost" onClick={() => setConfirming(undefined)}>取消</Button>
                              <Button size="sm" variant="danger" onClick={() => confirming === "remove"
                                ? mutate(() => removeConnectorAction(item.id), "来源已移除。")
                                : mutate(() => addConnectorAction({ baseUrl: item.baseUrl, ...(item.compatible ? { driver: "compat-search" as const } : {}), bearerToken: "" }), "密钥已清除。")}>
                                {confirming === "remove" ? "确认移除" : "确认清除"}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="mt-3 flex flex-col items-stretch">
                            {item.definition ? (
                              <>
                                <Button className="justify-start" variant="ghost" size="sm" onClick={() => { downloadSource(item.definition!); setMenu(undefined); }}>导出定义</Button>
                                <Button className="justify-start" variant="ghost" size="sm" onClick={() => edit(item.id, "update")}>更新定义</Button>
                                {item.hasToken && <Button className="justify-start" variant="ghost" size="sm" onClick={() => edit(item.id, "rotate")}>更换密钥</Button>}
                              </>
                            ) : item.compatible ? (
                              <>
                                <Button className="justify-start" variant="ghost" size="sm" onClick={() => edit(item.id, "rotate")}>更新登录</Button>
                                {item.hasToken && <Button className="justify-start" variant="ghost" size="sm" onClick={() => setConfirming("clear")}>清除登录信息</Button>}
                              </>
                            ) : (
                              <>
                                <Button className="justify-start" variant="ghost" size="sm" onClick={() =>
                                  mutate(() => reprobeConnectorAction(item.id), "已刷新服务声明，保留上次查询结果。")}>更新服务声明</Button>
                                {item.hasToken && <Button className="justify-start" variant="ghost" size="sm" onClick={() => setConfirming("clear")}>清除密钥</Button>}
                              </>
                            )}
                            <Button className="justify-start text-[var(--m2-danger)]" variant="ghost" size="sm" onClick={() => setConfirming("remove")}>移除来源</Button>
                          </div>
                        )}
                      </PopoverContent>
                    </Popover>
                  </div>
                </div>
                {showCheck && <ConnectorCheckForm key={item.rev} item={item} />}
                {item.compatible && mode === "rotate" && (
                  <div className="mt-4"><ServiceForm address={item.baseUrl} pending={pending} onConnect={connect} onCancel={() => setEditor(undefined)} /></div>
                )}
                {item.definition && (mode === "update" || mode === "rotate") && (
                  <div className="mt-4">
                    <SourceImportForm key={mode + item.rev} item={item} rotateKey={mode === "rotate"}
                      onSaved={saved} onCancel={() => setEditor(undefined)} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {!!connectors.length && (
        <Button variant="secondary" size="sm" aria-expanded={adding} disabled={pending} onClick={() => {
          setFeedback(null); setEditor(undefined); setAdding(!adding);
        }}>{adding ? "取消添加" : "添加来源"}</Button>
      )}
      {(!connectors.length || adding) && (
        <Tabs defaultValue="service" className={connectors.length ? "mt-4" : ""} onValueChange={() => { setFeedback(null); }}>
          <TabsList className="max-w-full flex-wrap" aria-label="来源接入方式">
            <TabsTrigger value="service" disabled={pending}>连接服务</TabsTrigger>
            <TabsTrigger value="definition" disabled={pending}>导入定义</TabsTrigger>
          </TabsList>
          <TabsContent value="service" className="mt-4">
            <ServiceForm pending={pending} onConnect={connect} />
          </TabsContent>
          <TabsContent value="definition" className="mt-4">
            <SourceImportForm onSaved={saved} onCancel={() => setAdding(false)} />
          </TabsContent>
        </Tabs>
      )}
      <ActionFeedback feedback={feedback} />
    </div>
  );
}

export function LegacyDiscoveryUpgradeNotice({
  legacyHint, connectorCount, hasProwlarr, needsDriveSource, composeAddress,
}: {
  legacyHint: { hasDbLegacy: boolean; hasEnvLegacy: boolean; upgradedFromV1?: boolean };
  connectorCount: number;
  hasProwlarr?: boolean;
  needsDriveSource?: boolean | undefined;
  composeAddress?: string | undefined;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const needsSource = Boolean(legacyHint.upgradedFromV1 && (needsDriveSource ?? (connectorCount === 0 && !hasProwlarr)));
  if (!needsSource && !legacyHint.hasDbLegacy && (!legacyHint.hasEnvLegacy || connectorCount > 0)) return null;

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
        {needsSource ? <>
          <p className="font-semibold text-[var(--m2-ink)]">接入片源连接器</p>
          <p>片库里的影片可以照常播放。要继续自动追更，请在「资源来源」中选择「连接服务」。</p>
          <p>如果旧版搜索容器仍在同一网络运行，可填入 <code className="select-all">{composeAddress}</code>，也可以接入新连接器。</p>
        </> : <p>旧版搜索设置已停用。请保留原来的地址和配置，在「连接服务」中重新接入。</p>}
        {legacyHint.hasEnvLegacy ? <p>旧版环境变量不再用于搜索。确认新连接可用后，可以移除旧配置。</p> : null}
        <p>如果旧版搜索服务与巡影一起部署，请先保留原容器和配置。清理孤立容器可能会移除旧服务。</p>
        <ActionFeedback feedback={feedback} />
      </div>
      <Button variant="ghost" size="sm" disabled={pending} onClick={dismiss}>不再提示</Button>
    </div>
  );
}
