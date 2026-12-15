"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Copy, Globe2, LoaderCircle, QrCode } from "lucide-react";
import type { RemoteStatus } from "../../lib/remote-access";
import type { remoteBrowsers } from "../../lib/remote-identity";
import { copyText } from "../../lib/copy-text";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Switch } from "../ui/switch";

type Device = Awaited<ReturnType<typeof remoteBrowsers>>[number];
type State = RemoteStatus & { devices: Device[]; pairing?: { key: string; confirmed: boolean } | null };
type Popup = { type: "enable" | "disable" } | { type: "revoke"; device: Device }
  | { type: "password"; password: string } | { type: "pair"; key: string; url: string; image: string };
const descriptions = {
  off: "出门后也能用浏览器或播放器连接这台主机。",
  starting: "正在准备安全连接，首次开启需要一点时间…",
  online: "已连接",
  reconnecting: "正在重新连接，原地址保留。",
  error: "连接暂不可用，主机会自动重试。请检查主机网络和数据目录。",
};

function CopyControl({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "ok" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(t);
  }, [state]);
  return <Button type="button" variant="secondary" size="sm" aria-label={label}
    onClick={async () => setState(await copyText(value) ? "ok" : "failed")}>
    {state === "ok" ? <Check size={14} /> : <Copy size={14} />}
    {state === "ok" ? "已复制" : state === "failed" ? "复制失败" : label}
  </Button>;
}

function when(date: string) {
  return new Date(date).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

async function request(action?: string, key?: string) {
  const response = await fetch("/api/remote-access", {
    cache: "no-store", redirect: "error",
    ...(action ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, key }) } : {}),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(json.error || "操作未完成，请重试。");
  return json;
}

