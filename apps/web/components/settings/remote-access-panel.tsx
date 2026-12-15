"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, Copy, Globe2, LoaderCircle, Network, QrCode } from "lucide-react";
import type { TailnetStatus } from "../../lib/tailnet-access";
import type { RemoteStatus } from "../../lib/remote-access";
import type { remoteBrowsers } from "../../lib/remote-identity";
import { copyText } from "../../lib/copy-text";
import { useRouter } from "../../lib/use-router";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Switch } from "../ui/switch";

type Device = Awaited<ReturnType<typeof remoteBrowsers>>[number];
type State = Omit<RemoteStatus, "phase" | "address" | "lan"> & {
  phase: TailnetStatus["phase"];
  address?: string | null | undefined;
  authUrl?: string;
  canHttps?: boolean;
  https?: boolean;
  lastPath?: TailnetStatus["lastPath"];
  devices: Device[];
  pairing?: { key: string; confirmed: boolean } | null;
};
type Popup =
  | { type: "enable" | "disable" | "https" | "private-ip" }
  | { type: "revoke"; device: Device }
  | { type: "password"; password: string }
  | { type: "pair"; key: string; url: string; image: string };
const descriptions = {
  off: "出门后也能用浏览器或播放器连接这台主机。",
  starting: "正在准备安全连接，首次开启需要一点时间…",
  online: "已连接",
  reconnecting: "正在重新连接，原地址保留。",
  error: "连接暂不可用，主机会自动重试。请检查主机网络和数据目录。",
};

const privateDescriptions = {
  off: "在外面用 Tailscale 连接家里的影院，设备直连时支持六盘。",
  starting: "正在连接 Tailscale…",
  login: "请在 Tailscale 确认将这台主机加入私网。",
  approval: "设备已登记，等待私网管理员批准。",
  online: "已连接",
  reconnecting: "正在重新连接私网…",
  "needs-https": "HTTPS 暂不可用，可切回加密私网 IP。",
  error: "连接暂不可用，主机会自动重试。",
};
const paths = {
  direct: "设备直连",
  "peer-relay": "私网设备中继",
  "private-derp": "自建中继",
  derp: "公共中继 · 仅四盘直连",
  unknown: "连接路径待确认 · 仅四盘直连",
};

function CopyControl({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "ok" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      aria-label={label}
      onClick={async () => setState((await copyText(value)) ? "ok" : "failed")}
    >
      {state === "ok" ? <Check size={14} /> : <Copy size={14} />}
      {state === "ok" ? "已复制" : state === "failed" ? "复制失败" : label}
    </Button>
  );
}

function when(date: string) {
  return new Date(date).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function request(privateEntry: boolean, action?: string, key?: string) {
  const response = await fetch(privateEntry ? "/api/tailnet" : "/api/remote-access", {
    cache: "no-store",
    redirect: "error",
    ...(action
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, key }) }
      : {}),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(json.error || "操作未完成，请重试。");
  return json;
}

