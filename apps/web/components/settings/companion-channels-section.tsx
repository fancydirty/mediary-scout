"use client";

import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, RefreshCw, X } from "lucide-react";
import { settingsNoAutofill } from "../../lib/settings-inputs";
import { parseTelegramBotTokenInput } from "../../lib/telegram-token";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { CompanionDialog, Confirm, Row } from "./companion-ui";

type Channel = "wechat" | "telegram";
type TelegramState = {
  configured: boolean; enabled: boolean; apiRoot: string; allowFrom: string[];
  pendingPairings: { code: string; userId: string; username?: string; firstName?: string }[];
  status: { state: "running" | "stopped" | "conflict_409" | "auth_error" | "network_error"; botUsername?: string };
};
type WechatState = {
  bound: boolean; enabled: boolean; ownerUserIdMask: string | null; hasContextToken: boolean;
  status: { state: "running" | "stopped" | "session_expired" | "error" };
};
type ChannelState = TelegramState | WechatState;
type Qr = { sessionId: string; qrDataUrl: string; status: "wait" | "scaned" | "need_verifycode" | "verify_code_blocked"; message: string };
type Result = { ok?: boolean; message?: string; state?: ChannelState; error?: string };
type Action = { action: "toggle"; enabled: boolean } | { action: "test" } |
  { action: "save"; token: string; apiRoot: string; enabled: boolean } |
  { action: "approve_pairing" | "reject_pairing"; code: string } | { action: "remove_allowed"; userId: string };

const QR_MAX_AUTO_REFRESHES = 3;
const QR_POLL_INTERVAL_MS = 1200;

class ChannelError extends Error {}
const describeError = (error: unknown) => error instanceof ChannelError ? error.message : "连接中断，请检查网络后重试。";

function delay(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, QR_POLL_INTERVAL_MS);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** Each open dialog owns one request lifetime. A manual QR refresh replaces
 * only its scan, never the background bot that receives actual messages. */
export function channelSession(channel: Channel) {
  const scope = new AbortController();
  let scan: AbortController | undefined;
  async function request<T>(suffix = "", method = "GET", data?: unknown, signal = scope.signal): Promise<T> {
    signal.throwIfAborted();
    const response = await fetch("/api/channels/" + channel + suffix, { method, signal, cache: "no-store", redirect: "error",
      ...(data ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) } : {}) });
    const result = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (!response.ok || !result) throw new ChannelError(result?.error || "未能读取通道状态，请重试。");
    return result;
  }
  function stop() { scan?.abort(); scan = undefined; }
  return {
    signal: scope.signal,
    close() { stop(); scope.abort(); },
    stop,
    read: () => request<ChannelState>(),
    async submit(action: Action | "disconnect") {
      const result = await request<Result>("", action === "disconnect" ? "DELETE" : "POST", action === "disconnect" ? undefined : action);
      if (!result.ok) throw new ChannelError(result.error || "未收到操作回执，请刷新状态。");
      return result;
    },
    async startScan(show: (qr: Qr) => void, prior?: Qr, verifyCode?: string) {
      if (channel !== "wechat") throw new ChannelError("当前通道不支持扫码。");
      stop();
      scan = new AbortController();
      const signal = AbortSignal.any([scope.signal, scan.signal]);
      let session = prior;
      let code = verifyCode;
      for (let refresh = 0; refresh <= QR_MAX_AUTO_REFRESHES; refresh++) {
        if (!session) {
          const next = await request<Pick<Qr, "sessionId" | "qrDataUrl">>("/qr/start", "POST", undefined, signal);
          if (!next.sessionId || !next.qrDataUrl?.startsWith("data:image/png;base64,")) throw new ChannelError("未能生成二维码，请重试。");
          session = { ...next, status: "wait", message: "请使用手机微信扫描二维码。" };
          signal.throwIfAborted();
          show(session);
        }
        for (;;) {
          const data = await request<{ status: Qr["status"] | "confirmed" | "binded_redirect" | "expired"; message?: string }>(
            "/qr/poll", "POST", { sessionId: session.sessionId, verifyCode: code }, signal);
          signal.throwIfAborted();
          code = undefined;
          if (data.status === "confirmed" || data.status === "binded_redirect") return data.message || "微信影伴已绑定。";
          if (data.status === "expired") {
            if (prior) throw new ChannelError("二维码已过期，请重新生成。");
            session = undefined;
            break;
          }
          if (!["wait", "scaned", "need_verifycode", "verify_code_blocked"].includes(data.status)) {
            throw new ChannelError("扫码状态未知，请重新核对绑定状态。");
          }
          show({ ...session, status: data.status, message: data.message || "等待微信确认…" });
          if (data.status === "need_verifycode" || data.status === "verify_code_blocked") return null;
          await delay(signal);
        }
      }
      throw new ChannelError("二维码多次过期，请重新生成。");
    },
  };
}