export function RemoteAccessPanel({ initial, local, passwordSet }: { initial: State; local: boolean; passwordSet: boolean }) {
  const [state, setState] = useState(initial);
  const [popup, setPopup] = useState<Popup | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const router = useRouter();
  const seq = useRef(0);
  const paired = popup?.type === "pair" ? popup : null;
  const urls = useRef(initial.address);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const apply = useCallback((s: State) => {
    setState(s);
    if (urls.current !== s.address) {
      urls.current = s.address;
      router.refresh();
    }
  }, [router]);

  useEffect(() => {
    if (!local || pending) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const cadence = paired || state.phase === "starting" ? 1800 : state.phase === "online" ? 30000 : 6000;
    const update = async () => {
      const id = ++seq.current;
      try {
        const s: State = await request();
        if (!active || seq.current !== id) return;
        if (paired && (!s.enabled || paired.key !== s.pairing?.key || s.pairing.confirmed)) {
          setPopup(null);
          if (s.enabled) setNotice(s.pairing?.key === paired.key && s.pairing.confirmed
            ? "新浏览器已登录。" : "登录码已失效，可以重新生成。");
        }
        apply(s);
        setError("");
      } catch {
        if (active && seq.current === id) setError("暂时无法读取连接状态。");
      } finally {
        if (active && state.enabled && seq.current === id) timer = setTimeout(() => void update(), cadence);
      }
    };
    if (state.enabled) timer = setTimeout(() => void update(), cadence);
    const show = () => { if (!document.hidden) { clearTimeout(timer); void update(); } };
    document.addEventListener("visibilitychange", show);
    return () => { active = false; clearTimeout(timer); document.removeEventListener("visibilitychange", show); };
  }, [apply, local, paired, pending, state.enabled, state.phase]);

  useEffect(() => {
    if (!paired) return;
    const t = setTimeout(() => { setPopup(null); setNotice("登录码已过期，可以重新生成。"); }, 120_000);
    return () => clearTimeout(t);
  }, [paired]);

  async function change(action: "enable" | "disable" | "pair" | "revoke" | "cancel", key?: string) {
    if (pending) return;
    setPending(true);
    setError("");
    setNotice("");
    ++seq.current;
    try {
      const result = await request(action, key);
      if (action === "pair") {
        const QR = await import("qrcode");
        const image = await QR.toDataURL(result.url, { width: 296, margin: 3 });
        setPopup({ type: "pair", key: result.key, url: result.url, image });
      } else {
        const { generated, ...status } = result;
        apply(status);
        setPopup(generated ? { type: "password", password: generated } : null);
        if (generated) router.refresh();
      }
    } catch (e) {
      setPopup(null);
      setError(action === "cancel" ? "未能撤销登录码，原码将在生成两分钟后失效。" :
        e instanceof Error && /[\u4e00-\u9fa5]/.test(e.message) ? e.message : "操作未完成，请检查网络后重试。");
    } finally { setPending(false); }
  }

  function dismiss() {
    if (pending) return;
    if (paired) void change("cancel", paired.key);
    else setPopup(null);
  }

  const online = state.enabled && state.phase === "online" && !!state.address;
  const busy = state.phase === "starting" || state.phase === "reconnecting";
  const heading = popup?.type === "enable" ? "开启远程访问？" : popup?.type === "disable" ? "关闭远程访问？"
    : popup?.type === "password" ? "保存访问密码" : popup?.type === "pair" ? "扫码登录" : "让这个浏览器退出登录？";
  return <section id="remote-access" className="m2-card m2-form-col">
    <div className="flex items-center justify-between gap-5">
      <div className="min-w-0">
        <h2 className="m2-card-title flex items-center gap-2"><Globe2 aria-hidden size={17} className="text-[var(--m2-ink-2)]" />远程访问</h2>
        <div role="status" className="m2-card-note mt-1 flex items-center gap-1.5">
          {busy && <LoaderCircle size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />}
          {online && <span className="size-1.5 shrink-0 rounded-full bg-[var(--m2-accent)]" />}
          {descriptions[state.phase]}
        </div>
      </div>
      {local && <Switch id="remote-access-toggle" aria-label="远程访问" checked={state.enabled} disabled={pending}
        onCheckedChange={enabled => setPopup({ type: enabled ? "enable" : "disable" })} />}
    </div>
    {state.address && <div className="mt-4 flex flex-wrap items-center gap-2">
      <code className="mr-auto min-w-0 basis-64 grow select-all break-all text-[13px] leading-5">{state.address}</code>
      <CopyControl value={state.address} label="复制地址" />
      {local && online && <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => void change("pair")}>
        <QrCode size={15} aria-hidden />扫码登录
      </Button>}
    </div>}
    {state.phase === "error" && local && <Button type="button" className="mt-3" variant="secondary" size="sm" disabled={pending} onClick={() => void change("enable")}>重新连接</Button>}
    {!local && <p className="m2-pref-note">请在家里的局域网管理远程访问。</p>}
    {error && <p className="m2-pref-note mt-3 text-[var(--m2-danger)]" role="alert">{error}</p>}
    {notice && <p className="m2-pref-note mt-3" role="status">{notice}</p>}
    {local && state.devices.length > 0 && <details className="group mt-4">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium">
        已登录的浏览器 · {state.devices.length}<ChevronDown size={14} aria-hidden className="group-open:rotate-180" />
      </summary>
      {state.devices.map(device => <div className="m2-pref-row" key={device.key}>
        <div><span>{device.label}</span><p className="m2-pref-note">{when(device.createdAt)} 登录 · {when(device.expiresAt)} 到期</p></div>
        <Button type="button" variant="ghost" size="sm" onClick={() => setPopup({ type: "revoke", device })} disabled={pending}>退出登录</Button>
      </div>)}
    </details>}
    <Dialog open={!!popup} onOpenChange={open => { if (!open) dismiss(); }}>
      {popup && <DialogContent className="max-h-[90dvh] max-w-[420px] overflow-y-auto p-6">
        <DialogTitle className="m-0 text-lg font-semibold">{heading}</DialogTitle>
        <DialogDescription className="mt-2 text-sm leading-relaxed text-[var(--m2-ink-2)]">
          {popup.type === "enable" && <>主机会通过 OpenTunnel 建立一个公网地址。{passwordSet ? "保留现有访问密码。" : "巡影会生成一个随机访问密码。"}网页需登录，第三方播放器仍使用直连服务密钥。公网播放支持 115、123、光鸭和天翼。</>}
          {popup.type === "disable" && "公网地址将断开，已登录的远程浏览器会退出。下次开启仍用原地址。"}
          {popup.type === "revoke" && <>{popup.device.label} 下次访问时需要重新登录。</>}
          {popup.type === "pair" && "用自己的手机扫码，在浏览器确认登录。仅可使用一次，两分钟后或关闭此窗口时失效。请勿转发。"}
          {popup.type === "password" && "只显示这一次，请存入密码管理器。以后也能在局域网生成扫码登录链接。"}
        </DialogDescription>
        {popup.type === "pair" && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={popup.image} width={216} height={216} alt="远程登录二维码" className="mx-auto mt-5 h-auto max-w-full rounded-lg" />
        )}
        {popup.type === "password" && <code className="mt-5 block select-all break-all rounded-lg bg-[var(--m2-paper-2)] px-3 py-3">{popup.password}</code>}
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          {popup.type === "password" || popup.type === "pair" ? <>
            <CopyControl value={popup.type === "pair" ? popup.url : popup.password} label={popup.type === "pair" ? "复制登录链接" : "复制密码"} />
            <Button type="button" variant="primary" size="sm" disabled={pending} onClick={dismiss}>
              {popup.type === "pair" ? "撤销登录码" : "完成"}
            </Button>
          </> : <>
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setPopup(null)}>取消</Button>
            <Button type="button" size="sm" variant={popup.type === "enable" ? "primary" : "danger"} disabled={pending}
              onClick={() => void change(popup.type, popup.type === "revoke" ? popup.device.key : undefined)}>
              {pending ? "处理中…" : popup.type === "enable" ? "确认开启" : popup.type === "disable" ? "确认关闭" : "确认退出"}
            </Button>
          </>}
        </div>
      </DialogContent>}
    </Dialog>
  </section>;
}