export function RemoteAccessPanel({
  initial,
  local,
  passwordSet,
  kind = "opentunnel",
}: {
  initial: State;
  local: boolean;
  passwordSet: boolean;
  kind?: "tailscale" | "opentunnel";
}) {
  const privateEntry = kind === "tailscale";
  const name = privateEntry ? "Tailscale 私网" : "远程访问";
  const id = privateEntry ? "tailnet" : "remote-access";
  const Icon = privateEntry ? Network : Globe2;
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
  const apply = useCallback(
    (s: State) => {
      setState(s);
      if (urls.current !== s.address) {
        urls.current = s.address;
        router.refresh();
      }
    },
    [router],
  );

  useEffect(() => {
    if (pending || (!local && !privateEntry)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const cadence =
      paired || state.phase === "starting" || state.phase === "login" || state.phase === "approval"
        ? 1600
        : state.phase === "online" && !privateEntry
          ? 30000
          : 6000;
    const update = async () => {
      const id = ++seq.current;
      try {
        if (document.hidden) return;
        if (!local) {
          const response = await fetch("/api/playback/connection", { cache: "no-store", redirect: "error" });
          if (!response.ok) throw new Error("connection");
          const { path } = await response.json();
          if (!active || seq.current !== id) return;
          if (path !== state.lastPath) {
            setState((previous) => ({ ...previous, lastPath: path }));
            router.refresh();
          }
          setError("");
          return;
        }
        const s: State = await request(privateEntry);
        if (!active || seq.current !== id) return;
        if (paired && (!s.enabled || paired.key !== s.pairing?.key || s.pairing.confirmed)) {
          setPopup(null);
          if (s.enabled)
            setNotice(
              s.pairing?.key === paired.key && s.pairing.confirmed
                ? "新浏览器已登录。"
                : "登录码已失效，可以重新生成。",
            );
        }
        apply(s);
        setError("");
      } catch {
        if (active && seq.current === id) setError("暂时无法读取连接状态。");
      } finally {
        if (active && state.enabled && seq.current === id) timer = setTimeout(() => void update(), cadence);
      }
    };
    if (state.enabled)
      timer = setTimeout(() => void update(), state.phase === "login" && !state.authUrl ? 0 : cadence);
    const show = () => {
      if (!document.hidden) {
        clearTimeout(timer);
        void update();
      }
    };
    document.addEventListener("visibilitychange", show);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", show);
    };
  }, [
    apply,
    local,
    paired,
    pending,
    privateEntry,
    router,
    state.enabled,
    state.phase,
    state.lastPath,
    state.authUrl,
  ]);

  useEffect(() => {
    if (!paired) return;
    const t = setTimeout(() => {
      setPopup(null);
      setNotice("登录码已过期，可以重新生成。");
    }, 120_000);
    return () => clearTimeout(t);
  }, [paired]);

  async function change(
    action: "enable" | "disable" | "pair" | "revoke" | "cancel" | "https" | "private-ip",
    key?: string,
  ) {
    if (pending) return;
    setPending(true);
    setError("");
    setNotice("");
    ++seq.current;
    try {
      const result = await request(privateEntry, action, key);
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
      setError(
        action === "cancel"
          ? "未能撤销登录码，原码将在生成两分钟后失效。"
          : e instanceof Error && /[\u4e00-\u9fa5]/.test(e.message)
            ? e.message
            : "操作未完成，请检查网络后重试。",
      );
    } finally {
      setPending(false);
    }
  }

  function dismiss() {
    if (pending) return;
    if (paired) void change("cancel", paired.key);
    else setPopup(null);
  }

  const online = state.enabled && state.phase === "online" && !!state.address;
  const busy = state.phase === "starting" || state.phase === "reconnecting";
  const heading =
    popup?.type === "enable"
      ? privateEntry
        ? "连接 Tailscale？"
        : "开启远程访问？"
      : popup?.type === "disable"
        ? privateEntry
          ? "断开 Tailscale？"
          : "关闭远程访问？"
        : popup?.type === "https"
          ? "使用 HTTPS 域名？"
          : popup?.type === "private-ip"
            ? "使用私网 IP？"
            : popup?.type === "password"
              ? "保存访问密码"
              : popup?.type === "pair"
                ? "扫码登录"
                : "让这个浏览器退出登录？";
  const connection = privateEntry
    ? privateDescriptions[state.phase]
    : descriptions[state.phase as RemoteStatus["phase"]];
  return (
    <section id={id} className="m2-card m2-form-col">
      <div className="flex items-center justify-between gap-5">
        <div className="min-w-0">
          <h2 className="m2-card-title flex items-center gap-2">
            <Icon aria-hidden size={17} className="text-[var(--m2-ink-2)]" />
            {name}
          </h2>
          <div role="status" className="m2-card-note mt-1 flex items-center gap-1.5">
            {busy && (
              <LoaderCircle size={14} aria-hidden className="shrink-0 animate-spin motion-reduce:animate-none" />
            )}
            {online && <span className="size-1.5 shrink-0 rounded-full bg-[var(--m2-accent)]" />}
            <span>
              {connection}
              {privateEntry &&
                online &&
                state.lastPath &&
                " · " + (local ? "最近连接为" : "") + paths[state.lastPath]}
            </span>
          </div>
        </div>
        {local && (
          <Switch
            id={id + "-toggle"}
            aria-label={name}
            checked={state.enabled}
            disabled={pending}
            onCheckedChange={(enabled) => setPopup({ type: enabled ? "enable" : "disable" })}
          />
        )}
      </div>
      {privateEntry && local && state.phase === "login" && state.authUrl && (
        <a
          className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-[var(--m2-accent)] hover:underline"
          href={state.authUrl}
          target="_blank"
          rel="noreferrer"
        >
          前往 Tailscale 授权
          <ArrowUpRight size={15} aria-hidden />
        </a>
      )}
      {privateEntry && local && state.phase === "approval" && (
        <a
          className="m2-pref-note mt-3 inline-block underline"
          href="https://login.tailscale.com/admin/machines"
          rel="noreferrer"
          target="_blank"
        >
          查看设备审批
        </a>
      )}
      {state.address && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <code className="mr-auto min-w-0 basis-64 grow select-all break-all text-[13px] leading-5">
            {state.address}
          </code>
          <CopyControl value={state.address} label="复制地址" />
          {local && online && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => void change("pair")}
            >
              <QrCode size={15} aria-hidden />
              扫码登录
            </Button>
          )}
        </div>
      )}
      {state.phase === "error" && local && (
        <Button
          type="button"
          className="mt-3"
          variant="secondary"
          size="sm"
          disabled={pending}
          onClick={() => void change("enable")}
        >
          重新连接
        </Button>
      )}
      {privateEntry && local && state.phase === "error" && state.https && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="ml-2 mt-3"
          onClick={() => setPopup({ type: "private-ip" })}
        >
          切回私网 IP
        </Button>
      )}
      {privateEntry && local && (online || state.phase === "needs-https") && (
        <details className="group mt-3 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 font-medium [&::-webkit-details-marker]:hidden">
            连接说明
            <ChevronDown size={14} aria-hidden className="group-open:rotate-180" />
          </summary>
          <p className="mt-2">
            在手机、电脑或电视上连接同一 Tailscale 网络。设备直连或经私有中继时可播放六盘，公共中继只提供
            115、123、光鸭和天翼直连。
          </p>
          {state.https ? (
            <Button
              type="button"
              className="mt-2"
              variant="secondary"
              size="sm"
              onClick={() => setPopup({ type: "private-ip" })}
            >
              切回私网 IP
            </Button>
          ) : state.canHttps ? (
            <Button
              type="button"
              className="mt-2"
              variant="secondary"
              size="sm"
              onClick={() => setPopup({ type: "https" })}
            >
              使用 HTTPS 域名
            </Button>
          ) : (
            <p className="mt-2">
              私网 IP 通过 WireGuard 加密。如需 HTTPS 域名，可在{" "}
              <a
                className="underline"
                target="_blank"
                rel="noreferrer"
                href="https://login.tailscale.com/admin/dns"
              >
                Tailscale 管理台
              </a>
              允许 HTTPS 后再启用。
            </p>
          )}
        </details>
      )}
      {!local && !privateEntry && <p className="m2-pref-note">请在家里的局域网管理远程访问。</p>}
      {error && (
        <p className="m2-pref-note mt-3 text-[var(--m2-danger)]" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="m2-pref-note mt-3" role="status">
          {notice}
        </p>
      )}
      {local && state.devices.length > 0 && (
        <details className="group mt-4">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium">
            已登录的浏览器 · {state.devices.length}
            <ChevronDown size={14} aria-hidden className="group-open:rotate-180" />
          </summary>
          {state.devices.map((device) => (
            <div className="m2-pref-row" key={device.key}>
              <div>
                <span>{device.label}</span>
                <p className="m2-pref-note">
                  {when(device.createdAt)} 登录 · {when(device.expiresAt)} 到期
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setPopup({ type: "revoke", device })}
                disabled={pending}
              >
                退出登录
              </Button>
            </div>
          ))}
        </details>
      )}
      <Dialog
        open={!!popup}
        onOpenChange={(open) => {
          if (!open) dismiss();
        }}
      >
        {popup && (
          <DialogContent className="max-h-[90dvh] max-w-[420px] overflow-y-auto p-6">
            <DialogTitle className="m-0 text-lg font-semibold">{heading}</DialogTitle>
            <DialogDescription className="mt-2 text-sm leading-relaxed text-[var(--m2-ink-2)]">
              {popup.type === "enable" && privateEntry && (
                <>
                  巡影将作为独立设备加入你的 Tailscale
                  私网。观看设备也需连接这个私网，第三方播放器继续用直连服务密钥。
                  {passwordSet ? "保留现有访问密码。" : "巡影会生成一个随机访问密码。"}
                </>
              )}
              {popup.type === "enable" && !privateEntry && (
                <>
                  主机会通过 OpenTunnel 建立一个公网地址。
                  {passwordSet ? "保留现有访问密码。" : "巡影会生成一个随机访问密码。"}
                  网页需登录，第三方播放器仍使用直连服务密钥。公网播放支持 115、123、光鸭和天翼。
                </>
              )}
              {popup.type === "disable" &&
                (privateEntry
                  ? "私网连接会立即断开，对应的浏览器将退出登录。设备身份保存在本机，再次开启可复用。"
                  : "公网地址将断开，已登录的远程浏览器会退出。下次开启仍用原地址。")}
              {popup.type === "https" &&
                "签发证书后，设备域名会永久出现在公开的证书透明度日志中。服务仍仅能从私网访问。切换后请更新播放器地址并重新登录。"}
              {popup.type === "private-ip" &&
                "私网 IP 通过 WireGuard 加密。切换后请更新播放器地址并重新登录，已签发证书的公开记录会保留。"}
              {popup.type === "revoke" && <>{popup.device.label} 下次访问时需要重新登录。</>}
              {popup.type === "pair" &&
                "用自己的手机扫码，在浏览器确认登录。仅可使用一次，两分钟后或关闭此窗口时失效。请勿转发。"}
              {popup.type === "password" && "只显示这一次，请存入密码管理器。以后也能在局域网生成扫码登录链接。"}
            </DialogDescription>
            {popup.type === "pair" && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={popup.image}
                width={216}
                height={216}
                alt="远程登录二维码"
                className="mx-auto mt-5 h-auto max-w-full rounded-lg"
              />
            )}
            {popup.type === "password" && (
              <code className="mt-5 block select-all break-all rounded-lg bg-[var(--m2-paper-2)] px-3 py-3">
                {popup.password}
              </code>
            )}
            <div className="mt-6 flex flex-wrap justify-end gap-2">
              {popup.type === "password" || popup.type === "pair" ? (
                <>
                  <CopyControl
                    value={popup.type === "pair" ? popup.url : popup.password}
                    label={popup.type === "pair" ? "复制登录链接" : "复制密码"}
                  />
                  <Button type="button" variant="primary" size="sm" disabled={pending} onClick={dismiss}>
                    {popup.type === "pair" ? "撤销登录码" : "完成"}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => setPopup(null)}
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={popup.type === "disable" || popup.type === "revoke" ? "danger" : "primary"}
                    disabled={pending}
                    onClick={() => void change(popup.type, popup.type === "revoke" ? popup.device.key : undefined)}
                  >
                    {pending
                      ? "处理中…"
                      : popup.type === "enable"
                        ? "确认开启"
                        : popup.type === "disable"
                          ? "确认关闭"
                          : popup.type === "revoke"
                            ? "确认退出"
                            : "确认切换"}
                  </Button>
                </>
              )}
            </div>
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
