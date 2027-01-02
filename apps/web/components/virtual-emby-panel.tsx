"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Check, Copy, Eye, EyeOff, Info, RefreshCw, Tv } from "lucide-react";
import { getVirtualEmbyTokenAction, regenerateVirtualEmbyTokenAction, setVirtualEmbyEnabledAction } from "../app/actions";
import { copyText } from "../lib/copy-text";
import {
  chooseManualEmbyMode, describeEmbyDriveScope, DIRECT_DRIVE_NAMES, INITIAL_EMBY_SELECTION_STATE, LAN_DRIVE_COUNT, parseEmbyEndpoint,
  reconcileEmbySelection, resolveActiveEmbyMode, resolveEmbyEndpoints,
  type EmbyEndpointSelectionState, type VirtualEmbyEndpoints,
} from "../lib/emby-endpoints";
import { runAction } from "../lib/run-action";
import { useRouter } from "../lib/use-router";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { Confirm, Row, SettingsDialog, State } from "./settings/companion-ui";

export type { VirtualEmbyEndpoints };

type Counts = { movies: number; series: number; episodes: number };
export interface VirtualEmbyPanelProps {
  initialEnabled: boolean;
  initialServerUrl: string;
  username: string;
  scope?: string;
  isOwner: boolean;
  isRemote?: boolean;
  tailnetMedia?: boolean;
  endpoints?: VirtualEmbyEndpoints | undefined;
  counts: Counts;
  publicCounts: Counts;
  countError?: boolean;
}

export function VirtualEmbyRow(props: Omit<VirtualEmbyPanelProps, "isOwner">) {
  const [open, setOpen] = useState(false);
  return <>
    <Row icon={Tv} id="virtual-emby" openOnHash name="私人影院直连服务" hint="Infuse、VidHub 等播放器" onClick={() => setOpen(true)}>
      <State tone={props.initialEnabled ? undefined : "dim"}>{props.initialEnabled ? "已开启" : "已关闭"}</State>
    </Row>
    {open && <SettingsDialog title="私人影院直连" body="添加到外部播放器" onClose={() => setOpen(false)}>
      <VirtualEmbyPanel {...props} isOwner />
    </SettingsDialog>}
  </>;
}

function formatEmbyCounts(
  mode: "lan" | "tailscale" | "public",
  label: string,
  counts: Counts,
  tailnetMedia: boolean | undefined,
  countError: boolean,
): string {
  if (countError) return "暂时无法统计可播数量";
  if (mode === "tailscale" && tailnetMedia === undefined) {
    return "私网可播范围取决于观看设备的连接方式";
  }
  return `${label}可播 ${counts.movies} 部电影 · ${counts.series} 部剧集（${counts.episodes} 集）`;
}

