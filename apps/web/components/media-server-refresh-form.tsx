"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { RefreshCw } from "lucide-react";
import type { MediaServerChannelKey as Channel } from "@media-track/workflow";
import {
  clearMediaServerChannelAction, getMediaServerSettingsAction, saveMediaServerSettingsAction, testMediaServerRefreshAction,
  type MediaServerFormInput,
} from "../app/actions";
import { useRouter } from "../lib/use-router";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";
import { Picker, Row, SettingsDialog } from "./settings/companion-ui";

type Configuration = NonNullable<Awaited<ReturnType<typeof getMediaServerSettingsAction>>>;
type ChannelDraft = { url: string; secret: string };
const targets = [["emby", "Emby"], ["jellyfin", "Jellyfin"], ["plex", "Plex"], ["webhook", "Webhook"]] as const;
const fields = {
  emby: ["embyUrl", "embyApiKey"], jellyfin: ["jellyfinUrl", "jellyfinApiKey"], plex: ["plexUrl", "plexToken"],
} as const;

function MediaServerEditor({ config, reload, onPatchChannel }: {
  config: Configuration;
  reload: () => Promise<Configuration | null>;
  onPatchChannel: (channel: Channel, patch: Configuration[Channel], nextDelay?: number) => void;
}) {
  const router = useRouter();
  const [channel, select] = useState<Channel>(() => targets.find(([key]) => config[key].configured || config[key].url)?.[0] ?? "emby");
  const [drafts, setDrafts] = useState<Partial<Record<Channel, ChannelDraft>>>({});
  const [delay, setDelay] = useState(config.delaySeconds);
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ success: boolean; message: string }>();
  const current = config[channel];
  const draftState = drafts[channel];
  const url = draftState?.url ?? current.url;
  const secret = draftState?.secret ?? "";
  const name = targets.find(([key]) => key === channel)![1];
  const webhook = channel === "webhook";
  const environment = current.configured && !current.saved;
  const delays = [...new Set([0, 5, 15, 30, 60, 120, config.delaySeconds])].sort((a, b) => a - b);

  const updateDraft = (patch: Partial<ChannelDraft>) => {
    setDrafts(prev => ({
      ...prev,
      [channel]: {
        url: patch.url ?? prev[channel]?.url ?? current.url,
        secret: patch.secret ?? prev[channel]?.secret ?? "",
      },
    }));
  };

  function submit(action: "clear" | "save" | "test") {
    if (pending) return;
    const trimmedUrl = url.trim();
    const trimmedSecret = secret.trim();
    const channelDirty = webhook
      ? Boolean(trimmedSecret)
      : trimmedUrl !== current.url.trim() || Boolean(trimmedSecret);
    const payload: MediaServerFormInput = { delaySeconds: delay };
    if (action === "test" || channelDirty) {
      if (channel === "webhook") {
        if (trimmedSecret) payload.webhookUrl = trimmedSecret;
      } else {
        const [address, key] = fields[channel];
        if (trimmedUrl) payload[address] = trimmedUrl;
        if (trimmedSecret) payload[key] = trimmedSecret;
      }
    }
    setMessage(undefined);
    start(async () => {
      const result = await runAction(() => {
        if (action === "clear") return clearMediaServerChannelAction(channel);
        if (action === "test") return testMediaServerRefreshAction(payload, channel);
        return saveMediaServerSettingsAction(payload);
      }, text => setMessage({ success: false, message: text }));
      if (!result.ok) return;
      const reply = result.value;
      if (!reply.success) { setMessage({ success: false, message: reply.message ?? "操作失败，原设置已保留。" }); return; }
      setMessage({ success: true, message: action === "test" ? name + " 已接受刷新请求。" : action === "save" ? "已保存。" : "已清除本机配置。" });
      if (action === "test") return;
      setDrafts(prev => {
        const next = { ...prev };
        delete next[channel];
        return next;
      });
      if (action === "clear") {
        onPatchChannel(channel, { url: "", saved: false, configured: environment });
        setDelay(config.delaySeconds);
      } else if (channelDirty) {
        onPatchChannel(
          channel,
          { url: webhook ? "" : trimmedUrl, saved: true, configured: true },
          delay,
        );
      } else {
        onPatchChannel(channel, current, delay);
      }
      const fresh = await reload();
      if (fresh && action === "clear") setDelay(fresh.delaySeconds);
      else if (fresh && action === "save") setDelay(fresh.delaySeconds);
      router.refresh();
    });
  }
  const trimmedUrl = url.trim();
  const trimmedSecret = secret.trim();
  const channelDirty = webhook
    ? Boolean(trimmedSecret)
    : trimmedUrl !== current.url.trim() || Boolean(trimmedSecret);
  const delayDirty = delay !== config.delaySeconds;
  const empty = !current.configured && !trimmedSecret && !trimmedUrl;
  const needsUrl = !webhook && !trimmedUrl && (!environment || Boolean(trimmedSecret));
  const saveDisabled = pending || (channelDirty ? needsUrl : !delayDirty);
  return <form onSubmit={event => { event.preventDefault(); submit("save"); }}
    onChange={() => setMessage(undefined)}>
    <Row name="服务器">
      <Picker label="外部服务器" options={targets} disabled={pending} value={channel} onChange={key => {
        select(key); setMessage(undefined);
      }} />
    </Row>
    {environment && <p className="m2-pref-note">当前使用实例配置。填写新地址时需要同时提供新密钥。</p>}
    {!webhook && <label className="field">服务地址
      <input type="text" inputMode="url" disabled={pending} value={url} {...settingsNoAutofill}
        onChange={event => updateDraft({ url: event.target.value })} aria-label={name + " 服务地址"}
        placeholder={environment ? "沿用实例配置" : channel === "plex" ? "http://192.168.x.x:32400" : "http://192.168.x.x:8096"} />
    </label>}
    <label className="field">{webhook ? "入库 Webhook 地址" : channel === "plex" ? "Plex Token" : name + " API 密钥"}
      <input type="text" className="m2-secret-masked" value={secret} disabled={pending} {...settingsNoAutofill}
        onChange={event => updateDraft({ secret: event.target.value })} placeholder={current.saved ? "已保存，留空不改" :
          environment ? "沿用实例配置" : webhook ? "https://example.com/library-landed" : "填写密钥"} />
      {webhook && <small>适用于飞牛 fnOS 或脚本桥接。新文件落盘后发送 JSON。</small>}
    </label>
    <Row name="刷新延迟" hint="给挂载目录留出更新缓存的时间。所有服务共用。">
      <Picker label="刷新延迟" value={String(delay)} disabled={pending} onChange={v => { setDelay(Number(v)); setMessage(undefined); }}
        options={delays.map(n => [String(n), n ? n + " 秒" + (n === 5 ? "（默认）" : "") : "立即"] as const)} />
    </Row>
    {message && <p role={message.success ? "status" : "alert"} className={message.success ? "notice ok" : "notice warn"}>{message.message}</p>}
    <div className="actions">
      {(current.saved || current.url) && <Button className="mr-auto" variant="ghost" disabled={pending}
        onClick={() => submit("clear")}>清除</Button>}
      <Button variant="secondary" disabled={pending || empty || needsUrl} onClick={() => submit("test")}>测试刷新</Button>
      <Button type="submit" disabled={saveDisabled}>{pending ? "处理中…" : "保存"}</Button>
    </div>
  </form>;
}

