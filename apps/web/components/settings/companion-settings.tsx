"use client";

import { useEffect, useRef, useState, type ComponentProps } from "react";
import { ArrowUpRight, Boxes, Brain, ChevronRight, ExternalLink, FileLock, MessageSquare, SlidersHorizontal, Trash2 } from "lucide-react";
import { getAgentMemoryNotesAction, setCueAutoRecommendationsAction } from "../../app/actions";
import { AgentMemoryNotes, AgentMemoryStats } from "../agent-memory-panel";
import { JevPrefilterForm } from "../jev-prefilter-form";
import { CueFace } from "../mediary-brand";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { useRouter } from "../../lib/use-router";
import { CompanionDialog, Row } from "./companion-ui";
import { CompanionChannel } from "./companion-channels-section";
import { useCinemaAccount } from "./sync-client";
import { Memory, MemoryArt, PrivacyConfirmation, type MemoryCounts } from "./cue-privacy";

export type CompanionHost = {
  model: { label: string; count: number | null };
  jev: ComponentProps<typeof JevPrefilterForm> & { active: boolean; model: string | null; fromEnv: boolean };
  experience: ComponentProps<typeof AgentMemoryStats>;
  wechat: string;
  telegram: string;
};
type Panel = "memory" | "history" | "clear" | "jev" | "experience" | "wechat" | "telegram";
export type AutoRecommendations = { enabled: boolean; canToggle: boolean; blockedHint?: string | undefined };
type Notes = NonNullable<Awaited<ReturnType<typeof getAgentMemoryNotesAction>>>;
type Work = Notes["works"][number];

function jevStatusLabel(jev: CompanionHost["jev"]): string {
  if (jev.active) return "已启用";
  if (jev.apiKeySet && !jev.healthy) return "待测试";
  return "未启用";
}

function Experience({ initial, close }: { initial: CompanionHost["experience"]; close: () => void }) {
  const [work, setWork] = useState<Work>();
  const [notes, setNotes] = useState<Notes | null>();
  const [retry, setRetry] = useState(0);
  const loadedAddress = useRef<string | undefined>(undefined);
  const addressKey = work ? JSON.stringify(work.address) : "global";
  useEffect(() => {
    let active = true;
    if (loadedAddress.current !== addressKey) {
      loadedAddress.current = addressKey;
      setNotes(undefined);
    }
    void getAgentMemoryNotesAction(work?.address ?? { scope: "global" }).then(
      result => { if (active) setNotes(result); }, () => { if (active) setNotes(null); });
    return () => { active = false; };
  }, [work, addressKey, retry, initial.stats.titleEntries, initial.stats.globalEntries]);
  function select(next?: Work) { setNotes(undefined); setWork(next); }
  return <CompanionDialog title={work?.title ?? "找片经验记忆"} onClose={close} back={work ? () => select() : undefined}>
    {!work && <AgentMemoryStats {...initial} />}
    {notes === undefined ? <p role="status">正在读取经验…</p> : !notes ? <p role="alert">
      无法读取找片经验。<Button size="sm" variant="ghost" onClick={() => { setNotes(undefined); setRetry(n => n + 1); }}>重试</Button>
    </p> : <>
      <AgentMemoryNotes address={work?.address ?? { scope: "global" }} inline items={notes.items}
        summaryLabel={work ? "作品笔记（{n} 条）" : "通用经验（{n} 条）"} now={initial.now} />
      {work && !notes.items.length && <p className="empty-state">该作品暂无笔记。</p>}
      {!work && notes.works.length > 0 && <section className="work-notes">
        <h4>作品笔记</h4>
        {notes.works.map(item => <Row key={item.address.mediaType + item.address.tmdbId} name={item.title}
          onClick={() => select(item)}><small>{item.count} 条</small></Row>)}
      </section>}
    </>}
  </CompanionDialog>;
}

