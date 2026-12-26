"use client";

import { useState, useTransition, type FormEvent } from "react";
import type { ConnectorChannel, DiscoveryObservation } from "@media-track/workflow";
import { verifyConnectorAction, verifyProwlarrAction } from "../app/actions";
import type { StoredConnectorItem } from "../lib/connector-registry";
import type { DiscoveryCheck } from "../lib/discovery-verification";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";
import { Picker } from "./settings/companion-ui";

export const channelNames: Record<ConnectorChannel, string> = {
  "115": "115", quark: "夸克", uc: "UC", guangya: "光鸭", "123": "123", tianyi: "天翼", magnet: "磁力",
};
const fields = { tmdbId: "TMDB 编号", imdbId: "IMDb 编号", year: "年份", season: "季号", episode: "集号" };
const reasons: Record<string, string> = {
  auth: "请检查登录信息", auth_failed: "请检查登录信息", missing_credential: "请重新填写登录信息",
  CONNECTOR_AUTH: "请检查登录信息", CONNECTOR_BAD_HITS: "没有符合请求格式的结果",
  CONNECTOR_UNREACHABLE: "暂时无法连接", CONNECTOR_INVALID_JSON: "返回格式有误",
  PROWLARR_AUTH_FAILED: "请检查 API Key", PROWLARR_BAD_RESPONSE: "返回格式有误",
  PROWLARR_UNREACHABLE: "请检查服务连接和已启用的种子索引器", no_magnet: "已返回条目，但没有可用磁力",
  timeout: "查询超时", rate_limited: "查询过于频繁", unsupported_type: "不支持这类作品",
  no_source: "没有可用的上游", unsupported_context: "需补充作品信息", incompatible_text: "正文不符合文本字幕格式",
  no_sample: "没有样本", truncated: "只取得部分结果", invalid_hits: "部分条目格式有误", upstream: "上游服务异常",
  disabled: "来源已停用", no_capability: "未声明可用能力", channel_mismatch: "网盘类型不匹配",
};

export function observationText(result: DiscoveryObservation, file = false) {
  const reason = result.reason && reasons[result.reason];
  switch (result.status) {
    case "found": return file ? "正文格式有效" : [`找到 ${result.count} 条候选`, result.matched?.map(c => channelNames[c]).join("、")].filter(Boolean).join(" · ");
    case "empty": return "已查询，未命中";
    case "partial": return `查询不完整，已返回 ${result.count} 条${reason ? " · " + reason : ""}`;
    case "skipped": return result.missing?.length ? "缺少" + result.missing.map(k => fields[k]).join("、") : (reason ?? "未查询");
    case "failed": return reason ?? "请求失败，请检查服务";
  }
}

export function DiscoveryResults({ check }: { check: DiscoveryCheck }) {
  const d = check.diagnostics;
  const rows = [
    ["搜索服务", d && [d.authEnabled ? "需要认证" : "无需认证", d.channelCount != null && `${d.channelCount} 个频道`,
      d.pluginCount != null && `${d.pluginCount} 个插件`, d.tgReachable === false && "频道网络不可达"].filter(Boolean).join(" · ")],
    ["服务声明", !d && (check.manifest?.status === "changed" ? "已变化，请更新声明后再试" : check.manifest?.status === "failed"
      ? reasons[check.manifest.reason ?? ""] ?? "未能读取，请检查地址与服务" : check.manifest && "已读取")],
    ["片源", check.media && observationText(check.media)],
    ["字幕", check.subtitles?.search && observationText(check.subtitles.search)],
    ["字幕正文", check.subtitles?.fetch && observationText(check.subtitles.fetch, true)],
  ] as const;
  return (
    <div role="status" className="mt-3 text-[13px] leading-6">
      {check.reason && <p>{reasons[check.reason] ?? "无法检测该来源"}</p>}
      <dl>{rows.map(([name, value]) => value && (
        <div key={name} className="grid grid-cols-[5em_1fr] gap-3">
          <dt className="text-[var(--m2-ink-2)]">{name}</dt><dd className="m2-tabular">{value}</dd>
        </div>
      ))}</dl>
    </div>
  );
}