export function MediaServerRefreshForm({ configured, scope }: { configured: boolean; scope: string }) {
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState<Configuration | null>();
  const requestSeq = useRef(0);
  const reload = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      const value = await getMediaServerSettingsAction(scope);
      if (seq === requestSeq.current) setConfig(value);
      return value;
    } catch {
      if (seq === requestSeq.current) setConfig(null);
      return null;
    }
  }, [scope]);
  const patchChannel = useCallback((channel: Channel, patch: Configuration[Channel], nextDelay?: number) => {
    setConfig(prev => prev ? {
      ...prev,
      ...(nextDelay !== undefined ? { delaySeconds: nextDelay } : {}),
      [channel]: patch,
    } : prev);
  }, []);
  useEffect(() => {
    if (!open) return;
    void reload();
    return () => { requestSeq.current += 1; };
  }, [open, reload]);
  return <>
    <Row icon={RefreshCw} name="外部媒体服务器" hint="Emby、Jellyfin、Plex 与 Webhook" onClick={() => setOpen(true)}>
      {configured && <small>已配置</small>}
    </Row>
    {open && <SettingsDialog title="外部媒体服务器" body="新视频入库后通知刷新。" onClose={() => { setOpen(false); setConfig(undefined); }}>
      {config ? <MediaServerEditor config={config} reload={reload} onPatchChannel={patchChannel} /> :
        config === undefined ? <p role="status">正在读取配置…</p> :
          <p className="notice warn" role="alert">暂时无法读取设置。<button type="button" onClick={() => void reload()}>重试</button></p>}
    </SettingsDialog>}
  </>;
}
