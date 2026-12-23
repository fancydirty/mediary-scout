"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, Copy, Globe2, Network } from "lucide-react";
import type { TailnetStatus } from "../../lib/tailnet-access";
import type { RemoteStatus } from "../../lib/remote-access";
import { copyText } from "../../lib/copy-text";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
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
  derp: "公共中继 · 仅四盘直连", unknown: "路径待确认 · 仅四盘直连",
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
        description: interrupt + "设备域名将永久出现在公开的证书透明度日志中。原私网 IP 仍可使用。",
      };
    case "private-ip":
      return {
        title: "关闭 HTTPS 域名？",
        description: interrupt + "私网 IP 仍可使用，已签发证书的公开记录会保留。",
      };
  }
}

function Address({ value }: { value: string }) {
  const [result, setResult] = useState("");
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(""), 2200);
    return () => clearTimeout(timer);
  }, [result]);
  return <button type="button" className="m2-access-address" aria-label={"复制 " + value}
    onClick={async () => setResult(await copyText(value) ? "已复制" : "复制失败")}>
    {result === "已复制" ? <Check size={14} /> : <Copy size={14} />}<span>{value}</span>
    {result && <span role="status">{result}</span>}
  </button>;
}

export function RemoteAccessPanel({ initial, current, passwordSet, kind }: {
  initial: TailnetStatus | RemoteStatus; kind: "tailscale" | "opentunnel"; current: boolean; passwordSet?: boolean | "unknown";
}) {
  const privateEntry = kind === "tailscale";
  const endpoint = privateEntry ? "/api/tailnet" : "/api/remote-access";
  const name = privateEntry ? "Tailscale 私网" : "OpenTunnel 公网";
  const Icon = privateEntry ? Network : Globe2;
  const [state, setState] = useState<State>(initial);
  const [popup, setPopup] = useState<Action | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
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
  const live = !!ipAddress || phase === "online";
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
        setPollError("");
        if (next.address !== address || next.ipAddress !== ipAddress || !next.enabled) router.refresh();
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
      if (!res.ok) {
        const message = next.error || "操作未完成，请重试。";
        return setActionError(
          savedPasswordNow
            ? `访问密码已设置，但开启未完成：${message} 请点击确认重试开启。`
            : message,
        );
      }
      setState(next);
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

  return <div id={privateEntry ? "tailnet" : "opentunnel"} className="m2-access-net">
    <div className="m2-access-row">
      <Icon className={live ? "is-live" : ""} />
      <div><h3>{name}</h3><p>
        {enabled && <span className={live ? "text-[var(--m2-accent-text)]" : ""}>{phaseLabel(state)} · </span>}
        {entrySummary(privateEntry, effectivePasswordSet)}
      </p></div>
      <Switch aria-label={name} checked={enabled} disabled={pending || (!enabled && effectivePasswordSet === "unknown")}
        onCheckedChange={() => { setActionError(""); setPopup(enabled ? "disable" : "enable"); }} />
    </div>
    {enabled && <div className="m2-access-links">
      {state.authUrl && <Button asChild size="sm"><a href={state.authUrl} target="_blank" rel="noreferrer">前往 Tailscale 授权<ArrowUpRight size={15} /></a></Button>}
      {ipAddress && <Address value={ipAddress} />}
      {address && address !== ipAddress && <Address value={address} />}
      {privateEntry && (state.https || state.canHttps) &&
        <Button variant="ghost" size="sm" onClick={() => setPopup(state.https ? "private-ip" : "https")}>{state.https ? "关闭 HTTPS 域名" : "启用 HTTPS 域名"}</Button>}
      {privateEntry && state.lastPath && <span className="m2-pref-note">最近访问 · {paths[state.lastPath]}</span>}
      {showHttpsGuidance && <p className="m2-pref-note">如需 HTTPS 域名，请在 Tailscale 管理台开启 MagicDNS 和 HTTPS。</p>}
    </div>}
    {privateEntry && enabled && <p className="m2-pref-note">请只将可信设备加入私网。与他人共享时，请用 Tailscale ACL 限制巡影端口的访问。</p>}
    {!popup && (actionError || pollError) && <p role="alert">{actionError || pollError}</p>}
    <Dialog open={!!popup} onOpenChange={open => { if (!open && !pending) { setPopup(null); setActionError(""); } }}>
      <DialogContent className="max-w-md overflow-y-auto p-6">
        <DialogTitle className="m2-card-title">{copy?.title}</DialogTitle>
        <DialogDescription className="m2-card-note mt-2">{copy?.description}</DialogDescription>
        {needPassword && <PasswordForm busy={pending} submit={change} button="保存并开启 OpenTunnel" />}
        {actionError && <p role="alert" className="mt-3 text-sm text-[var(--m2-danger)]">{actionError}</p>}
        <div className="mt-5 flex justify-end gap-3">
          <Button variant="ghost" disabled={pending} onClick={() => { setPopup(null); setActionError(""); }}>取消</Button>
          {!needPassword && <Button disabled={pending} onClick={() => void change()}>{pending ? "处理中…" : "确认"}</Button>}
        </div>
      </DialogContent>
    </Dialog>
  </div>;
}
