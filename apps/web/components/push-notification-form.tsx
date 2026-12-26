"use client";

import { useRef, useState, useTransition } from "react";
import { ExternalLink, Globe2, MessageSquare, Send, Smartphone } from "lucide-react";
import type { PushChannelKey } from "@media-track/workflow";
import { clearPushChannelAction, savePushSettingsAction, testPushNotificationAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";
import { Row, SettingsDialog, State } from "./settings/companion-ui";

const channelsById = {
  bark: { label: "Bark", icon: Smartphone, field: "Bark Key", help: "从 iPhone 上的 Bark 复制 Key 或完整推送地址。",
    link: "https://apps.apple.com/cn/app/bark/id1403753865" },
  serverchan: { label: "Server酱 Turbo", icon: Send, field: "SendKey", help: "登录 Server酱后复制 SendKey。",
    link: "https://sct.ftqq.com" },
  wecom: { label: "企业微信机器人", icon: MessageSquare, field: "群机器人 Webhook 地址", help: "在企业微信群中添加机器人并复制 Webhook。",
    link: "https://developer.work.weixin.qq.com/document/path/91770" },
  webhook: { label: "通用 Webhook", icon: Globe2, field: "Webhook 地址", help: "向接收端发送 POST JSON 请求。", link: null },
} as const;
type ChannelState = { key: PushChannelKey; saved: boolean; inherited: boolean };
type EditorAction = "test" | "save" | "clear";

function NotificationEditor({ channel, editorId, close, onSaved }: {
  channel: ChannelState; editorId: number; close: () => void; onSaved: (saved: boolean, editorId: number) => void;
}) {
  const { key, saved, inherited } = channel;
  const { field, label, help, link } = channelsById[key];
  const [enabled, enable] = useState(saved || inherited);
  const [value, setValue] = useState("");
  const [pending, start] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string; retry: boolean }>();
  const canTest = enabled && (!!value.trim() || saved || inherited);
  const canSave = enabled && !!value.trim() && !result?.retry;
  const fail = (text: string, retry = false) => setResult({ ok: false, text, retry });
  const actions: Record<EditorAction, {
    enabled: boolean;
    run: (settings: Record<string, string>) => ReturnType<typeof savePushSettingsAction>;
  }> = {
    test: { enabled: canTest, run: settings => testPushNotificationAction(settings, [key]) },
    save: { enabled: canSave, run: settings => savePushSettingsAction(settings) },
    clear: { enabled: saved, run: () => clearPushChannelAction(key) },
  };
  function submit(action: EditorAction) {
    const entry = actions[action];
    if (pending || !entry.enabled) return;
    setResult(undefined);
    start(async () => {
      const settings = { [key]: value.trim() };
      const response = await runAction(() => entry.run(settings), text => fail(text, action === "test"));
      if (!response.ok) return;
      const reply = response.value;
      if (action === "test") {
        const receipt = reply.results?.find(row => row.key === key);
        if (!reply.success || !receipt?.accepted) {
          fail((receipt?.reason ?? reply.message ?? "没有收到有效回执。") + " 原配置已保留。", true);
          return;
        }
        setResult({ ok: true, text: key === "webhook" ? "Webhook 端点已接受测试请求。" : label + " 已接受测试通知。", retry: false });
        return;
      }
      if (!reply.success) { fail(reply.message ?? "保存失败，原配置已保留。"); return; }
      setValue("");
      onSaved(action === "save", editorId);
    });
  }

  return <SettingsDialog title={label} onClose={close}>
    <Row name="接收获取进展" hint={inherited ? saved ? "清除自有凭据后将沿用实例配置。" : "沿用实例配置，可填写自己的凭据。" : undefined}>
      <Switch aria-label="接收获取进展" checked={enabled} disabled={pending || inherited}
        onCheckedChange={next => { enable(next); setValue(""); setResult(undefined); }} />
    </Row>
    {enabled && <label className="field">{field}
      <input type="text" value={value} className="m2-secret-masked" {...settingsNoAutofill} disabled={pending}
        placeholder={saved ? "已保存，留空不改" : inherited ? "沿用实例配置" : "填写 " + field}
        onChange={event => { setValue(event.target.value); setResult(undefined); }} />
      <small>{help} {link && <a href={link} target="_blank" rel="noreferrer">获取方法 <ExternalLink size={12} className="inline" /></a>}</small>
    </label>}
    {!enabled && saved && <p className="notice warn">清除后将停止向该渠道发送通知。</p>}
    {result && <p className={result.ok ? "notice ok" : "notice warn"} role={result.ok ? "status" : "alert"}>{result.text}</p>}
    <div className="actions">
      {saved && <Button variant={enabled ? "ghost" : "danger"} disabled={pending} className="mr-auto"
        onClick={() => submit("clear")}>{enabled ? "清除" : "确认清除"}</Button>}
      {enabled && <Button variant="secondary" disabled={pending || !canTest}
        onClick={() => submit("test")}>{result?.retry ? "重试" : "测试通知"}</Button>}
      {enabled ? <Button disabled={!canSave || pending} onClick={() => submit("save")}>保存</Button> :
        <Button variant="secondary" onClick={close}>取消</Button>}
    </div>
  </SettingsDialog>;
}

export function PushNotificationForm({ channels }: { channels: ChannelState[] }) {
  const router = useRouter();
  const [selected, select] = useState<{ key: PushChannelKey; id: number }>();
  const editorSeq = useRef(0);
  // The editor unmounts on success. Keep the receipt in its parent until
  // the server supplies fresh status, without retaining any draft secret.
  const [confirmed, setConfirmed] = useState<{ source: ChannelState[]; rows: ChannelState[] }>();
  const rows = confirmed?.source === channels ? confirmed.rows : channels;
  const active = rows.filter(c => c.saved || c.inherited).length;
  const current = selected ? rows.find(c => c.key === selected.key) : undefined;
  return <section className="setting-group notify">
    <div className="between"><h3>获取通知</h3><small>{active ? "已开启 " + active + " 个渠道" : "按需开启"}</small></div>
    <div className="channel-list">
      {rows.map(channel => {
        const { key, saved, inherited } = channel;
        const { label, icon } = channelsById[key];
        return <Row key={key} icon={icon} name={label} onClick={() => { editorSeq.current += 1; select({ key, id: editorSeq.current }); }}>
          <State tone={saved || inherited ? undefined : "dim"}>{saved ? "已开启" : inherited ? "沿用实例" : "未连接"}</State>
        </Row>;
      })}
    </div>
    {current && selected && <NotificationEditor key={`${current.key}:${selected.id}`} channel={current} editorId={selected.id}
      close={() => select(undefined)} onSaved={(saved, editorId) => {
        setConfirmed({ source: channels, rows: rows.map(row => row.key === current.key ? { ...row, saved } : row) });
        select(open => open?.id === editorId ? undefined : open);
        router.refresh();
      }} />}
  </section>;
}
