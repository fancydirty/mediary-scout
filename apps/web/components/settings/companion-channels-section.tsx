"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { settingsNoAutofill } from "../../lib/settings-inputs";
import { Button } from "../ui/button";
import { parseTelegramBotTokenInput } from "../../lib/telegram-token";

interface TelegramPairingEntry {
  code: string;
  userId: string;
  username?: string;
  firstName?: string;
  createdAt: string;
  expiresAt: string;
}

interface TelegramChannelState {
  configured: boolean;
  enabled: boolean;
  tokenMask: string | null;
  apiRoot: string;
  allowFrom: string[];
  pendingPairings: TelegramPairingEntry[];
  status: {
    state: "running" | "stopped" | "conflict_409" | "auth_error" | "network_error";
    botUsername?: string;
    lastPollAt?: string;
    lastError?: string;
  };
}

interface WeixinChannelState {
  bound: boolean;
  enabled: boolean;
  ownerUserIdMask: string | null;
  botAccountMask: string | null;
  hasContextToken: boolean;
  allowFromCount: number;
  status: {
    state: "running" | "stopped" | "session_expired" | "error";
    lastPollAt?: string;
    lastError?: string;
  };
}

export function CompanionChannelsSection() {
  const [tg, setTg] = useState<TelegramChannelState | null>(null);
  const [wx, setWx] = useState<WeixinChannelState | null>(null);
  const [loading, setLoading] = useState(true);

  // Telegram form state
  const [tgToken, setTgToken] = useState("");
  const [tgTokenError, setTgTokenError] = useState<string | null>(null);
  const [tgTokenVisible, setTgTokenVisible] = useState(false);
  const [tgApiRoot, setTgApiRoot] = useState("");
  const [showTgAdvanced, setShowTgAdvanced] = useState(false);
  const [manualPairCode, setManualPairCode] = useState("");
  const [tgBusy, setTgBusy] = useState(false);
  const [tgNotice, setTgNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [confirmUnbindTg, setConfirmUnbindTg] = useState(false);

  // WeChat QR & actions state
  const [wxBusy, setWxBusy] = useState(false);
  const [wxNotice, setWxNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [confirmUnbindWx, setConfirmUnbindWx] = useState(false);
  const [qrSession, setQrSession] = useState<{
    sessionId: string;
    qrDataUrl: string;
    status: "wait" | "scaned" | "need_verifycode" | "verify_code_blocked";
    message: string;
  } | null>(null);
  const [wxVerifyCode, setWxVerifyCode] = useState("");
  const qrAbortRef = useRef<AbortController | null>(null);
  const qrAutoRefreshRef = useRef(0);

  const loadChannels = useCallback(async () => {
    try {
      const [tgRes, wxRes] = await Promise.all([
        fetch("/api/channels/telegram", { cache: "no-store" }),
        fetch("/api/channels/wechat", { cache: "no-store" }),
      ]);
      if (tgRes.ok) {
        const data = (await tgRes.json()) as TelegramChannelState;
        setTg(data);
        setTgApiRoot(data.apiRoot || "");
        if (data.apiRoot) setShowTgAdvanced(true);
      }
      if (wxRes.ok) {
        const data = (await wxRes.json()) as WeixinChannelState;
        setWx(data);
      }
    } catch {
      // Offline / transient network errors should fail quietly instead of rejecting unhandled.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadChannels();
    return () => {
      qrAbortRef.current?.abort();
    };
  }, [loadChannels]);

  const stopQrPolling = useCallback(() => {
    qrAbortRef.current?.abort();
    qrAbortRef.current = null;
    setQrSession(null);
    setWxVerifyCode("");
  }, []);

  const runQrPollLoop = useCallback(
    async (
      sessionId: string,
      qrDataUrl: string,
      ctrl: AbortController,
      onExpiredAutoRefresh: () => void,
    ) => {
      while (!ctrl.signal.aborted) {
        const pollRes = await fetch("/api/channels/wechat/qr/poll", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId }),
          signal: ctrl.signal,
        });
        const poll = (await pollRes.json().catch(() => ({}))) as {
          status?: string;
          message?: string;
          error?: string;
        };
        if (ctrl.signal.aborted) break;

        if (!pollRes.ok) {
          setWxNotice({ kind: "err", text: poll.error || "查询扫码状态失败，请重试" });
          setQrSession(null);
          break;
        }

        if (poll.status === "confirmed") {
          setQrSession(null);
          setWxVerifyCode("");
          setWxNotice({ kind: "ok", text: poll.message || "微信影伴绑定成功！" });
          await loadChannels();
          break;
        }

        if (poll.status === "binded_redirect") {
          setQrSession(null);
          setWxNotice({ kind: "ok", text: poll.message || "该微信已绑定当前实例。" });
          await loadChannels();
          break;
        }

        if (poll.status === "need_verifycode" || poll.status === "verify_code_blocked") {
          setQrSession({
            sessionId,
            qrDataUrl,
            status: poll.status,
            message: poll.message || "请输入手机微信上显示的配对数字",
          });
          // Pause loop until user submits the verify code
          break;
        }

        if (poll.status === "expired") {
          onExpiredAutoRefresh();
          break;
        }

        setQrSession({
          sessionId,
          qrDataUrl,
          status: poll.status === "scaned" ? "scaned" : "wait",
          message:
            poll.message ||
            (poll.status === "scaned"
              ? "已扫码，请在手机微信上点击确认登录…"
              : "请使用手机微信扫描上方二维码"),
        });

        await new Promise((r) => setTimeout(r, 1200));
      }
    },
    [loadChannels],
  );

  const startQrFlow = useCallback(
    async (isAutoRefresh = false) => {
      qrAbortRef.current?.abort();
      const ctrl = new AbortController();
      qrAbortRef.current = ctrl;
      if (!isAutoRefresh) {
        qrAutoRefreshRef.current = 0;
        setWxNotice(null);
      }
      setWxBusy(true);
      try {
        const res = await fetch("/api/channels/wechat/qr/start", {
          method: "POST",
          signal: ctrl.signal,
        });
        const data = (await res.json()) as {
          ok?: boolean;
          sessionId?: string;
          qrDataUrl?: string;
          error?: string;
        };
        if (ctrl.signal.aborted) return;
        if (!res.ok || !data.sessionId || !data.qrDataUrl) {
          setWxNotice({ kind: "err", text: data.error || "生成绑定二维码失败，请稍后重试" });
          setQrSession(null);
          return;
        }
        const sessionId = data.sessionId;
        const qrDataUrl = data.qrDataUrl;
        setQrSession({
          sessionId,
          qrDataUrl,
          status: "wait",
          message: "请使用手机微信扫描上方二维码",
        });
        if (qrAbortRef.current === ctrl) setWxBusy(false);

        await runQrPollLoop(sessionId, qrDataUrl, ctrl, () => {
          if (qrAutoRefreshRef.current < 3) {
            qrAutoRefreshRef.current += 1;
            void startQrFlow(true);
          } else {
            setQrSession(null);
            setWxNotice({ kind: "err", text: "二维码多次过期，请重新点击「生成绑定二维码」。" });
          }
        });
      } catch (err) {
        if (!ctrl.signal.aborted) {
          setWxNotice({
            kind: "err",
            text: err instanceof Error ? err.message : "微信扫码连接中断，请重试",
          });
          setQrSession(null);
        }
      } finally {
        if (qrAbortRef.current === ctrl) {
          setWxBusy(false);
        }
      }
    },
    [runQrPollLoop],
  );

  const submitWxVerifyCode = async () => {
    if (!qrSession || !wxVerifyCode.trim()) return;
    const { sessionId, qrDataUrl } = qrSession;
    qrAbortRef.current?.abort();
    const ctrl = new AbortController();
    qrAbortRef.current = ctrl;
    setWxBusy(true);
    setWxNotice(null);
    try {
      const res = await fetch("/api/channels/wechat/qr/poll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          verifyCode: wxVerifyCode.trim(),
        }),
        signal: ctrl.signal,
      });
      const poll = (await res.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
        error?: string;
      };
      if (ctrl.signal.aborted) return;
      if (!res.ok) {
        setWxNotice({ kind: "err", text: poll.error || "提交配对数字失败" });
        return;
      }
      if (poll.status === "confirmed") {
        setQrSession(null);
        setWxVerifyCode("");
        setWxNotice({ kind: "ok", text: poll.message || "微信影伴绑定成功！" });
        await loadChannels();
      } else if (poll.status === "verify_code_blocked" || poll.status === "need_verifycode") {
        setQrSession({
          sessionId,
          qrDataUrl,
          status: poll.status as "need_verifycode" | "verify_code_blocked",
          message: poll.message || "配对数字有误，请重新核对手机上的数字",
        });
      } else if (poll.status === "expired") {
        setQrSession(null);
        setWxNotice({ kind: "err", text: "二维码已过期，请重新生成。" });
      } else {
        // Resume polling smoothly for `scaned` / `wait` until phone confirms!
        setQrSession({
          sessionId,
          qrDataUrl,
          status: poll.status === "scaned" ? "scaned" : "wait",
          message: poll.message || "配对数字已提交，请在手机微信上点击最终确认…",
        });
        if (qrAbortRef.current === ctrl) setWxBusy(false);
        await runQrPollLoop(sessionId, qrDataUrl, ctrl, () => {
          setQrSession(null);
          setWxNotice({ kind: "err", text: "二维码已过期，请重新点击「生成绑定二维码」。" });
        });
      }
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setWxNotice({
          kind: "err",
          text: err instanceof Error ? err.message : "验证连接中断，请重试",
        });
      }
    } finally {
      if (qrAbortRef.current === ctrl) {
        setWxBusy(false);
      }
    }
  };

  const handleWxAction = async (action: "toggle" | "test", enabled?: boolean) => {
    setWxBusy(true);
    setWxNotice(null);
    try {
      const res = await fetch("/api/channels/wechat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...(enabled !== undefined ? { enabled } : {}) }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: string;
        state?: WeixinChannelState;
      };
      if (!res.ok) {
        setWxNotice({ kind: "err", text: data.error || "操作失败" });
        return;
      }
      if (data.state) setWx(data.state);
      if (data.message) setWxNotice({ kind: "ok", text: data.message });
    } catch {
      setWxNotice({ kind: "err", text: "网络请求失败，请检查连接后重试" });
    } finally {
      setWxBusy(false);
    }
  };

  const handleWxUnbind = async () => {
    setWxBusy(true);
    setWxNotice(null);
    stopQrPolling();
    try {
      const res = await fetch("/api/channels/wechat", { method: "DELETE" });
      const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      if (!res.ok) {
        setWxNotice({ kind: "err", text: data.error || "解绑失败" });
        return;
      }
      setConfirmUnbindWx(false);
      setWxNotice({ kind: "ok", text: data.message || "已断开微信影伴" });
      await loadChannels();
    } catch {
      setWxNotice({ kind: "err", text: "网络请求失败，请稍后重试" });
    } finally {
      setWxBusy(false);
    }
  };

  const handleTgAction = async (payload: Record<string, unknown>, resetTokenInput = false) => {
    setTgBusy(true);
    setTgNotice(null);
    try {
      const res = await fetch("/api/channels/telegram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: string;
        state?: TelegramChannelState;
      };
      if (!res.ok) {
        setTgNotice({ kind: "err", text: data.error || "操作失败" });
        return;
      }
      if (data.state) setTg(data.state);
      if (resetTokenInput) setTgToken("");
      if (data.message) setTgNotice({ kind: "ok", text: data.message });
    } catch {
      setTgNotice({ kind: "err", text: "网络请求失败，请检查连接后重试" });
    } finally {
      setTgBusy(false);
    }
  };

  const handleTgUnbind = async () => {
    setTgBusy(true);
    setTgNotice(null);
    try {
      const res = await fetch("/api/channels/telegram", { method: "DELETE" });
      const data = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
      if (!res.ok) {
        setTgNotice({ kind: "err", text: data.error || "断开失败" });
        return;
      }
      setConfirmUnbindTg(false);
      setTgToken("");
      setTgApiRoot("");
      setTgNotice({ kind: "ok", text: data.message || "已断开 Telegram 影伴" });
      await loadChannels();
    } catch {
      setTgNotice({ kind: "err", text: "网络请求失败，请稍后重试" });
    } finally {
      setTgBusy(false);
    }
  };

  const wxStatusBadge = (() => {
    if (!wx?.bound) {
      return {
        label: "未绑定",
        cls: "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]",
      };
    }
    if (wx.status.state === "session_expired") {
      return {
        label: "登录已过期 · 需重扫",
        cls: "border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]",
      };
    }
    if (wx.status.state === "error") {
      return {
        label: "连接波动",
        cls: "border-[var(--m2-danger)]/40 bg-[var(--m2-danger-soft)] text-[var(--m2-danger)]",
      };
    }
    if (!wx.enabled || wx.status.state === "stopped") {
      return {
        label: "已暂停",
        cls: "border-[var(--m2-rule)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]",
      };
    }
    return {
      label: "已连接",
      cls: "border-[var(--m2-ok)]/40 bg-[var(--m2-ok-soft)] text-[var(--m2-ok)]",
    };
  })();

  const tgStatusBadge = (() => {
    if (!tg?.configured) {
      return {
        label: "未配置",
        cls: "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]",
      };
    }
    if (tg.status.state === "conflict_409") {
      return {
        label: "双设备冲突 · 已暂停",
        cls: "border-[var(--m2-danger)]/40 bg-[var(--m2-danger-soft)] text-[var(--m2-danger)]",
      };
    }
    if (tg.status.state === "auth_error") {
      return {
        label: "令牌无效",
        cls: "border-[var(--m2-danger)]/40 bg-[var(--m2-danger-soft)] text-[var(--m2-danger)]",
      };
    }
    if (tg.status.state === "network_error") {
      return {
        label: "网络重试中",
        cls: "border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]",
      };
    }
    if (!tg.enabled || tg.status.state === "stopped") {
      return {
        label: "已暂停",
        cls: "border-[var(--m2-rule)] bg-[var(--m2-paper-2)] text-[var(--m2-ink-2)]",
      };
    }
    return {
      label: tg.status.botUsername ? `已连接 @${tg.status.botUsername}` : "已连接",
      cls: "border-[var(--m2-ok)]/40 bg-[var(--m2-ok-soft)] text-[var(--m2-ok)]",
    };
  })();

  return (
    <section id="companion-channels" className="m2-card m2-form-col scroll-mt-20">
      <div className="mb-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="m2-card-title">影伴远程通道</h2>
          <span className="m2-badge text-[11px]">
            双向对话 · 免公网端口
          </span>
        </div>
        <p className="m2-card-note">
          在微信或 Telegram 里直接和影伴聊片、查追更进度、一键确认入库或补字幕；聊天记录与网页端「影伴」同一条主线实时同步，仅限主人本人使用。
        </p>
      </div>

      {loading ? (
        <div className="h-24 animate-pulse rounded-xl bg-[var(--m2-paper-2)]" />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {/* ---- WeChat Card ---- */}
          <div className="flex flex-col justify-between rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]/70 p-4 sm:p-5">
            <div>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="m-0 text-sm font-semibold text-[var(--m2-ink)]">微信影伴</h3>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--m2-ink-3)]">
                    手机微信扫码即用，入库/换源前通过回复「确认」安全拍板
                  </p>
                </div>
                <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${wxStatusBadge.cls}`}>
                  {wxStatusBadge.label}
                </span>
              </div>

              {wx?.status.lastError && (wx.status.state === "session_expired" || wx.status.state === "error") ? (
                <div className="mt-3 rounded-xl border border-[var(--m2-warn)]/35 bg-[var(--m2-warn-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--m2-warn)]">
                  {wx.status.lastError}
                </div>
              ) : null}

              {wx?.bound && !qrSession ? (
                <div className="mt-3.5 space-y-2 border-t border-[var(--m2-rule-subtle)] pt-3 text-xs text-[var(--m2-ink-2)]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--m2-ink-3)]">已绑定微信主人</span>
                    <span className="font-mono text-[var(--m2-ink)]">{wx.ownerUserIdMask ?? "已授权"}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--m2-ink-3)]">陌生人保护</span>
                    <span className="text-[var(--m2-ok)]">仅允许本人微信号对话</span>
                  </div>
                  {!wx.hasContextToken ? (
                    <p className="pt-1 text-[11px] leading-relaxed text-[var(--m2-ink-3)]">
                      首次绑定后，请先在手机微信里给影伴发一句「你好」，建立会话即可随时对话。
                    </p>
                  ) : null}
                </div>
              ) : null}

              {qrSession ? (
                <div className="mt-4 flex flex-col items-center rounded-xl border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] p-4 text-center">
                  <div className="rounded-xl bg-white p-2.5 shadow-lg">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={qrSession.qrDataUrl}
                      alt="微信影伴绑定二维码"
                      className="h-44 w-44 object-contain"
                    />
                  </div>
                  <p className="mt-3 text-xs font-medium text-[var(--m2-ink)]">{qrSession.message}</p>

                  {qrSession.status === "need_verifycode" || qrSession.status === "verify_code_blocked" ? (
                    <div className="mt-3 flex w-full max-w-xs items-center gap-2">
                      <input
                        type="text"
                        value={wxVerifyCode}
                        onChange={(e) => setWxVerifyCode(e.target.value)}
                        placeholder="输入手机上的配对数字"
                        aria-label="微信安全配对数字"
                        className="min-w-0 flex-1 rounded-lg border border-[var(--m2-rule)] bg-[var(--m2-paper)] px-3 py-1.5 text-xs text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-accent)] focus:outline-none"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={wxBusy || !wxVerifyCode.trim()}
                        onClick={() => void submitWxVerifyCode()}
                        className="shrink-0"
                      >
                        提交
                      </Button>
                    </div>
                  ) : null}

                  <div className="mt-3 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void startQrFlow(false)}
                      disabled={wxBusy}
                      className="cursor-pointer rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] px-3 py-1 text-xs text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                    >
                      刷新二维码
                    </button>
                    <button
                      type="button"
                      onClick={stopQrPolling}
                      className="cursor-pointer rounded-full px-3 py-1 text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : null}

              {wxNotice ? (
                <p
                  className={`mt-3 text-xs leading-relaxed ${
                    wxNotice.kind === "ok" ? "text-[var(--m2-ok)]" : "text-[var(--m2-danger)]"
                  }`}
                >
                  {wxNotice.text}
                </p>
              ) : null}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--m2-rule-subtle)] pt-3.5">
              {!wx?.bound ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={wxBusy}
                  onClick={() => void startQrFlow(false)}
                >
                  {wxBusy ? "正在生成…" : "生成绑定二维码"}
                </Button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={wxBusy}
                    onClick={() => void handleWxAction("toggle", !wx.enabled)}
                    className="cursor-pointer rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3.5 py-1.5 text-xs font-medium text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)] disabled:opacity-50"
                  >
                    {wx.enabled ? "暂停接收" : "恢复接收"}
                  </button>
                  <button
                    type="button"
                    disabled={wxBusy}
                    onClick={() => void handleWxAction("test")}
                    className="cursor-pointer rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3.5 py-1.5 text-xs text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] disabled:opacity-50"
                  >
                    发测试消息
                  </button>
                  <button
                    type="button"
                    disabled={wxBusy}
                    onClick={() => void startQrFlow(false)}
                    className="cursor-pointer rounded-full border border-[var(--m2-rule-subtle)] px-3.5 py-1.5 text-xs text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] disabled:opacity-50"
                  >
                    重新扫码
                  </button>
                  {!confirmUnbindWx ? (
                    <button
                      type="button"
                      disabled={wxBusy}
                      onClick={() => setConfirmUnbindWx(true)}
                      className="ml-auto cursor-pointer rounded-full px-2.5 py-1.5 text-xs text-[var(--m2-danger)] hover:bg-[var(--m2-danger-soft)]"
                    >
                      解绑
                    </button>
                  ) : (
                    <div className="ml-auto flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={wxBusy}
                        onClick={() => void handleWxUnbind()}
                        className="cursor-pointer rounded-full bg-[var(--m2-danger)] px-3 py-1 text-xs font-semibold text-[var(--m2-paper)] hover:brightness-110"
                      >
                        确认解绑
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmUnbindWx(false)}
                        className="cursor-pointer rounded-full px-2 py-1 text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                      >
                        取消
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* ---- Telegram Card ---- */}
          <div className="flex flex-col justify-between rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]/70 p-4 sm:p-5">
            <div>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="m-0 text-sm font-semibold text-[var(--m2-ink)]">Telegram 影伴</h3>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--m2-ink-3)]">
                    支持电影海报与一键确认按钮，通过配对码严格锁定主人账号
                  </p>
                </div>
                <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${tgStatusBadge.cls}`}>
                  {tgStatusBadge.label}
                </span>
              </div>

              {tg?.status.lastError && tg.status.state !== "running" && tg.status.state !== "stopped" ? (
                <div className="mt-3 rounded-xl border border-[var(--m2-danger)]/35 bg-[var(--m2-danger-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--m2-danger)]">
                  {tg.status.lastError}
                </div>
              ) : null}

              <div className="mt-3.5 space-y-3">
                <div>
                  <label className="mb-1.5 block text-xs text-[var(--m2-ink-2)]" htmlFor="tg-bot-token">
                    Bot Token（向 @BotFather 申请）
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="tg-bot-token"
                      type="text"
                      value={tgToken}
                      onChange={(e) => {
                        const parsed = parseTelegramBotTokenInput(e.target.value);
                        setTgToken(parsed.token ?? e.target.value);
                        setTgTokenError(parsed.error);
                      }}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData("text");
                        const parsed = parseTelegramBotTokenInput(pasted);
                        if (parsed.token && parsed.token !== pasted.trim()) {
                          e.preventDefault();
                          setTgToken(parsed.token);
                          setTgTokenError(null);
                        }
                      }}
                      aria-invalid={Boolean(tgTokenError)}
                      placeholder={
                        tg?.tokenMask ? `已保存 ${tg.tokenMask}（留空则沿用已存密钥）` : "粘贴 123456:ABC-DEF..."
                      }
                      {...settingsNoAutofill}
                      className={`min-w-0 flex-1 rounded-xl border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3 py-2 text-xs text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-accent)] focus:outline-none${tgTokenVisible ? "" : " m2-secret-masked"}`}
                    />
                    <button
                      type="button"
                      onClick={() => setTgTokenVisible((v) => !v)}
                      aria-label={tgTokenVisible ? "隐藏 Bot Token" : "显示 Bot Token"}
                      className="shrink-0 cursor-pointer rounded-xl border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-2.5 py-2 text-xs text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)]"
                    >
                      {tgTokenVisible ? "隐藏" : "显示"}
                    </button>
                  </div>
                  {tgTokenError ? (
                    <p role="alert" className="mt-1.5 text-xs leading-relaxed text-[var(--m2-danger)]">
                      {tgTokenError}
                    </p>
                  ) : null}
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => setShowTgAdvanced((v) => !v)}
                    className="cursor-pointer text-[11px] text-[var(--m2-ink-3)] underline decoration-[var(--m2-rule)] underline-offset-4 hover:text-[var(--m2-ink-2)]"
                  >
                    {showTgAdvanced ? "收起自定义反代地址" : "可选：配置自定义 Telegram 反代地址"}
                  </button>
                  {showTgAdvanced ? (
                    <input
                      type="url"
                      value={tgApiRoot}
                      onChange={(e) => setTgApiRoot(e.target.value)}
                      placeholder="默认留空（官方地址，若已配系统代理无需填写）"
                      aria-label="Telegram 反代地址"
                      className="mt-2 w-full rounded-xl border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3 py-2 text-xs text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-accent)] focus:outline-none"
                    />
                  ) : null}
                </div>

                {/* Pairing approval & allowlist section */}
                {tg?.configured ? (
                  <div className="space-y-2.5 border-t border-[var(--m2-rule-subtle)] pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[var(--m2-ink)]">主人配对审核</span>
                      <button
                        type="button"
                        onClick={() => void loadChannels()}
                        className="cursor-pointer text-[11px] text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                      >
                        刷新列表
                      </button>
                    </div>

                    {tg.pendingPairings.length > 0 ? (
                      <div className="space-y-1.5">
                        {tg.pendingPairings.map((p) => (
                          <div
                            key={p.code}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--m2-warn)]/30 bg-[var(--m2-warn-soft)] px-2.5 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <span className="font-mono font-semibold text-[var(--m2-warn)]">{p.code}</span>
                              <span className="ml-2 text-[var(--m2-ink-2)]">
                                {p.firstName || (p.username ? `@${p.username}` : `用户 ${p.userId}`)}
                              </span>
                              <span className="ml-1.5 font-mono text-[11px] text-[var(--m2-ink-3)]">
                                ({p.userId})
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={tgBusy}
                                onClick={() => void handleTgAction({ action: "approve_pairing", code: p.code })}
                              >
                                批准绑定
                              </Button>
                              <button
                                type="button"
                                disabled={tgBusy}
                                onClick={() => void handleTgAction({ action: "reject_pairing", code: p.code })}
                                className="cursor-pointer rounded-full border border-[var(--m2-rule)] px-2 py-1 text-[11px] text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-2)]"
                              >
                                拒绝
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[11px] leading-relaxed text-[var(--m2-ink-3)]">
                        {tg.allowFrom.length === 0
                          ? "请先在 Telegram 给你的机器人发一句任意消息，它会回复 8 位配对码并自动出现在这里。"
                          : "暂无新的待审核配对请求。"}
                      </p>
                    )}

                    {/* Manual pairing code input */}
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="text"
                        value={manualPairCode}
                        onChange={(e) => setManualPairCode(e.target.value.toUpperCase())}
                        placeholder="或手动输入 8 位配对码"
                        aria-label="Telegram 配对码"
                        maxLength={12}
                        className="min-w-0 flex-1 rounded-lg border border-[var(--m2-rule)] bg-[var(--m2-paper)] px-2.5 py-1.5 font-mono text-xs text-[var(--m2-ink)] placeholder:font-sans placeholder:text-[var(--m2-ink-3)] focus:border-[var(--m2-accent)] focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={tgBusy || !manualPairCode.trim()}
                        onClick={() => {
                          const code = manualPairCode.trim();
                          setManualPairCode("");
                          void handleTgAction({ action: "approve_pairing", code });
                        }}
                        className="shrink-0 cursor-pointer rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] px-3 py-1 text-xs text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)] disabled:opacity-40"
                      >
                        批准
                      </button>
                    </div>

                    {tg.allowFrom.length > 0 ? (
                      <div className="pt-1">
                        <div className="mb-1.5 text-[11px] text-[var(--m2-ink-3)]">已授权主人账号</div>
                        <div className="flex flex-wrap gap-1.5">
                          {tg.allowFrom.map((uid) => (
                            <span
                              key={uid}
                              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--m2-ok)]/35 bg-[var(--m2-ok-soft)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--m2-ok)]"
                            >
                              {uid}
                              <button
                                type="button"
                                disabled={tgBusy}
                                onClick={() => void handleTgAction({ action: "remove_allowed", userId: uid })}
                                aria-label={`移除授权用户 ${uid}`}
                                className="cursor-pointer opacity-75 hover:opacity-100"
                              >
                                ×
                              </button>
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {tgNotice ? (
                <p
                  className={`mt-3 text-xs leading-relaxed ${
                    tgNotice.kind === "ok" ? "text-[var(--m2-ok)]" : "text-[var(--m2-danger)]"
                  }`}
                >
                  {tgNotice.text}
                </p>
              ) : null}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--m2-rule-subtle)] pt-3.5">
              <Button
                variant="primary"
                size="sm"
                disabled={tgBusy || Boolean(tgTokenError) || (!tgToken.trim() && !tg?.configured)}
                onClick={() =>
                  void handleTgAction(
                    {
                      action: "save",
                      token: parseTelegramBotTokenInput(tgToken).token ?? undefined,
                      apiRoot: tgApiRoot.trim(),
                      enabled: tg?.configured ? tg.enabled : true,
                    },
                    true,
                  )
                }
              >
                {tgBusy ? "保存中…" : tg?.configured ? "更新配置" : "保存并启动"}
              </Button>

              {tg?.configured ? (
                <>
                  <button
                    type="button"
                    disabled={tgBusy}
                    onClick={() => void handleTgAction({ action: "toggle", enabled: !tg.enabled })}
                    className="cursor-pointer rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3.5 py-1.5 text-xs font-medium text-[var(--m2-ink)] hover:bg-[var(--m2-paper-3)] disabled:opacity-50"
                  >
                    {tg.enabled ? "暂停接收" : "恢复接收"}
                  </button>
                  <button
                    type="button"
                    disabled={tgBusy}
                    onClick={() => void handleTgAction({ action: "test" })}
                    className="cursor-pointer rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] px-3.5 py-1.5 text-xs text-[var(--m2-ink-2)] hover:bg-[var(--m2-paper-3)] hover:text-[var(--m2-ink)] disabled:opacity-50"
                  >
                    发测试消息
                  </button>
                  {!confirmUnbindTg ? (
                    <button
                      type="button"
                      disabled={tgBusy}
                      onClick={() => setConfirmUnbindTg(true)}
                      className="ml-auto cursor-pointer rounded-full px-2.5 py-1.5 text-xs text-[var(--m2-danger)] hover:bg-[var(--m2-danger-soft)]"
                    >
                      断开
                    </button>
                  ) : (
                    <div className="ml-auto flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={tgBusy}
                        onClick={() => void handleTgUnbind()}
                        className="cursor-pointer rounded-full bg-[var(--m2-danger)] px-3 py-1 text-xs font-semibold text-[var(--m2-paper)] hover:brightness-110"
                      >
                        确认断开
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmUnbindTg(false)}
                        className="cursor-pointer rounded-full px-2 py-1 text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]"
                      >
                        取消
                      </button>
                    </div>
                  )}
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
