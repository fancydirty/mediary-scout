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
import { PanSouForm } from "./pansou-form";
import type { ServiceInput, StoredConnectorItem } from "../lib/connector-registry";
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

export function ConnectorConfigPanel({ connectors }: { connectors: StoredConnectorItem[] }) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [editor, setEditor] = useState<{ id: string; mode: "check" | "update" | "rotate" }>();
  const [menu, setMenu] = useState<string>();
  const [confirming, setConfirming] = useState<"remove" | "clear">();
  const [bearerToken, setBearerToken] = useState("");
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
    setBearerToken("");
    setEditor({ id, mode });
  }

  function connectPanSou(input: ServiceInput) {
    mutate(() => addConnectorAction(input), "已连接 PanSou。可用片名检测搜索结果。", () => {
      setAdding(false);
      setEditor(undefined);
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const baseUrl = String(new FormData(form).get("baseUrl") ?? "").trim();
    const token = bearerToken.trim();
    mutate(
      () => addConnectorAction({ baseUrl, ...(token ? { bearerToken: token } : {}) }),
      "已读取服务声明。可用片名检测查询结果。",
      () => {
        setAdding(false);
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
                        <p className="m2-pref-note">{[item.hasToken ? "已配密钥" : "未配密钥", (item.driver || item.definition || item.networkClass === "private") && "仅本机"].filter(Boolean).join(" · ")}</p>
                        {confirming ? (
                          <div className="mt-3">
                            <p className="text-[13px]">{confirming === "remove" ? "移除来源及本机保存的密钥？" : "清除密钥后，可能无法再查询这个服务。"}</p>
                            <div className="mt-3 flex justify-end gap-2">
                              <Button size="sm" variant="ghost" onClick={() => setConfirming(undefined)}>取消</Button>
                              <Button size="sm" variant="danger" onClick={() => confirming === "remove"
                                ? mutate(() => removeConnectorAction(item.id), "来源已移除。")
                                : mutate(() => addConnectorAction({ baseUrl: item.baseUrl, ...(item.driver ? { driver: item.driver } : {}), bearerToken: "" }), "密钥已清除。")}>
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
                            ) : item.driver === "pansou" ? (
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
                {item.driver === "pansou" && mode === "rotate" && (
                  <div className="mt-4"><PanSouForm address={item.baseUrl} pending={pending} onConnect={connectPanSou} onCancel={() => setEditor(undefined)} /></div>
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
          setFeedback(null); setEditor(undefined); setAdding(!adding); setBearerToken("");
        }}>{adding ? "取消添加" : "添加来源"}</Button>
      )}
      {(!connectors.length || adding) && (
        <Tabs defaultValue="service" className={connectors.length ? "mt-4" : ""} onValueChange={() => { setFeedback(null); setBearerToken(""); }}>
          <TabsList className="max-w-full flex-wrap" aria-label="来源接入方式">
            <TabsTrigger value="service" disabled={pending}>连接服务</TabsTrigger>
            <TabsTrigger value="pansou" disabled={pending}>PanSou</TabsTrigger>
            <TabsTrigger value="definition" disabled={pending}>导入定义</TabsTrigger>
          </TabsList>
          <TabsContent value="service" className="mt-4">
            <form onSubmit={submit}>
              <div className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <label className="min-w-0">
                  <span className="m2-field-label">服务地址</span>
                  <input className="m2-input w-full" type="url" name="baseUrl" aria-label="资源连接器地址" placeholder="https://example.com/connector" {...settingsNoAutofill} required disabled={pending} />
                </label>
                <label className="min-w-0">
                  <span className="m2-field-label">访问密钥（可选）</span>
                  <input className="m2-input w-full m2-secret-masked" type="text" aria-label="资源连接器访问密钥" placeholder="无鉴权留空；更新同地址时留空保留原密钥" value={bearerToken} onChange={(event) => setBearerToken(event.currentTarget.value)} {...settingsNoAutofill} disabled={pending} />
                </label>
                <Button variant="primary" size="sm" type="submit" className="justify-self-start" disabled={pending}>{pending ? "处理中…" : "接入连接器"}</Button>
              </div>
            </form>
          </TabsContent>
          <TabsContent value="pansou" className="mt-4">
            <PanSouForm pending={pending} onConnect={connectPanSou} />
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
        <p>旧版搜索设置已停用。已有 PanSou 服务可直接连接，原来的地址和配置请先保留。</p>
        {legacyHint.hasEnvLegacy ? <p>可从部署环境移除 <code>PANSOU_BASE_URL</code> 和 <code>HAISOU_API_KEY</code>；应用已不再读取它们来搜索。</p> : null}
        <p>如果旧版搜索服务与巡影一起部署，请先保留原容器和配置。清理孤立容器可能会移除旧服务。</p>
        <ActionFeedback feedback={feedback} />
      </div>
      <Button variant="ghost" size="sm" disabled={pending} onClick={dismiss}>不再提示</Button>
    </div>
  );
}