export function testQuery(form: FormData) {
  const text = (key: string) => String(form.get(key) ?? "").trim();
  const keyword = text("keyword"), mediaType = text("mediaType"), tmdbId = text("tmdbId");
  if (!keyword) return { error: "请输入测试片名。" } as const;
  if ((mediaType || Object.keys(fields).some(k => text(k))) && (!tmdbId || !mediaType)) {
    return { error: "按作品检测时，请填写 TMDB 编号并选择作品类型。" } as const;
  }
  const mediaContext = tmdbId ? {
    mediaType, tmdbId: Number(tmdbId),
    ...(text("imdbId") ? { imdbId: text("imdbId") } : {}),
    ...(text("year") ? { year: Number(text("year")) } : {}),
    ...(text("season") ? { season: Number(text("season")) } : {}),
  } : undefined;
  return { input: { keyword, mediaContext, ...(text("episode") ? { episode: Number(text("episode")) } : {}) } } as const;
}

export function TestQueryFields({ pending, submitText, note, showContext }: {
  pending: boolean; submitText: string; note: string; showContext: boolean | null;
}) {
  const [advanced, setAdvanced] = useState(showContext);
  const [mediaType, setMediaType] = useState("");
  return (
    <>
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-0 flex-1">
          <span className="m2-field-label">测试片名</span>
          <input className="m2-input" name="keyword" maxLength={256} required autoComplete="off" placeholder="输入一部作品的片名" />
        </label>
        <Button type="submit" disabled={pending}>{pending ? "检测中…" : submitText}</Button>
      </div>
      <p className="m2-pref-note">{note}</p>
      {showContext !== null && <div className="mt-3">
        <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-ink-2">
          <input type="checkbox" className="size-4 accent-accent" checked={!!advanced}
            onChange={event => setAdvanced(event.currentTarget.checked)} />
          按作品编号或季集检测
        </label>
        <div hidden={!advanced} className="mt-3 grid-cols-2 gap-3 sm:grid-cols-3 [&:not([hidden])]:grid">
          <div><span className="m2-field-label">作品类型</span>
            <Picker label="作品类型" name="mediaType" value={mediaType} onChange={setMediaType} disabled={!advanced || pending}
              options={[["", "不指定"], ["movie", "电影"], ["tv", "剧集"], ["anime", "动画"]]} />
          </div>
          {Object.entries(fields).map(([key, label]) => (
            <label className="min-w-0" key={key}>
              <span className="m2-field-label">{label}</span>
              <input name={key} autoComplete="off" className="m2-input" disabled={!advanced} {...(key === "imdbId"
                ? { placeholder: "tt…", pattern: "tt[0-9]{7,12}" }
                : { type: "text", inputMode: "numeric" as const, pattern: "[0-9]+", maxLength: 12 })} />
            </label>
          ))}
        </div>
      </div>}
    </>
  );
}

export function ConnectorCheckForm({ item, onChanged }: { item: StoredConnectorItem | "prowlarr"; onChanged?: (() => void) | undefined }) {
  const router = useRouter();
  const { mediaQuery, subtitleQuery, subtitles } = item === "prowlarr" ? {} : item.manifest.capabilities;
  const note = subtitles === "text-v1" ? "只查询这个来源。若有字幕，抽取第一份核对正文，不保存文件。" : "只查询这个来源，不会获取影片。";
  const [pending, start] = useTransition();
  const [check, setCheck] = useState<DiscoveryCheck>();
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = testQuery(new FormData(event.currentTarget));
    setCheck(undefined);
    setError("");
    if (query.error) { setError(query.error); return; }
    start(async () => {
      const result = await runAction(() => item === "prowlarr" ? verifyProwlarrAction(query.input.keyword)
        : verifyConnectorAction(item.id, item.rev, query.input), setError);
      if (!result.ok) return;
      if (!result.value.ok) { setError(result.value.message); return; }
      setCheck(result.value.check);
      onChanged?.();
      if (item !== "prowlarr") router.refresh();
    });
  }

  return (
    <form onSubmit={submit} aria-label={item === "prowlarr" ? "检测磁力搜索" : "检测来源"} className="mt-4" onChange={() => { setCheck(undefined); setError(""); }}>
      <fieldset className="min-w-0" disabled={pending}>
        <TestQueryFields pending={pending} submitText="开始检测"
          showContext={item === "prowlarr" ? null : Boolean(mediaQuery?.requires?.length || mediaQuery?.types || subtitleQuery?.requires?.length || subtitleQuery?.types)}
          note={item === "prowlarr" ? "只检测已保存的服务能否返回磁力候选。不会核对作品或转存。" : note} />
      </fieldset>
      {error && <p className="mt-2 text-sm text-[var(--m2-danger)]" role="alert">{error}</p>}
      {check && <DiscoveryResults check={check} />}
    </form>
  );
}