export function channelStatus(state: ChannelState) {
  if ("bound" in state) {
    if (!state.bound) return "未绑定";
    if (state.status.state === "session_expired") return "登录已过期，请重新扫码";
    if (state.status.state === "error") return "连接异常，请重试";
  } else {
    if (!state.configured) return "未配置";
    if (state.status.state === "conflict_409") return "双设备冲突 · 已暂停";
    if (state.status.state === "auth_error") return "令牌无效";
    if (state.status.state === "network_error") return "网络重试中";
  }
  if (!state.enabled || state.status.state === "stopped") return "已暂停";
  return "configured" in state && state.status.botUsername ? "已连接 @" + state.status.botUsername : "已连接";
}

export function CompanionChannel({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const router = useRouter();
  const [state, setState] = useState<ChannelState>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, retry] = useState(0);
  const [confirmation, confirm] = useState<"disconnect" | { userId: string }>();
  const [qr, setQr] = useState<Qr>();
  const [verify, setVerify] = useState("");
  const [token, setToken] = useState("");
  const [visible, reveal] = useState(false);
  const [root, setRoot] = useState("");
  const [code, setCode] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const session = useRef<ReturnType<typeof channelSession> | null>(null);
  const scanning = useRef(0);
  const pending = useRef(false);
  useEffect(() => {
    const client = channelSession(channel);
    session.current = client;
    const stop = () => client.close();
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      scanning.current++;
      pending.current = false;
      setQr(undefined);
      setVerify("");
      setBusy(false);
      confirm(undefined);
      setNotice("");
      retry(n => n + 1);
    };
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", restore);
    setError(""); setState(undefined);
    void client.read().then(data => {
      if (client.signal.aborted) return;
      setState(data);
      if ("configured" in data) { setRoot(data.apiRoot); setAdvanced(!!data.apiRoot); }
    }).catch(err => { if (!client.signal.aborted) setError(describeError(err)); });
    return () => {
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("pageshow", restore);
      stop();
    };
  }, [channel, reload]);

  function close() {
    session.current?.close();
    onClose();
  }
  function cancelScan() {
    scanning.current++;
    session.current?.stop();
    setQr(undefined); setVerify(""); setBusy(false);
  }
  async function scan(prior?: Qr) {
    const client = session.current;
    if (!client || busy || client.signal.aborted) return;
    const run = ++scanning.current;
    setBusy(true); setNotice(""); setError("");
    if (!prior) { setQr(undefined); setVerify(""); }
    const current = () => scanning.current === run && !client.signal.aborted;
    try {
      const result = await client.startScan(update => {
        if (current()) { setQr(update); setBusy(false); }
      }, prior, prior ? verify.trim() : undefined);
      if (!result || !current()) return;
      setBusy(true);
      setQr(undefined); setVerify(""); setNotice(result);
      const data = await client.read();
      if (current()) { setState(data); router.refresh(); }
    } catch (err) {
      if (current()) { setError(describeError(err)); setQr(undefined); }
    } finally { if (current()) setBusy(false); }
  }
  async function act(payload: Action | "disconnect") {
    const client = session.current;
    if (!client || client.signal.aborted || busy || pending.current) return;
    pending.current = true;
    setBusy(true); setNotice(""); setError("");
    try {
      const data = await client.submit(payload);
      if (client.signal.aborted) return;
      if (payload === "disconnect" || payload.action === "save") {
        setToken(""); reveal(false);
        if (payload === "disconnect") { setRoot(""); setAdvanced(false); }
      }
      setCode(""); confirm(undefined); setNotice(data.message || "操作已完成。");
      const fresh = data.state ?? await client.read();
      if (!client.signal.aborted) { setState(fresh); router.refresh(); }
    } catch (err) {
      if (!client.signal.aborted) { confirm(undefined); setError(describeError(err)); }
    } finally {
      pending.current = false;
      if (!client.signal.aborted) setBusy(false);
    }
  }

  const tg = state && "configured" in state ? state : null;
  const wx = state && "bound" in state ? state : null;
  const connected = wx?.bound || tg?.configured;
  const verifyNeeded = qr?.status === "need_verifycode" || qr?.status === "verify_code_blocked";
  const parsed = parseTelegramBotTokenInput(token);
  const disconnectLabels = wx
    ? { title: "解绑微信影伴？", body: "移除本机绑定和凭据，停止接收该通道的消息。", yes: "确认解绑" }
    : { title: "断开 Telegram 影伴？", body: "移除本机绑定和凭据，停止接收该通道的消息。", yes: "确认断开" };
  const confirmCopy = confirmation === "disconnect"
    ? disconnectLabels
    : { title: "移除账号授权？", body: "此账号之后需要重新配对。", yes: "移除授权" };
  return <CompanionDialog className="companion-channel" title={channel === "wechat" ? "微信影伴" : "Telegram 影伴"} onClose={close}>
    {!state && !error && <p role="status">正在读取通道状态…</p>}
    {state && <Row name={channelStatus(state)} hint={wx ? "用微信扫码，随时和影伴对话。" : "用配对码关联你的 Telegram 账号。"}>
      {connected && !qr && <Switch checked={state.enabled} disabled={busy} aria-label={state.enabled ? "暂停接收" : "恢复接收"}
        onCheckedChange={enabled => void act({ action: "toggle", enabled })} />}
    </Row>}
    {wx && <>
      {wx.bound && !qr && <Row name="已绑定微信主人" hint={wx.hasContextToken ? "仅允许本人微信号对话。" : "请先在微信里发一句「你好」，建立会话。"}>
        <small>{wx.ownerUserIdMask || "已授权"}</small>
      </Row>}
      {qr ? <div className="wechat-qr">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img width={176} height={176} alt="微信影伴绑定二维码" src={qr.qrDataUrl} />
        <p role="status">{qr.message}</p>
        {verifyNeeded && <div className="model-entry">
          <input type="text" inputMode="numeric" aria-label="微信安全配对数字" {...settingsNoAutofill}
            value={verify} onChange={e => setVerify(e.target.value)} placeholder="输入手机上的配对数字" />
          <Button size="sm" disabled={busy || !verify.trim()} onClick={() => void scan(qr)}>提交</Button>
        </div>}
        <div className="actions">
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void scan()}>刷新二维码</Button>
          <Button variant="ghost" size="sm" onClick={cancelScan}>取消</Button>
        </div>
      </div> : <Button size="sm" variant={wx.bound ? "secondary" : "primary"} disabled={busy} onClick={() => void scan()}>
        {wx.bound ? "重新扫码" : "生成绑定二维码"}
      </Button>}
    </>}
    {tg && <>
      <label className="field" htmlFor="tg-key">Bot Token（向 @BotFather 申请）</label>
      <div className="model-entry">
        <input id="tg-key" type="text" value={token} {...settingsNoAutofill} className={visible ? "" : "m2-secret-masked"}
          placeholder={tg.configured ? "已保存，留空沿用" : "粘贴完整的 Bot Token"} aria-invalid={!!parsed.error}
          onPaste={e => {
            const extracted = parseTelegramBotTokenInput(e.clipboardData.getData("text")).token;
            if (extracted) {
              e.preventDefault();
              setToken(extracted);
            }
          }}
          onChange={e => setToken(parseTelegramBotTokenInput(e.target.value).token ?? e.target.value)} />
        <button type="button" className="icon" aria-label={visible ? "隐藏 Bot Token" : "显示 Bot Token"} onClick={() => reveal(!visible)}>
          {visible ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
      {parsed.error && <p className="warn" role="alert">{parsed.error}</p>}
      <button type="button" className="textbtn" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
        {advanced ? "收起自定义反代地址" : "配置自定义 Telegram 反代地址"}
      </button>
      {advanced && <input type="text" inputMode="url" {...settingsNoAutofill} value={root} onChange={e => setRoot(e.target.value)}
        placeholder="留空使用官方地址" aria-label="Telegram 反代地址" />}
      <div className="actions">
        <Button size="sm" disabled={busy || !!parsed.error || (!token.trim() && !tg.configured)}
          onClick={() => void act({ action: "save", token: parsed.token ?? "", apiRoot: root.trim(), enabled: !tg.configured || tg.enabled })}>
          {tg.configured ? "更新配置" : "保存并启动"}
        </Button>
      </div>
      {tg.configured && <>
        <div className="between"><h4>主人配对审核</h4>
          <button type="button" className="textbtn" disabled={busy} onClick={() => retry(n => n + 1)}><RefreshCw size={14} />刷新列表</button>
        </div>
        {!tg.pendingPairings.length && <small>{tg.allowFrom.length ? "暂无新的配对请求。" : "请给机器人发一条消息，获取 8 位配对码。"}</small>}
        {tg.pendingPairings.map(entry => <Row key={entry.code} name={entry.code}
          hint={(entry.firstName || entry.username || "用户") + " · " + entry.userId}>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ action: "reject_pairing", code: entry.code })}>拒绝</Button>
          <Button size="sm" disabled={busy} onClick={() => void act({ action: "approve_pairing", code: entry.code })}>批准绑定</Button>
        </Row>)}
        <div className="model-entry">
          <input type="text" {...settingsNoAutofill} value={code} maxLength={12} aria-label="Telegram 配对码"
            placeholder="或手动输入 8 位配对码" onChange={e => setCode(e.target.value.toUpperCase())} />
          <Button size="sm" variant="secondary" disabled={busy || !code.trim()}
            onClick={() => void act({ action: "approve_pairing", code: code.trim() })}>批准</Button>
        </div>
        {tg.allowFrom.map(userId => <Row key={userId} name="已授权主人账号" hint={userId}>
          <button type="button" className="icon" disabled={busy} aria-label={"移除授权用户 " + userId}
            onClick={() => confirm({ userId })}><X size={16} /></button>
        </Row>)}
      </>}
    </>}
    {notice && <p className="accent" role="status">{notice}</p>}
    {error && <p role="alert" className="warn">{error} <Button variant="ghost" size="sm" onClick={() => retry(n => n + 1)}>重试</Button></p>}
    {connected && !qr && <div className="actions">
      <Button variant="secondary" size="sm" disabled={busy} onClick={() => void act({ action: "test" })}>发测试消息</Button>
      <Button variant="ghost" size="sm" className="danger" disabled={busy} onClick={() => confirm("disconnect")}>{wx ? "解绑" : "断开"}</Button>
    </div>}
    {confirmation && <Confirm title={confirmCopy.title}
      body={confirmCopy.body}
      yes={confirmCopy.yes} busy={busy}
      onClose={() => { if (!busy) confirm(undefined); }}
      onConfirm={() => void act(confirmation === "disconnect" ? "disconnect" : { action: "remove_allowed", userId: confirmation.userId })} />}
  </CompanionDialog>;
}
