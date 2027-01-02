"use client";

import { useState, useTransition } from "react";
import {
  clearAssrtTokenAction, clearSubdlApiKeyAction, clearTmdbApiKeyAction,
  saveAssrtTokenAction, saveSubdlApiKeyAction, saveTmdbApiKeyAction,
} from "../app/actions";
import { runAction } from "../lib/run-action";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";

const services = {
  assrt: { label: "assrt Token", url: "https://secure.assrt.net/user/register.xml", site: "assrt.net",
    hint: "自动查找中文字幕，所有已连接的网盘都可使用。", save: saveAssrtTokenAction, clear: clearAssrtTokenAction },
  subdl: { label: "SubDL API Key", url: "https://subdl.com/panel/api", site: "SubDL",
    hint: "按 TMDB 编号匹配字幕，可与射手网同时使用。", save: saveSubdlApiKeyAction, clear: clearSubdlApiKeyAction },
  tmdb: { label: "TMDB API Read Token", url: "https://www.themoviedb.org/settings/api", site: "TMDB",
    hint: "使用自己的 Token 直接获取海报、剧照与排期。", save: saveTmdbApiKeyAction, clear: clearTmdbApiKeyAction },
};
export type SourceKey = keyof typeof services;

function tmdbCredentialStatus(saved: boolean, inherited: boolean): string {
  if (saved) return "已使用自有 Token";
  if (inherited) return "当前沿用环境变量";
  return "当前使用内置服务";
}

export function SourceCredential({ kind, configured, inherited }: { kind: SourceKey; configured: boolean; inherited: boolean }) {
  const router = useRouter();
  const service = services[kind];
  const [pending, start] = useTransition();
  const [value, setValue] = useState("");
  const [saved, setSaved] = useState(configured);
  const [result, setResult] = useState<{ success: boolean; message: string }>();
  function submit(clear: boolean) {
    if (pending || (clear ? !saved : !value.trim())) return;
    setResult(undefined);
    start(async () => {
      const reply = await runAction(() => clear ? service.clear() : service.save(value.trim()),
        message => setResult({ success: false, message }));
      if (!reply.ok) return;
      if (!reply.value.success) {
        setResult({ success: false, message: reply.value.message || "操作失败，原配置已保留。" });
        return;
      }
      setValue("");
      setSaved(!clear);
      setResult({ success: true, message: clear ? "已清除本机凭据。" : "已保存。" });
      router.refresh();
    });
  }
  return <form onSubmit={event => { event.preventDefault(); submit(false); }}>
    <p className="mb-4 text-[13px] text-ink-2">{service.hint} <a href={service.url} target="_blank" rel="noreferrer">前往 {service.site} 申请</a></p>
    <label className="field">{service.label}
      <input className="m2-secret-masked" type="text" disabled={pending} {...settingsNoAutofill}
        value={value} placeholder={saved ? "已保存，留空不变" : "填写 " + service.label}
        onChange={event => { setValue(event.target.value); setResult(undefined); }} />
      {kind === "tmdb" && <small>{tmdbCredentialStatus(saved, inherited)}</small>}
    </label>
    {result && <p role={result.success ? "status" : "alert"} className={result.success ? "notice ok" : "notice warn"}>{result.message}</p>}
    <div className="actions">
      {saved && <Button variant="ghost" disabled={pending} onClick={() => submit(true)}>清除</Button>}
      <Button type="submit" disabled={pending || !value.trim()}>{pending ? "处理中…" : "保存"}</Button>
    </div>
  </form>;
}
