"use client";

import { CircleHelp, Import, Link2, Network, SquareTerminal } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { getSourceEditorAction } from "../../app/actions";
import { ConnectorConfigPanel } from "../connector-config-panel";
import { ProwlarrConfigForm } from "../prowlarr-config-form";
import { SourceCredential, type SourceKey } from "../subtitle-sources-form";
import { Button } from "../ui/button";
import { brands, type DriveBrand } from "../add-drive-brand-tabs";
import { Row, SettingsDialog, State } from "./companion-ui";
import { SourceSetup } from "./source-setup";

type Status = { status: string; warning: boolean };
type Summary = {
  scope: string;
  connector: Status & { enabled: number; media: boolean; subtitles: number };
  prowlarr: (Status & { fromEnv: boolean; brands: string }) | null;
  missing: string[]; repair: boolean; desktop: boolean; publicSearch: boolean; checkIndex: boolean;
  credentials: Record<SourceKey | "tmdbEnv", boolean>;
  children?: ReactNode;
};
type Editor = "connector" | "prowlarr" | "agent";
type Panel = Editor | "intro" | "definition" | "service" | SourceKey;
type Loaded = Awaited<ReturnType<typeof getSourceEditorAction>>;
const titles: Record<Panel, string> = {
  intro: "接入自己的片源", definition: "导入来源定义", service: "连接已有服务", agent: "编程助手接入",
  connector: "影院连接器", prowlarr: "Prowlarr", assrt: "射手网", subdl: "SubDL", tmdb: "TMDB 影视资料",
};

function SourceEditor({ panel, summary, missing }: { panel: Editor | "definition" | "service"; summary: Summary; missing: string[] }) {
  const kind = panel === "definition" || panel === "service" ? "connector" : panel;
  const [loaded, setLoaded] = useState<Loaded>();
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision(n => n + 1);
  useEffect(() => {
    let live = true;
    void getSourceEditorAction(kind, summary.scope).then(value => {
      if (live) setLoaded(value);
    }, () => { if (live) setLoaded({ ok: false, message: "暂时无法读取配置。" }); });
    return () => { live = false; };
  }, [kind, summary.scope, revision]);
  if (!loaded) return <p role="status">正在读取配置…</p>;
  if (!loaded.ok) return <div className="notice warn" role="alert">{loaded.message}
    <Button size="sm" variant="ghost" onClick={reload}>重试</Button>
  </div>;
  if (loaded.kind === "agent") return <SourceSetup desktop={summary.desktop} agentOrigin={loaded.agentOrigin}
    publicSearch={summary.publicSearch} repair={summary.repair} forceShow missing={missing} />;
  if (loaded.kind === "prowlarr") return <>
    <ProwlarrConfigForm baseURL={loaded.baseURL} configured={loaded.configured} apiKeySet={loaded.apiKeySet} onChanged={reload} />
    <p className="m2-pref-note">适用于{summary.prowlarr?.brands}。只使用包含磁力哈希的种子结果。更换地址请重新填写密钥。
      <a href="https://prowlarr.com/" target="_blank" rel="noreferrer">了解 Prowlarr</a></p>
  </>;
  return <ConnectorConfigPanel connectors={loaded.connectors} onChanged={reload}
    initial={panel === "definition" || panel === "service" ? panel : "list"} />;
}

function connectorTone(connector: Summary["connector"]): "warn" | "dim" | undefined {
  if (connector.warning) return "warn";
  if (connector.enabled) return undefined;
  return "dim";
}

function tmdbCredentialLabel(credentials: Summary["credentials"]): string {
  if (credentials.tmdb) return "自有 Token";
  if (credentials.tmdbEnv) return "来自环境变量";
  return "内置服务";
}

function sourceDialogBody(panel: Panel | undefined, hint: string, prowlarr: Summary["prowlarr"]): string | undefined {
  if (panel === "connector") return hint;
  if (panel === "prowlarr" && prowlarr?.fromEnv) return "当前沿用环境变量，密钥不会回显。";
  return undefined;
}

