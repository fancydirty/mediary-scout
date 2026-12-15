"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import {
  Check,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  LoaderCircle,
  Power,
  RefreshCw,
} from "lucide-react";
import {
  regenerateVirtualEmbyTokenAction,
  setVirtualEmbyEnabledAction,
} from "../app/actions";
import { copyText as copyToClipboard } from "../lib/copy-text";
import {
  chooseManualEmbyMode,
  describeEmbyDriveScope,
  INITIAL_EMBY_SELECTION_STATE,
  parseEmbyEndpoint,
  reconcileEmbySelection,
  resolveActiveEmbyMode,
  resolveEmbyEndpoints,
  type EmbyEndpointMode,
  type EmbyEndpointSelectionState,
  type VirtualEmbyEndpoints,
} from "../lib/emby-endpoints";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

export type { VirtualEmbyEndpoints };

type Counts = { movies: number; series: number; episodes: number };

export interface VirtualEmbyPanelProps {
  initialEnabled: boolean;
  initialServerUrl: string;
  username: string;
  initialToken: string;
  isOwner: boolean;
  isRemote?: boolean;
  tailnetMedia?: boolean;
  endpoints?: VirtualEmbyEndpoints | undefined;
  counts: Counts;
  publicCounts: Counts;
  countError?: boolean;
}

const CODE_CHIP =
  "rounded bg-[var(--m2-paper-3)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--m2-ink)]";

