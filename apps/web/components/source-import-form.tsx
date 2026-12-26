"use client";

import { useRef, useState, useTransition, type FormEvent } from "react";
import { FileUp } from "lucide-react";
import type { JsonSourceDefinition } from "@media-track/workflow";
import { installSourceAction, previewSourceAction } from "../app/actions";
import type { StoredConnectorItem } from "../lib/connector-registry";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { Button } from "./ui/button";
import { Picker } from "./settings/companion-ui";
import { TestQueryFields, channelNames, testQuery } from "./connector-check";

export function sourceImportSavedMessage(
  saved: Pick<StoredConnectorItem, "manifest" | "enabled" | "lastHealth">,
  isUpdate: boolean,
) {
  const outcome = saved.lastHealth?.outcome === "empty"
    ? "查询成功，未命中"
    : saved.lastHealth?.outcome === "partial" || saved.lastHealth?.status === "degraded"
      ? "已查到部分候选（查询不完整）"
      : "已查到候选";
  return `${saved.manifest.name} ${isUpdate ? "已更新" : "已添加"} · ${outcome}${saved.enabled ? "" : " · 仍为停用状态"}`;
}

export function downloadSource(definition: JsonSourceDefinition) {
  const blob = new Blob([JSON.stringify(definition)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${definition.id}-${definition.version}.mediary.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

interface Props {
  item?: StoredConnectorItem;
  rotateKey?: boolean;
  onSaved: (message: string) => void;
  onCancel: () => void;
}

const authNames = { "x-api-key": "X-Api-Key", bearer: "Bearer Token", none: "无需密钥" };

export function SourceImportForm({ item, rotateKey, onSaved, onCancel }: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [raw, setRaw] = useState("");
  const [choices, setChoices] = useState<JsonSourceDefinition[]>(rotateKey && item?.definition ? [item.definition] : []);
  const [index, setIndex] = useState(0);
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const definition = choices[index];

  function preview(file?: File) {
    setError("");
    start(async () => {
      let value = raw.trim();
      if (file) {
        if (file.size > 64 * 1024) { setError("定义文件不能超过 64 KiB。"); return; }
        try { value = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
        catch { setError("无法读取文件，请选择 UTF-8 编码的 JSON。"); return; }
      }
      const kind = !file && /^https?:\/\//i.test(value) ? "url" : "text";
      const result = await runAction(() => previewSourceAction({ kind, value }), setError);
      if (!result.ok) return;
      if (!result.value.ok) { setError(result.value.message); return; }
      const next = result.value.definitions.filter(d => !item || d.id === item.definition?.id);
      if (!next.length) { setError("文件中没有当前来源的定义，请核对来源 ID。"); return; }
      setChoices(next);
      setIndex(0);
      setRaw("");
    });
  }

  function install(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!definition) return;
    const data = new FormData(event.currentTarget);
    const query = testQuery(data);
    if (query.error) { setError(query.error); return; }
    const baseUrl = item?.baseUrl ?? String(data.get("serviceUrl") ?? "").trim();
    const accessKey = String(data.get("accessKey") ?? "").trim();
    setError("");
    start(async () => {
      const result = await runAction(() => installSourceAction({
        baseUrl, definition: JSON.stringify(definition), test: query.input, ...(accessKey ? { accessKey } : {}),
        ...(item ? { replace: { id: item.id, rev: item.rev } } : {}),
      }), setError);
      if (!result.ok) return;
      if (!result.value.ok) { setError(result.value.message); return; }
      onSaved(sourceImportSavedMessage(result.value.item, Boolean(item)));
    });
  }

  const prior = item?.definition;
  const retainKey = !rotateKey && prior && definition && item?.hasToken && prior.auth === definition.auth &&
    prior.request.method === definition.request.method && prior.request.path === definition.request.path;
  const feedback = error && <p role="alert" className="mt-2 text-[13px] leading-5 text-[var(--m2-danger)]">{error}</p>;
  if (!definition) return (
    <form aria-label={item ? "更新来源定义" : "导入来源定义"} onSubmit={e => { e.preventDefault(); preview(); }}>
      <label>
        <span className="m2-field-label">{item ? `更新 ${item.manifest.name} · v${item.manifest.version}` : "定义链接或 JSON 内容"}</span>
        <textarea className="m2-textarea block min-h-20" rows={2} placeholder="粘贴定义链接或 JSON，也可以选择文件"
          required maxLength={65536} disabled={pending} {...settingsNoAutofill} value={raw} onChange={e => setRaw(e.target.value)} />
      </label>
      <input ref={fileInput} type="file" hidden accept=".json,application/json" aria-label="来源定义文件" disabled={pending}
        onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) preview(file); }} />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="secondary" onClick={() => fileInput.current?.click()} disabled={pending}>
          <FileUp size={15} aria-hidden />选择文件
        </Button>
        {item && <Button size="sm" variant="ghost" disabled={pending} onClick={onCancel}>取消</Button>}
        <Button type="submit" size="sm" className="ml-auto" disabled={pending || !raw.trim()}>{pending ? "读取中…" : "读取定义"}</Button>
      </div>
      {feedback}
    </form>
  );
  const { name, version, channels, auth, request, samples, types } = definition;
  return (
    <form onSubmit={install} aria-label="验证来源定义">
      <fieldset className="min-w-0" disabled={pending}>
        {choices.length > 1 && <div className="mb-4">
          <span className="m2-field-label">选择要添加的来源</span>
          <Picker label="选择要添加的来源" value={String(index)} disabled={pending}
            onChange={value => { setIndex(Number(value)); setError(""); }}
            options={choices.map((entry, i) => [String(i), entry.name + " · " + entry.id + " · v" + entry.version] as const)} />
        </div>}
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-[1_1_190px] [overflow-wrap:anywhere]">
            <p className="text-sm font-semibold">{name} <span className="m2-tabular font-normal text-[var(--m2-ink-2)]">
              {item && !rotateKey ? `v${item.manifest.version} → ` : ""}v{version}</span></p>
            <p className="m2-pref-note">{[channels.map(c => channelNames[c]).join("、"), types?.map(t => ({ movie: "电影", tv: "剧集", anime: "动画" })[t]).join("、"),
              authNames[auth], samples?.length ? `${samples.length} 个样例通过` : "未附样例"].filter(Boolean).join(" · ")}</p>
            <p className="m2-pref-note"><code>{request.method} {item?.baseUrl}{request.path}</code></p>
          </div>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => {
            if (rotateKey) onCancel(); else { setChoices([]); setError(""); }
          }}>{rotateKey ? "取消" : "重新选择"}</Button>
        </div>
        <div key={definition.id}>
          <div className="mb-3 grid gap-3 sm:grid-cols-[repeat(auto-fit,minmax(min(100%,210px),1fr))]">
            {!item && <label className="min-w-0">
              <span className="m2-field-label">服务地址</span>
              <input type="url" name="serviceUrl" className="m2-input" required placeholder="https://example.com" {...settingsNoAutofill} />
            </label>}
            {auth !== "none" && <label className="min-w-0">
              <span className="m2-field-label">{rotateKey ? "新访问密钥" : "访问密钥"}</span>
              <input type="text" name="accessKey" className="m2-input m2-secret-masked" required={!retainKey} maxLength={2048}
                placeholder={retainKey ? "留空保留本机密钥" : "仅保存在这台主机上"} {...settingsNoAutofill} />
            </label>}
          </div>
          <TestQueryFields pending={pending} submitText={item ? "检测并更新" : "检测并添加"}
            showContext={Boolean(definition.requires?.length || definition.types)}
            note="只向上面的服务发送测试查询，验证通过后保存在本机。导出定义不含地址和密钥。" />
        </div>
        {item && !rotateKey && <Button variant="ghost" size="sm" disabled={pending} onClick={onCancel}>取消更新</Button>}
      </fieldset>
      {feedback}
    </form>
  );
}