export function SourceSettings(props: Summary) {
  const { connector, credentials, prowlarr } = props;
  const [panel, open] = useState<Panel>();
  const missing = props.missing.map(provider => Object.hasOwn(brands, provider) ? brands[provider as DriveBrand][0] : "网盘");
  const capabilities = [connector.media && "影视搜索", connector.subtitles > 0 && "文本字幕"].filter(Boolean).join(" · ");
  const coverage = missing.length ? missing.join("、") + "待接入" : "";
  const hint = [capabilities || (!connector.enabled && "影视搜索 · 文本字幕"), coverage].filter(Boolean).join("　·　");
  const close = () => open(undefined);
  const fromGuide = panel === "agent" || panel === "definition" || panel === "service";

  function renderPanelContent(activePanel: Panel) {
    switch (activePanel) {
      case "intro":
        return <>
          <Row name="连接已有服务" hint="填写主机可访问的地址与认证方式。" icon={Link2} onClick={() => open("service")} />
          <Row name="导入来源定义" hint="预览能力与目标网盘，再做只读检测。" icon={Import} onClick={() => open("definition")} />
          <Row name="使用编程助手" hint={props.repair ? "检查现有服务，修复异常。" : "复制配置指令，在主机上完成接入。"}
            icon={SquareTerminal} onClick={() => open("agent")} />
        </>;
      case "assrt":
      case "subdl":
      case "tmdb":
        return <SourceCredential
          key={`${props.scope}:${activePanel}`}
          kind={activePanel}
          configured={credentials[activePanel]}
          inherited={activePanel === "tmdb" && credentials.tmdbEnv}
        />;
      default:
        return <SourceEditor key={`${props.scope}:${activePanel}`} panel={activePanel} summary={props} missing={missing} />;
    }
  }

  return <>
    <section id="sources" className="setting-group" data-source-check={props.checkIndex ? "source-prowlarr" : "source-list"}>
      <div className="between"><h3>片源</h3>
        <button type="button" className="textbtn" onClick={() => open("intro")}>
          接入指引 <CircleHelp size={14} aria-hidden />
        </button>
      </div>
      {props.children}
      <Row id="source-list" openOnHash icon={Link2} name="影院连接器" hint={hint} onClick={() => open("connector")}>
        <State tone={connectorTone(connector)}>{connector.status}</State>
      </Row>
      {prowlarr && <Row id="source-prowlarr" openOnHash icon={Network} name="Prowlarr"
        hint={"磁力与 PT" + (prowlarr.fromEnv ? " · 来自环境变量" : "")} onClick={() => open("prowlarr")}>
        {prowlarr.warning ? <State tone="warn">{prowlarr.status}</State> : <small>{prowlarr.status}</small>}
      </Row>}
    </section>
    <section id="subtitle-sources" className="setting-group">
      <h3>字幕与资料</h3>
      {connector.subtitles > 0 && <Row name="连接器字幕" hint="只读取文本字幕" onClick={() => open("connector")}>
        <small>{connector.subtitles} 个连接器</small>
      </Row>}
      <Row name="射手网" onClick={() => open("assrt")}><small>{credentials.assrt ? "已连接" : "未配置"}</small></Row>
      <Row name="SubDL" onClick={() => open("subdl")}><small>{credentials.subdl ? "已连接" : "未配置"}</small></Row>
      <Row name="TMDB 影视资料" hint="海报、剧照与排期" onClick={() => open("tmdb")}>
        <small>{tmdbCredentialLabel(credentials)}</small>
      </Row>
    </section>
    {panel && <SettingsDialog title={titles[panel]} onClose={close}
      body={sourceDialogBody(panel, hint, prowlarr)}
      back={fromGuide ? () => open("intro") : undefined}>
      {renderPanelContent(panel)}
    </SettingsDialog>}
  </>;
}
