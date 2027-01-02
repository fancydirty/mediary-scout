"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, Copy, Globe, Info, Server, Wifi } from "lucide-react";
import { DIRECT_REDIRECT_PROVIDERS } from "@media-track/workflow/storage-brand-labels";
import type { TailnetStatus } from "../../lib/tailnet-access";
import type { RemoteStatus } from "../../lib/remote-access";
import { copyText } from "../../lib/copy-text";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { Row, SettingsDialog, State } from "./companion-ui";
import { Switch } from "../ui/switch";
import { PasswordForm, submitAccessPasswordRequest } from "./access-password-card";

type State = Omit<TailnetStatus, "address" | "lan" | "https"> & { address?: string | null; https?: boolean };
type Action = "enable" | "disable" | "https" | "private-ip";
const phases = {
  off: "未连接", starting: "正在准备连接…", login: "请在 Tailscale 授权这台主机加入私网。",
  approval: "等待私网管理员批准。", online: "已连接", reconnecting: "正在重新连接…",
  "needs-https": "HTTPS 暂不可用，正在等待证书。", error: "连接暂不可用，主机会自动重试。",
};
const paths = {
  direct: "设备直连", "peer-relay": "私网设备中继", "private-derp": "自建中继",
  derp: `公共中继 · 仅 ${DIRECT_REDIRECT_PROVIDERS.length} 盘直连`,
  unknown: `路径待确认 · 仅 ${DIRECT_REDIRECT_PROVIDERS.length} 盘直连`,
};

function phaseLabel(state: State): string {
  if (state.phase === "needs-https") {
    return state.canHttps
      ? "HTTPS 暂不可用，正在等待证书。"
      : "tailnet 未开启 HTTPS，请在 Tailscale 管理台开启 MagicDNS 和 HTTPS。";
  }
  return phases[state.phase];
}

function entrySummary(privateEntry: boolean, passwordSet: boolean | "unknown" | undefined): string {
  if (privateEntry) return "免密进入，拥有完整站主权限";
  if (passwordSet === "unknown") return "暂时无法确认密码状态，请刷新重试。";
  return passwordSet ? "使用实例访问密码解锁。" : "先设置实例访问密码，再开放公网地址。";
}

function dialogCopy(opts: {
  popup: Action;
  name: string;
  privateEntry: boolean;
  current: boolean;
  needPassword: boolean;
}): { title: string; description: string } {
  const { popup, name, privateEntry, current, needPassword } = opts;
  const interrupt = current && popup !== "enable" ? "你正在使用这个入口，操作会中断当前连接。" : "";
  if (needPassword) {
    return {
      title: "先设置访问密码",
      description: "OpenTunnel 与自建反代共用实例访问密码。公网解锁后拥有完整站主权限。",
    };
  }
  switch (popup) {
    case "enable":
      return {
        title: "开启" + name + "？",
        description: privateEntry
          ? "加入私网后，能连接此端口的设备均可免密管理影院。"
          : "OpenTunnel 与自建反代共用实例访问密码。公网解锁后拥有完整站主权限。",
      };
    case "disable":
      return {
        title: "关闭" + name + "？",
        description: interrupt + (privateEntry
          ? "保留节点身份，便于重新开启。"
          : "撤销这个入口的所有浏览器授权，保留原地址。"),
      };
    case "https":
      return {
        title: "启用 HTTPS 域名？",
        description: interrupt + "将为此节点签发 Tailscale HTTPS 证书，原私网 IP 仍可使用。",
      };
    case "private-ip":
      return {
        title: "关闭 HTTPS 域名？",
        description: interrupt + "关闭后仍可通过 Tailscale 私网 IP 访问。",
      };
  }
}

function Address({ title, value }: { title: string; value: string }) {
  const [result, setResult] = useState("");
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(""), 2200);
    return () => clearTimeout(timer);
  }, [result]);
  return <div className="field"><span>{title}</span><button type="button" className="access-address" aria-label={"复制 " + value}
    onClick={async () => setResult(await copyText(value).catch(() => false) ? "已复制" : "复制失败")}>
    {result === "已复制" ? <Check size={14} /> : <Copy size={14} />}<span>{value}</span>
    {result && <span role="status">{result}</span>}
  </button></div>;
}

type Entry = { kind: "tailscale" | "opentunnel"; current: boolean; passwordSet?: boolean | "unknown" };
const entryName = (kind: Entry["kind"]) => kind === "tailscale" ? "Tailscale 私网" : "OpenTunnel 公网";
const endpointFor = (kind: Entry["kind"]) => kind === "tailscale" ? "/api/tailnet" : "/api/remote-access";
const statusLabels = {
  off: "未启用", starting: "正在连接", login: "等待授权", approval: "等待批准", online: "已连接",
  reconnecting: "正在重连", "needs-https": "等待 HTTPS", error: "连接失败",
};

function remotePhaseTone(phase: State["phase"]): "dim" | "warn" | undefined {
  if (phase === "online") return undefined;
  if (phase === "off") return "dim";
  return "warn";
}