export function VirtualEmbyPanel({
  initialEnabled,
  initialServerUrl,
  username,
  initialToken,
  isOwner,
  isRemote = false,
  tailnetMedia,
  endpoints,
  counts: lanCounts,
  publicCounts,
  countError = false,
}: VirtualEmbyPanelProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [token, setToken] = useState(initialToken);
  const [showToken, setShowToken] = useState(false);
  const [copiedState, setCopiedState] = useState<{
    field: "url" | "host" | "user" | "token";
    signature: string;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [clientOrigin, setClientOrigin] = useState<string | null>(null);
  const [selectionState, setSelectionState] = useState<EmbyEndpointSelectionState>(
    INITIAL_EMBY_SELECTION_STATE,
  );
  useEffect(() => {
    setEnabled(initialEnabled);
  }, [initialEnabled]);

  useEffect(() => {
    setToken(initialToken);
  }, [initialToken]);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setClientOrigin(window.location.origin);
    }
  }, []);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showStatus = useCallback((ok: boolean, msg: string, ms = 3500) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setStatusMessage({ ok, text: msg });
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setStatusMessage(null);
    }, ms);
  }, []);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const resolvedEndpoints = resolveEmbyEndpoints({
    endpoints,
    currentOrigin: clientOrigin,
    fallbackOrigin: initialServerUrl,
    isRemote,
  });

  useEffect(() => {
    setSelectionState((prev) => {
      const next = reconcileEmbySelection(prev, {
        lan: resolvedEndpoints.lan,
        public: resolvedEndpoints.public,
        tailscale: resolvedEndpoints.tailscale,
      });
      return next.manualMode === prev.manualMode &&
        next.manualOriginAtSelect === prev.manualOriginAtSelect
        ? prev
        : next;
    });
  }, [resolvedEndpoints.lan, resolvedEndpoints.public, resolvedEndpoints.tailscale]);

  const activeMode = resolveActiveEmbyMode(selectionState, {
    endpoints: resolvedEndpoints,
    currentOrigin: clientOrigin,
    fallbackOrigin: initialServerUrl,
    isRemote,
  });
  const activeEndpoint = parseEmbyEndpoint(resolvedEndpoints[activeMode], activeMode);
  const driveScope = describeEmbyDriveScope(activeMode, tailnetMedia);
  const counts = activeMode === "public" || (activeMode === "tailscale" && tailnetMedia === false) ? publicCounts : lanCounts;
  const label = activeMode === "tailscale" ? "私网" : activeMode === "public" ? "公网" : "局域网";

  const signatureForField = (field: "url" | "host" | "user" | "token"): string => {
    if (field === "url" || field === "host") {
      return `${activeMode}:${activeEndpoint?.origin ?? ""}`;
    }
    if (field === "user") return `user:${username}`;
    return `token:${token}`;
  };

  const copiedField =
    copiedState && copiedState.signature === signatureForField(copiedState.field)
      ? copiedState.field
      : null;

  const handleSelectMode = (nextMode: EmbyEndpointMode) => {
    setSelectionState(chooseManualEmbyMode(nextMode, resolvedEndpoints));
  };

  const handleCopy = async (field: "url" | "host" | "user" | "token", value: string) => {
    if (!value) return;
    const ok = await copyToClipboard(value);
    if (!ok) {
      showStatus(false, "无法访问剪贴板，请手动复制");
      return;
    }
    const signature = signatureForField(field);
    setCopiedState({ field, signature });
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedState((prev) =>
        prev && prev.field === field && prev.signature === signature ? null : prev,
      );
    }, 2000);
  };

  const handleToggle = () => {
    const nextEnabled = !enabled;
    startTransition(async () => {
      const r = await runAction(
        () => setVirtualEmbyEnabledAction(nextEnabled),
        (msg) => showStatus(false, msg),
      );
      if (!r.ok) return;
      if (r.value.ok) {
        setEnabled(nextEnabled);
        if (r.value.token) setToken(r.value.token);
        showStatus(true, nextEnabled ? "私人影院直连服务已开启" : "私人影院直连服务已关闭");
        router.refresh();
      } else {
        showStatus(false, r.value.message ?? "操作失败");
      }
    });
  };

  const handleRegenerateToken = () => {
    startTransition(async () => {
      const r = await runAction(
        () => regenerateVirtualEmbyTokenAction(),
        (msg) => showStatus(false, msg),
      );
      if (!r.ok) return;
      if (r.value.ok && r.value.token) {
        setToken(r.value.token);
        setShowToken(true);
        showStatus(true, "已重置访问密钥，旧播放器客户端需重新填入新密钥", 5000);
        router.refresh();
      } else {
        showStatus(false, r.value.message ?? "重置失败");
      }
    });
  };

  const maskedToken = token ? `${token.slice(0, 6)}${"•".repeat(16)}${token.slice(-4)}` : "";

  return (
    <div className="space-y-5">
      <div
        className={`flex flex-wrap items-center justify-between gap-3 ${
          enabled ? "border-b border-[var(--m2-rule-subtle)] pb-4" : ""
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <span className={enabled ? "m2-badge m2-badge-ok" : "m2-badge"}>
            {enabled ? "已开启" : "未开启"}
          </span>
          <span className="m2-tabular text-xs leading-relaxed text-[var(--m2-ink-2)]">
            {countError ? "暂时无法统计可播数量" : activeMode === "tailscale" && tailnetMedia === undefined
              ? "私网可播范围取决于观看设备的连接方式" : <>
              {label}可播 {counts.movies} 部电影 · {counts.series} 部剧集（{counts.episodes} 集）
            </>}
          </span>
        </div>
        {isOwner ? (
          <Button
            type="button"
            variant={enabled ? "secondary" : "primary"}
            size="sm"
            onClick={handleToggle}
            disabled={isPending}
          >
            {isPending ? (
              <LoaderCircle size={14} className="animate-spin" aria-hidden />
            ) : (
              <Power size={14} aria-hidden />
            )}
            {enabled ? "关闭服务" : "开启直连服务"}
          </Button>
        ) : null}
      </div>

      {enabled ? (
        <div className="space-y-4">
          <Tabs value={activeMode} onValueChange={value => handleSelectMode(value === "public" || value === "tailscale" ? value : "lan")}>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="m2-field-label mb-0">服务器地址</span>
              <TabsList aria-label="切换服务器连接地址">
                <TabsTrigger value="lan">局域网</TabsTrigger>
                {resolvedEndpoints.tailscale && <TabsTrigger value="tailscale">Tailscale</TabsTrigger>}
                <TabsTrigger value="public">公网</TabsTrigger>
              </TabsList>
            </div>
            <TabsContent value={activeMode} data-endpoint-mode={activeMode} className="space-y-2">
              {activeEndpoint ? (
                <>
                  <div className="flex items-center gap-2">
                    <code
                      data-testid="virtual-emby-server-url"
                      className="min-w-0 flex-1 select-all break-all rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 py-2 font-mono text-xs text-[var(--m2-ink)]"
                    >
                      {activeEndpoint.origin}
                    </code>
                    <Button type="button" variant="secondary" size="sm" onClick={() => handleCopy("url", activeEndpoint.origin)}>
                      {copiedField === "url" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                      {copiedField === "url" ? "已复制" : "复制"}
                    </Button>
                  </div>
                  <details className="group text-xs leading-relaxed text-[var(--m2-ink-2)]">
                    <summary className="inline-flex cursor-pointer list-none items-center gap-1 py-1 font-medium [&::-webkit-details-marker]:hidden">
                      <ChevronRight size={13} aria-hidden className="transition-transform group-open:rotate-90" />
                      分开填写协议、地址和端口
                    </summary>
                    <div className="my-2 flex flex-wrap items-center gap-x-4 gap-y-2">
                      <span>协议 <code className={CODE_CHIP}>{activeEndpoint.protocol}</code></span>
                      <span>端口 <code className={CODE_CHIP}>{activeEndpoint.port}</code></span>
                      <span>路径留空</span>
                    </div>
                    <div className="mb-3 flex flex-wrap items-center gap-2">
                      <code className="mr-auto min-w-0 select-all break-all">{activeEndpoint.host}</code>
                      <Button type="button" variant="secondary" size="sm" onClick={() => handleCopy("host", activeEndpoint.host)}>
                        {copiedField === "host" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                        {copiedField === "host" ? "已复制域名或 IP" : "复制域名或 IP"}
                      </Button>
                    </div>
                  </details>
                </>
              ) : (
                <p
                  data-testid="virtual-emby-endpoint-unavailable"
                  className="m-0 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 py-2 text-xs leading-relaxed text-[var(--m2-ink-3)]"
                >
                  {activeMode === "lan"
                    ? "未记录局域网地址。请用主机的局域网 IP 打开巡影，复制当前地址。"
                    : activeMode === "tailscale" ? "私网地址暂不可用，请检查 Tailscale 连接。" : "公网地址尚未配置或当前未在线。"}
                </p>
              )}
              <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">{driveScope.addressHint}</p>
            </TabsContent>
          </Tabs>

          <div className="space-y-1.5">
            <label className="m2-field-label mb-0">用户名</label>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 py-2 font-mono text-xs text-[var(--m2-ink)]">
                {username}
              </code>
              <Button type="button" variant="secondary" size="sm" onClick={() => handleCopy("user", username)}>
                {copiedField === "user" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                {copiedField === "user" ? "已复制" : "复制"}
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="m2-field-label mb-0">访问密钥（在播放器中作为密码填入）</label>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <code className="min-w-0 flex-1 break-all rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3 py-2 font-mono text-xs text-[var(--m2-ink)]">
                {showToken ? token : maskedToken}
              </code>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="icon"
                  onClick={() => setShowToken((v) => !v)}
                  aria-label={showToken ? "隐藏密钥" : "显示密钥"}
                  title={showToken ? "隐藏密钥" : "显示密钥"}
                >
                  {showToken ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => handleCopy("token", token)}
                  disabled={!token}
                >
                  {copiedField === "token" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                  {copiedField === "token" ? "已复制" : "复制"}
                </Button>
                {isOwner && <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={handleRegenerateToken}
                  disabled={isPending}
                  title="重置访问密钥（旧密钥立即失效）"
                >
                  <RefreshCw size={13} aria-hidden />
                  重置
                </Button>}
              </div>
            </div>
          </div>

          <p className="m-0 border-t border-[var(--m2-rule-subtle)] pt-4 text-xs leading-relaxed text-[var(--m2-ink-2)]">
            在播放器中添加 Emby 服务器，填写上面的地址和用户名，密码粘贴访问密钥。配置后由播放器保存。
          </p>
        </div>
      ) : (
        <p className="border-t border-[var(--m2-rule-subtle)] pt-4 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
          开启后会生成播放器专用的访问密钥。局域网支持六盘，公网支持 115、123、光鸭和天翼。
        </p>
      )}

      {statusMessage ? (
        <p
          className={`text-xs leading-relaxed ${
            statusMessage.ok ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-danger)]"
          }`}
          role="status"
        >
          {statusMessage.text}
        </p>
      ) : null}
    </div>
  );
}
