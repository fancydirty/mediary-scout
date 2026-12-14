"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound, LoaderCircle, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import {
  clearAgentTokenAction,
  generateOrRotateAgentTokenAction,
  setMcpAdminModeAction,
} from "../../app/actions";
import type { McpAdminMode, McpAdminStatus } from "../../lib/agent-services/types";
import { runAction } from "../../lib/run-action";
import { useRouter } from "../../lib/use-router";

export interface McpAgentCardProps {
  connectHostname: string | null;
  initialOrigin: string;
  envManagedToken: boolean;
  tokenConfigured: boolean;
  tokenHint: string | null;
  initialAdminStatus: McpAdminStatus;
}

function formatAdminUntilTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

export function McpAgentCard({
  connectHostname,
  initialOrigin,
  envManagedToken,
  tokenConfigured,
  tokenHint,
  initialAdminStatus,
}: McpAgentCardProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [clientOrigin, setClientOrigin] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<"url" | "token" | null>(null);
  const [hasDbToken, setHasDbToken] = useState(tokenConfigured);
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [showFreshToken, setShowFreshToken] = useState(true);
  const [adminStatus, setAdminStatus] = useState<McpAdminStatus>(initialAdminStatus);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setClientOrigin(window.location.origin);
  }, []);

  useEffect(() => {
    setHasDbToken(tokenConfigured);
  }, [tokenConfigured]);

  useEffect(() => {
    setAdminStatus(initialAdminStatus);
  }, [initialAdminStatus]);

  const showStatus = useCallback((msg: string, ms = 4500) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setStatusMessage(msg);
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

  const baseOrigin = connectHostname
    ? `https://${connectHostname.toLowerCase()}`
    : (clientOrigin ?? initialOrigin).replace(/\/+$/, "");
  const mcpUrl = `${baseOrigin}/api/mcp`;

  const copyText = async (field: "url" | "token", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
    } catch {
      showStatus("❌ 无法访问剪贴板，请手动复制");
    }
  };

  const handleGenerateToken = () => {
    startTransition(async () => {
      const r = await runAction(
        () => generateOrRotateAgentTokenAction(),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.success && r.value.token) {
        setFreshToken(r.value.token);
        setShowFreshToken(true);
        setHasDbToken(true);
        showStatus("✅ 已生成新的静态 Bearer Token（旧令牌已失效），请立即复制保存。", 6000);
        router.refresh();
      } else {
        showStatus(`❌ ${r.value.message ?? "生成令牌失败"}`);
      }
    });
  };

  const handleClearToken = () => {
    startTransition(async () => {
      const r = await runAction(
        () => clearAgentTokenAction(),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.success) {
        setFreshToken(null);
        setHasDbToken(false);
        showStatus("✅ 已清除静态 Bearer Token。");
        router.refresh();
      } else {
        showStatus(`❌ ${r.value.message ?? "清除令牌失败"}`);
      }
    });
  };

  const handleSetAdminMode = (mode: McpAdminMode) => {
    startTransition(async () => {
      const r = await runAction(
        () => setMcpAdminModeAction(mode),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.success && r.value.status) {
        setAdminStatus(r.value.status);
        const label =
          mode === "off"
            ? "已关闭 mcp:admin（仅开放媒体库读写工具）"
            : mode === "timed"
              ? "已临时开启 mcp:admin（15 分钟后自动关闭）"
              : "已常开 mcp:admin（高危管理接口已放行）";
        showStatus(`✅ ${label}`);
        router.refresh();
      } else {
        showStatus(`❌ ${r.value.message ?? "切换 mcp:admin 失败"}`);
      }
    });
  };

  const remainingMinutes =
    adminStatus.mode === "timed" && adminStatus.enabled && adminStatus.remainingSeconds !== null
      ? Math.max(1, Math.ceil(adminStatus.remainingSeconds / 60))
      : null;

  return (
    <div className="virtual-emby-panel">
      <div className="virtual-emby-head">
        <div className="virtual-emby-badges">
          <span
            className={`hub-badge ${
              tokenConfigured ? "tone-green" : "tone-muted"
            }`}
          >
            {tokenConfigured ? "已就绪" : "未开启（404 隐身）"}
          </span>
          <span className="panel-note">
            静态 Bearer Token 认证（Authorization: Bearer）
          </span>
        </div>
      </div>

      <div className="virtual-emby-fields">
        {/* Canonical MCP Endpoint URL */}
        <div className="virtual-emby-row">
          <label className="push-label">MCP 服务端点 URL（Streamable HTTP）</label>
          <div className="virtual-emby-copy-line">
            <code className="virtual-emby-code">{mcpUrl}</code>
            <button
              type="button"
              className="secondary-button"
              onClick={() => copyText("url", mcpUrl)}
            >
              {copiedField === "url" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
              {copiedField === "url" ? "已复制" : "复制"}
            </button>
          </div>
          <span className="panel-note">
            {connectHostname
              ? "已自动匹配 Mediary Connect 专属域名，可直接填入 Meta Muse、xAI Grok Bot、Claude Desktop 或 MCP Inspector。"
              : "当前使用本机访问地址；若接入 Mediary Connect 远程访问，将自动切换为公网 HTTPS 端点。"}
          </span>
        </div>

        {/* Static Bearer Token */}
        <div className="virtual-emby-row">
          <label className="push-label">静态 Bearer Token（适用于本地 CLI / 无 OAuth 客户端）</label>
          {envManagedToken ? (
            <p className="panel-note" style={{ margin: 0 }}>
              <KeyRound size={12} aria-hidden style={{ verticalAlign: "-2px", marginRight: 4 }} />
              当前令牌由环境变量 <code>MEDIA_TRACK_AGENT_TOKEN</code> 托管（只读模式，状态：
              <code>{tokenHint ?? "已配置"}</code>）。如需轮换请修改环境变量或 Desktop 配置后重启。
            </p>
          ) : (
            <>
              {freshToken ? (
                <div className="virtual-emby-copy-line">
                  <code className="virtual-emby-code">
                    {showFreshToken
                      ? freshToken
                      : `${freshToken.slice(0, 6)}${"•".repeat(16)}${freshToken.slice(-4)}`}
                  </code>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setShowFreshToken((v) => !v)}
                    aria-label={showFreshToken ? "隐藏令牌" : "显示令牌"}
                  >
                    {showFreshToken ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => copyText("token", freshToken)}
                  >
                    {copiedField === "token" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                    {copiedField === "token" ? "已复制" : "复制"}
                  </button>
                </div>
              ) : (
                <p className="panel-note" style={{ margin: 0 }}>
                  {hasDbToken
                    ? `已配置静态令牌（${tokenHint ?? "***"}）。出于安全考虑不回显明文；如需重新获取请点击「重置令牌」。`
                    : "尚未配置静态令牌。生成后可通过 Authorization: Bearer <token> 直接调用 /api/mcp。"}
                </p>
              )}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                <button
                  type="button"
                  className={hasDbToken ? "secondary-button" : "primary-button"}
                  onClick={handleGenerateToken}
                  disabled={isPending}
                >
                  {isPending ? (
                    <LoaderCircle size={13} className="spin" aria-hidden />
                  ) : (
                    <RefreshCw size={13} aria-hidden />
                  )}
                  {hasDbToken ? "轮换重置令牌" : "生成静态令牌"}
                </button>
                {hasDbToken ? (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleClearToken}
                    disabled={isPending}
                  >
                    <Trash2 size={13} aria-hidden />
                    清除令牌
                  </button>
                ) : null}
              </div>
            </>
          )}
        </div>

        {/* mcp:admin 3-state gate */}
        <div className="virtual-emby-row">
          <label className="push-label">
            高危管理权限（<code>mcp:admin</code>）
          </label>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button
              type="button"
              className={adminStatus.mode === "off" ? "primary-button" : "secondary-button"}
              onClick={() => handleSetAdminMode("off")}
              disabled={isPending}
            >
              关闭（默认）
            </button>
            <button
              type="button"
              className={
                adminStatus.mode === "timed" && adminStatus.enabled
                  ? "primary-button"
                  : "secondary-button"
              }
              onClick={() => handleSetAdminMode("timed")}
              disabled={isPending}
            >
              临时开启 15 分钟
            </button>
            <button
              type="button"
              className={adminStatus.mode === "on" ? "primary-button" : "secondary-button"}
              onClick={() => handleSetAdminMode("on")}
              disabled={isPending}
            >
              常开
            </button>
            <span className={`hub-badge ${adminStatus.enabled ? "tone-amber" : "tone-muted"}`}>
              {adminStatus.mode === "on"
                ? "当前：常开"
                : adminStatus.mode === "timed" && adminStatus.enabled
                  ? `当前：临时开启（剩余约 ${remainingMinutes ?? 1} 分钟）`
                  : adminStatus.mode === "timed"
                    ? "当前：定时已过期（已自动关闭）"
                    : "当前：已关闭"}
            </span>
          </div>
          <span className="panel-note">
            <ShieldAlert size={12} aria-hidden style={{ verticalAlign: "-2px", marginRight: 4 }} />
            关闭时仅暴露 17 个影视搜索/获取/换源/字幕工具；开启后额外开放端点密钥配置、取消追踪、解绑网盘、容器更新等 2 个高危管理工具。
            {adminStatus.mode === "timed" && adminStatus.enabled && adminStatus.until
              ? ` 到期时间：${formatAdminUntilTime(adminStatus.until)}。`
              : ""}
          </span>
        </div>
      </div>

      {statusMessage ? (
        <p className="panel-note" style={{ marginTop: 10 }}>
          {statusMessage}
        </p>
      ) : null}
    </div>
  );
}