export function AutoRecommendationsRow({ initial }: { initial: AutoRecommendations }) {
  // A local value only stands in while the server snapshot it was based on is
  // still the one on screen. Any refreshed snapshot (including one where
  // another seat's newer choice won) takes over again.
  const [local, setLocal] = useState<{ value: boolean; snapshot: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  const [seen, setSeen] = useState(initial.enabled);
  if (seen !== initial.enabled) { setSeen(initial.enabled); setLocal(null); }
  const enabled = local && local.snapshot === initial.enabled ? local.value : initial.enabled;
  async function change(next: boolean) {
    if (pending || next === enabled || !initial.canToggle) return;
    const snapshot = initial.enabled;
    setError("");
    setLocal({ value: next, snapshot });
    setPending(true);
    try {
      const result = await setCueAutoRecommendationsAction(next);
      if (!result.success) { setLocal(null); setError(result.message ?? "未能保存，请重试。"); return; }
      setLocal({ value: result.enabled ?? next, snapshot });
      router.refresh();
    } catch {
      setLocal(null);
      setError("未能保存，请重试。");
    } finally {
      setPending(false);
    }
  }
  return <section className="companion-section" aria-busy={pending}>
    <Row name="自动选片推荐" hint={initial.canToggle ? "在「动态」中自动生成 Cue 的每日选片推荐。关闭后仍可随时找 Cue 对话。" : initial.blockedHint}>
      <Switch id="cue-auto-recommendations" aria-label="自动选片推荐" checked={enabled}
        disabled={pending || !initial.canToggle} onCheckedChange={value => void change(value)} />
    </Row>
    {error && <p role="alert" className="notice warn">{error}</p>}
  </section>;
}

export function CompanionSettings({ host, counts: initial, posters, chatHref, autoRecommendations }: {
  host: CompanionHost | null; counts: MemoryCounts | null; posters: string[]; chatHref: string;
  autoRecommendations?: AutoRecommendations | null | undefined;
}) {
  const [panel, setPanel] = useState<Panel>();
  const cinema = useCinemaAccount()?.summary;
  const viewerModel = cinema?.active ? cinema.viewerModelLabel : undefined;
  const [counts, setCounts] = useState(initial);
  const [receipt, setReceipt] = useState("");
  const [memoryBusy, setMemoryBusy] = useState(false);
  const router = useRouter();
  useEffect(() => setCounts(initial), [initial]);
  function open(next: Panel) { setReceipt(""); setPanel(next); }
  function close() {
    if (panel === "memory" && memoryBusy) return;
    setMemoryBusy(false);
    setPanel(undefined);
  }
  const stats = host?.experience.stats;
  return <div className="companion-settings">
    <div className="setting-heading between">
      <h2>{host ? "影伴与模型" : "影伴与隐私"}</h2>
      <a className="textbtn" href={chatHref}>和 Cue 聊聊 <ArrowUpRight size={16} /></a>
    </div>
    <button type="button" className="mem-inline" onClick={() => open("memory")}>
      <CueFace size={44} expression="idle" /><span><b>Cue 记得你</b>
        <small>{counts ? `${counts.taste} 条口味　·　${counts.avoid} 条雷区` : "暂时无法读取，点击重试"}</small></span>
      <MemoryArt posters={posters} /><ChevronRight size={18} />
    </button>
    {autoRecommendations && <AutoRecommendationsRow initial={autoRecommendations} />}
    {!host && viewerModel && <section className="companion-section">
      <Row icon={Boxes} name="影伴模型" hint={viewerModel} />
    </section>}
    {host && <>
      <section className="companion-section"><h3>模型与找片</h3>
        <Row id="model-center-entry" href="#llm" icon={Boxes} name="模型中心" hint={host.model.label}>
          <small>{host.model.count !== null ? host.model.count + " 个连接" : "待检查"}</small>
        </Row>
        <Row icon={SlidersHorizontal} name="Jev 候选预筛" hint="用轻量判断模型高速过滤错片与无关资源。" onClick={() => open("jev")}>
          <small>{jevStatusLabel(host.jev)}</small>
        </Row>
        <Row icon={Brain} name="找片经验记忆" hint="根据过往转存结果优化选源策略。" onClick={() => open("experience")}>
          <small>{host.experience.enabled && stats ? (stats.titleEntries + stats.globalEntries) + " 条经验" : "已关闭"}</small>
        </Row>
      </section>
      <section className="companion-section" id="companion-channels"><h3>在其他应用对话</h3>
        <Row name="微信影伴" icon={MessageSquare} onClick={() => open("wechat")}><small>{host.wechat}</small></Row>
        <Row name="Telegram 影伴" icon={MessageSquare} onClick={() => open("telegram")}><small>{host.telegram}</small></Row>
      </section>
    </>}
    <section className="companion-section"><h3>隐私</h3>
      <Row icon={Trash2} name="清空本机聊天" hint="清理这台设备上的本地对话记录。" onClick={() => open("history")} />
      {host && <Row icon={FileLock} name="清除长期偏好" hint="影响影院内共享偏好，包含锁定项。" onClick={() => open("clear")} />}
      {receipt && <p role="status" className="accent">{receipt}</p>}
    </section>

    {panel === "memory" && <CompanionDialog title="长期偏好" className="mem-modal" onClose={close}>
      <Memory readOnly={!host} posters={posters} onCountsChange={setCounts} onBusyChange={setMemoryBusy} />
    </CompanionDialog>}
    {(panel === "history" || (host && panel === "clear")) &&
      <PrivacyConfirmation action={panel} close={close} done={text => {
        if (panel === "clear") setCounts({ taste: 0, avoid: 0 });
        setReceipt(text); close(); router.refresh();
      }} />}
    {host && panel === "jev" && <CompanionDialog title="Jev 候选预筛" onClose={close}>
      <p className="jev-note">在正式选源前用判断模型预筛找片候选。地址留空时沿用实例配置。
        可用 <a href="https://openrouter.ai/typesafe/jev-latest" target="_blank" rel="noreferrer">OpenRouter <ExternalLink size={12} /></a>
        或 <a href="https://console.typesafe.ai/keys" target="_blank" rel="noreferrer">TypeSafe <ExternalLink size={12} /></a> 的密钥。
        TypeSafe 官方地址为 https://api.typesafe.ai/v1/systemone。
      </p>
      <JevPrefilterForm {...host.jev} />
      {(host.jev.fromEnv || host.jev.model) && <p className="jev-note">
        {[host.jev.fromEnv && "沿用环境变量", host.jev.model && "上次实测 · " + host.jev.model].filter(Boolean).join("　")}
      </p>}
    </CompanionDialog>}
    {host && panel === "experience" && <Experience initial={host.experience} close={close} />}
    {host && (panel === "wechat" || panel === "telegram") &&
      <CompanionChannel key={panel} channel={panel} onClose={close} />}
  </div>;
}