export function VirtualEmbyPanel({
  initialEnabled, initialServerUrl, username, isOwner, isRemote = false, tailnetMedia, endpoints, scope,
  counts: lanCounts, publicCounts, countError = false,
}: VirtualEmbyPanelProps) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [visibleToken, reveal] = useState("");
  const [rotate, confirm] = useState(false);
  const [copied, setCopied] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const [clientOrigin, setClientOrigin] = useState<string | null>(null);
  const [selection, select] = useState<EmbyEndpointSelectionState>(INITIAL_EMBY_SELECTION_STATE);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    setEnabled(initialEnabled);
    reveal("");
    confirm(false);
  }, [initialEnabled, scope]);
  useEffect(() => {
    mounted.current = true;
    if (typeof window !== "undefined") setClientOrigin(window.location.origin);
    return () => {
      mounted.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const resolved = resolveEmbyEndpoints({ endpoints, currentOrigin: clientOrigin, fallbackOrigin: initialServerUrl, isRemote });
  useEffect(() => {
    select(prev => {
      const next = reconcileEmbySelection(prev, { lan: resolved.lan, public: resolved.public, tailscale: resolved.tailscale });
      return next.manualMode === prev.manualMode && next.manualOriginAtSelect === prev.manualOriginAtSelect ? prev : next;
    });
  }, [resolved.lan, resolved.public, resolved.tailscale]);

  if (!isOwner) return null;
  const mode = resolveActiveEmbyMode(selection, { endpoints: resolved, currentOrigin: clientOrigin, fallbackOrigin: initialServerUrl, isRemote });
  const endpoint = parseEmbyEndpoint(resolved[mode], mode);
  const driveScope = describeEmbyDriveScope(mode, tailnetMedia);
  const counts = mode === "public" || (mode === "tailscale" && tailnetMedia === false) ? publicCounts : lanCounts;
  const label = mode === "tailscale" ? "私网" : mode === "public" ? "公网" : "局域网";
  const countText = formatEmbyCounts(mode, label, counts, tailnetMedia, countError);
  const failed = (text: string) => setMessage({ ok: false, text });

  async function copy(field: string, value: string) {
    if (!mounted.current) return;
    const ok = await copyText(value).catch(() => false);
    if (!mounted.current) return;
    if (timer.current) clearTimeout(timer.current);
    setCopied(ok ? field : "");
    if (!ok) { failed("无法访问剪贴板，请手动复制。"); return; }
    setMessage(undefined);
    timer.current = setTimeout(() => setCopied(""), 2000);
  }

  function toggle(next: boolean) {
    if (pending) return;
    setMessage(undefined);
    start(async () => {
      const r = await runAction(() => setVirtualEmbyEnabledAction(next, scope), failed);
      if (!r.ok) return;
      if (!r.value.ok) { failed(r.value.message ?? "操作失败。"); return; }
      setEnabled(next);
      reveal("");
      setCopied("");
      router.refresh();
    });
  }

  // Fetch a key only on explicit demand. Neither RSC nor the initial dialog
  // contains a full or partial key, and closing the dialog forgets it.
  function keyAction(action: "copy" | "show" | "rotate") {
    if (pending || !enabled) return;
    setMessage(undefined);
    start(async () => {
      const r = await runAction(() => action === "rotate" ? regenerateVirtualEmbyTokenAction(scope) : getVirtualEmbyTokenAction(scope), failed);
      if (!mounted.current) return;
      confirm(false);
      if (!r.ok) return;
      if (!r.value.ok || !r.value.token) { reveal(""); failed(r.value.message ?? "暂时无法读取密钥。"); return; }
      if (action === "copy") {
        if (visibleToken && visibleToken !== r.value.token) reveal(r.value.token);
        await copy("token", r.value.token);
        return;
      }
      setCopied("");
      reveal(r.value.token);
      if (action === "rotate") {
        setMessage({ ok: true, text: "密钥已重置，请更新旧播放器中的密码。" });
        router.refresh();
      }
    });
  }

  const link = mode + ":" + endpoint?.origin;
  return <>
    <Row name="启用私人影院直连" hint={countText}>
      <Switch aria-label="启用私人影院直连" checked={enabled} disabled={pending} onCheckedChange={toggle} />
    </Row>
    {enabled ? <>
      <Tabs value={mode} onValueChange={v => select(chooseManualEmbyMode(v === "public" || v === "tailscale" ? v : "lan", resolved))}>
        <div className="seg my-3"><TabsList aria-label="切换服务器连接地址">
          <TabsTrigger value="lan">局域网</TabsTrigger>
          <TabsTrigger value="tailscale" title="Tailscale">私网</TabsTrigger>
          <TabsTrigger value="public">公网</TabsTrigger>
        </TabsList></div>
        <TabsContent value={mode} data-endpoint-mode={mode}>
          {endpoint ? <>
            <div className="field">服务地址
              <div className="setting-address">
                <code data-testid="virtual-emby-server-url">{endpoint.origin}</code>
                <Button size="sm" variant="ghost" onClick={() => copy(link, endpoint.origin)}>
                  {copied === link ? <Check size={14} /> : <Copy size={14} />}{copied === link ? "已复制" : "复制"}
                </Button>
              </div>
            </div>
            <div className="between mt-2">
              <small><b>{endpoint.protocol}</b>　<code>{endpoint.host}</code>　端口 <code>{endpoint.port}</code>　路径留空</small>
              <button type="button" className="textbtn" onClick={() => copy("host:" + link, endpoint.host)}>
                {copied === "host:" + link ? "已复制域名或 IP" : "复制域名或 IP"}
              </button>
            </div>
          </> : <p data-testid="virtual-emby-endpoint-unavailable" className="notice">
            {mode === "lan" ? "未记录局域网地址。请用主机的局域网 IP 打开巡影，复制当前地址。" :
              mode === "tailscale" ? "私网地址暂不可用，请检查 Tailscale 连接。" : "公网地址尚未配置或当前未在线。"}
          </p>}
        </TabsContent>
      </Tabs>
      <Row name="用户名" hint={<bdi className="select-all">{username}</bdi>}>
        <button className="icon" type="button" aria-label={copied === "user" ? "已复制用户名" : "复制用户名"}
          onClick={() => copy("user", username)}>{copied === "user" ? <Check size={17} /> : <Copy size={17} />}</button>
      </Row>
      <Row name="访问密钥" hint={<code className="select-all break-all">{visibleToken || "••••••••"}</code>}>
        <div className="flex shrink-0">
          <button className="icon" type="button" disabled={pending} aria-label={visibleToken ? "隐藏密钥" : "显示密钥"}
            onClick={() => visibleToken ? reveal("") : keyAction("show")}>{visibleToken ? <EyeOff size={17} /> : <Eye size={17} />}</button>
          <button className="icon" type="button" disabled={pending} aria-label={copied === "token" ? "已复制密钥" : "复制密钥"}
            onClick={() => keyAction("copy")}>{copied === "token" ? <Check size={17} /> : <Copy size={17} />}</button>
        </div>
      </Row>
      <p className="notice"><Info size={16} aria-hidden />{driveScope.addressHint} 在播放器中添加 Emby 服务器，密码填写访问密钥。</p>
      <div className="actions"><Button variant="ghost" size="sm" onClick={() => confirm(true)} disabled={pending}><RefreshCw size={14} />重置密钥</Button></div>
      {rotate && <Confirm title="重置访问密钥？" body="旧密钥立即失效，已连接的播放器需要重新填写密码。"
        busy={pending} yes="确认重置" onClose={() => { if (!pending) confirm(false); }} onConfirm={() => keyAction("rotate")} />}
    </> : <p className="notice">开启后会生成播放器专用的访问密钥。局域网支持 {LAN_DRIVE_COUNT} 类网盘，公网支持 {DIRECT_DRIVE_NAMES}。</p>}
    {message && <p role={message.ok ? "status" : "alert"} className={message.ok ? "notice ok" : "notice warn"}>{message.text}</p>}
  </>;
}