function isConnectingPhase(phase: State["phase"]): boolean {
  return phase === "starting" || phase === "login" || phase === "approval" || phase === "reconnecting" || phase === "needs-https";
}

export function RemoteAccessRow({ phase, ...entry }: Entry & { phase: State["phase"] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [phaseState, setPhaseState] = useState<{ source: State["phase"]; value: State["phase"] }>({ source: phase, value: phase });
  const displayPhase = phaseState.source !== phase ? phase : phaseState.value;
  if (phaseState.source !== phase) {
    setPhaseState({ source: phase, value: phase });
  }
  const privateEntry = entry.kind === "tailscale";
  const updatePhase = useCallback((next: State["phase"]) => {
    setPhaseState(prev => (prev.source === phase && prev.value === next ? prev : { source: phase, value: next }));
  }, [phase]);
  useEffect(() => {
    if (open || !isConnectingPhase(displayPhase)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (!document.hidden) {
          const res = await fetch(endpointFor(entry.kind), { cache: "no-store", redirect: "error", signal: controller.signal });
          if (res.ok) {
            const value = (await res.json()) as { phase?: State["phase"] };
            if (!controller.signal.aborted && value.phase) {
              setPhaseState(prev => (prev.source === phase && prev.value === value.phase ? prev : { source: phase, value: value.phase! }));
              if (value.phase !== displayPhase) router.refresh();
              if (!isConnectingPhase(value.phase)) return;
            }
          }
        }
      } catch {
        // Retry transiently while connecting.
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 3000);
    };
    timer = setTimeout(() => void poll(), 3000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, displayPhase, entry.kind, phase, router]);
  return <>
    <Row id={privateEntry ? "tailnet" : "opentunnel"} openOnHash icon={privateEntry ? Wifi : Globe}
      name={entryName(entry.kind)} onClick={() => setOpen(true)}>
      {!privateEntry && displayPhase === "off" ? <small>未启用</small> :
        <State tone={remotePhaseTone(displayPhase)}>{statusLabels[displayPhase]}</State>}
    </Row>
    {open && <RemoteAccessDetails {...entry} close={() => setOpen(false)} onPhase={updatePhase} />}
  </>;
}

// Authorisation links and address details never travel in the initial RSC payload.
function RemoteAccessDetails({ close, onPhase, ...entry }: Entry & { close: () => void; onPhase?: (phase: State["phase"]) => void }) {
  const [status, setStatus] = useState<TailnetStatus | RemoteStatus>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const onPhaseRef = useRef(onPhase);
  useEffect(() => {
    onPhaseRef.current = onPhase;
  }, [onPhase]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetch(endpointFor(entry.kind), { cache: "no-store", redirect: "error", signal })
      .then(async res => {
        if (!res.ok) throw Error();
        const value = (await res.json()) as TailnetStatus | RemoteStatus;
        if (!signal.aborted) {
          setStatus(value);
          onPhaseRef.current?.(value.phase);
        }
      }).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [entry.kind, retry]);
  return <SettingsDialog title={entryName(entry.kind)} className="service-dialog" onClose={close}
    body={entrySummary(entry.kind === "tailscale", entry.passwordSet)}
    footer={<Button onClick={close}>完成</Button>}>
    {status ? <RemoteAccessPanel {...entry} initial={status} onPhase={onPhase} /> : failed ?
      <p role="alert" className="notice warn">暂时无法读取连接状态。<button className="textbtn" onClick={() => { setFailed(false); setRetry(n => n + 1); }}>重试</button></p>
      : <State busy>正在读取连接状态…</State>}
  </SettingsDialog>;
}

export function ReverseProxyRow({ upstream }: { upstream: string }) {
  const [open, setOpen] = useState(false);
  return <>
    <Row id="reverse-proxy" openOnHash icon={Server} name="使用自建反代" onClick={() => setOpen(true)} />
    {open && <SettingsDialog title="自建反代" body="使用实例访问密码解锁。" className="service-dialog" onClose={() => setOpen(false)}>
      <Row name="专用上游" hint="仅转发可信来源，保留原始 Host。"><b>{upstream}</b></Row>
      <p className="notice"><Info size={16} aria-hidden /><span>将 <code>MEDIA_TRACK_PROXY_ORIGIN</code> 设为完整的公网 HTTPS 来源，确认可以登录。
        让 Cloudflare Tunnel、Nginx 或 Caddy 只连接专用上游，不要转发局域网端口。</span></p>
    </SettingsDialog>}
  </>;
}

export function RemoteAccessPanel({ initial, current, passwordSet, kind, onPhase }: Entry & {
  initial: TailnetStatus | RemoteStatus;
  onPhase?: ((phase: State["phase"]) => void) | undefined;
}) {
  const privateEntry = kind === "tailscale";
  const endpoint = endpointFor(kind);
  const name = entryName(kind);
  const [state, setState] = useState<State>(initial);
  const [popup, setPopup] = useState<Action | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [actionError, setActionError] = useState("");
  const [pollError, setPollError] = useState("");
  const [passwordCreated, setPasswordCreated] = useState(false);
  const router = useRouter();

  useEffect(() => {
    if (!pendingRef.current) setState(initial);
  }, [initial]);

  useEffect(() => {
    if (passwordSet === true) setPasswordCreated(false);
  }, [passwordSet]);

  const effectivePasswordSet = passwordCreated ? true : passwordSet;
  const needPassword = !privateEntry && effectivePasswordSet === false && popup === "enable";
  const { phase, enabled, address, ipAddress } = state;
  const showHttpsGuidance =
    privateEntry && !state.canHttps && (phase === "needs-https" || (!state.https && !!ipAddress));
  const copy = popup ? dialogCopy({ popup, name, privateEntry, current, needPassword }) : null;

  useEffect(() => {
    if (pending || !enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        if (document.hidden) return;
        const res = await fetch(endpoint, { cache: "no-store", redirect: "error", signal: controller.signal });
        if (!res.ok) throw Error();
        const next: State = await res.json();
        if (controller.signal.aborted) return;
        setState(next);
        onPhase?.(next.phase);
        setPollError("");
        if (next.phase !== phase || next.address !== address || next.ipAddress !== ipAddress || !next.enabled) router.refresh();
      } catch {
        if (!controller.signal.aborted) setPollError("暂时无法读取连接状态。");
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), phase === "online" ? 30000 : 3000);
      }
    }
    timer = setTimeout(() => void refresh(), phase === "online" ? 30000 : 1800);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [endpoint, pending, enabled, phase, address, ipAddress, router]);

  async function change(password?: string) {
    if (!popup || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setActionError("");
    let savedPasswordNow = false;
    try {
      if (needPassword) {
        const saved = await submitAccessPasswordRequest({ password: password! });
        if (!mounted.current) return;
        if (!saved.ok) return setActionError(saved.error);
        savedPasswordNow = true;
        setPasswordCreated(true);
        router.refresh();
      }
      const res = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: popup }),
      });
      const next = await res.json();
      if (!mounted.current) return;
      if (!res.ok) {
        const message = next.error || "操作未完成，请重试。";
        return setActionError(
          savedPasswordNow
            ? `访问密码已设置，但开启未完成：${message} 请点击确认重试开启。`
            : message,
        );
      }
      setState(next);
      onPhase?.(next.phase);
      setPollError("");
      setPopup(null);
      router.refresh();
    } catch {
      const base = current ? "连接已中断，请从其他入口确认主机状态。" : "操作未完成，请检查主机连接后重试。";
      setActionError(savedPasswordNow ? `访问密码已设置，但开启未完成：${base}` : base);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  return <>
    <Row name={"启用" + name} hint={enabled ? phaseLabel(state) : undefined}>
      <Switch aria-label={name} checked={enabled} disabled={pending || (!enabled && effectivePasswordSet === "unknown")}
        onCheckedChange={() => { setActionError(""); setPopup(enabled ? "disable" : "enable"); }} />
    </Row>
    {enabled && <>
      {state.authUrl && <Button asChild size="sm"><a href={state.authUrl} target="_blank" rel="noreferrer">前往 Tailscale 授权<ArrowUpRight size={15} /></a></Button>}
      {ipAddress && <Address value={ipAddress} title="私网 IP" />}
      {address && address !== ipAddress && <Address value={address} title={privateEntry ? "私网地址" : "公开地址"} />}
      {privateEntry && (state.https || state.canHttps) &&
        <Row name={state.https ? "关闭 HTTPS 域名" : "启用 HTTPS 域名"} onClick={() => setPopup(state.https ? "private-ip" : "https")} />}
      {privateEntry && state.lastPath && <Row name="最近访问" hint={paths[state.lastPath]} />}
      {showHttpsGuidance && <p className="notice">如需 HTTPS 域名，请在 Tailscale 管理台开启 MagicDNS 和 HTTPS。</p>}
    </>}
    {!privateEntry && !address && <p className="notice"><Info size={16} aria-hidden />连接后会自动分配 opentunnel.xyz 地址，可在这里一键复制。</p>}
    {!popup && (actionError || pollError) && <p className="notice warn" role="alert">{actionError || pollError}</p>}
    {copy && <SettingsDialog title={copy.title} body={copy.description} confirm onClose={() => { if (!pending) { setPopup(null); setActionError(""); } }}>
      {needPassword && <PasswordForm busy={pending} submit={change} button="保存并开启 OpenTunnel" />}
      {actionError && <p role="alert" className="notice warn">{actionError}</p>}
      <div className="actions">
        <Button data-safe variant="ghost" disabled={pending} onClick={() => { setPopup(null); setActionError(""); }}>取消</Button>
        {!needPassword && <Button variant={popup === "disable" ? "danger" : "primary"} disabled={pending} onClick={() => void change()}>{pending ? "处理中…" : "确认"}</Button>}
      </div>
    </SettingsDialog>}
  </>;
}
