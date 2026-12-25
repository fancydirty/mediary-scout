"use client";

import { useState } from "react";
import { ChevronRight, KeyRound, Laptop, LockKeyhole, LockKeyholeOpen } from "lucide-react";
import { useRouter } from "../../lib/use-router";
import type { remoteBrowsers } from "../../lib/remote-identity";
import { lockBrowser } from "../browser-lock";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";

export type AccessPasswordSubmitResult =
  | { ok: true; passwordSet: boolean; notice: string }
  | { ok: false; error: string };

export async function submitAccessPasswordRequest(input: {
  password?: string;
  clear?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<AccessPasswordSubmitResult> {
  const clear = input.clear === true;
  const fetchFn = input.fetchImpl ?? fetch;
  try {
    const response = await fetchFn("/api/auth/password", {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(clear ? { clear: true } : { password: input.password ?? "" }),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; passwordSet?: boolean };
    if (!response.ok || body.ok !== true || body.passwordSet !== !clear) {
      return {
        ok: false,
        error:
          body.error ??
          (response.status === 401
            ? "请先登录后再修改访问密码。"
            : response.status === 403
              ? "请从本机、局域网或 Tailscale 私网首次设置密码。"
              : response.status === 415
                ? "请求格式无效，请刷新页面后重试。"
                : "操作失败，请重试。"),
      };
    }
    return {
      ok: true,
      passwordSet: body.passwordSet === true,
      notice: clear
        ? "访问密码已清除。公网访问已锁定。"
        : "访问密码已更新，所有公网浏览器都需要重新解锁。",
    };
  } catch {
    return { ok: false, error: "网络连接失败，请重试。" };
  }
}

type Browser = Awaited<ReturnType<typeof remoteBrowsers>>[number];
type PasswordDialogAction = "password" | "clear" | "lock" | Browser;
const lockNote = "只锁住当前浏览器，不影响云端同步和播放器。";
const label = (entry: Browser["entry"]) => entry === "opentunnel" ? "OpenTunnel" : "自建反代";

function passwordDialogCopy(popup: PasswordDialogAction, passwordSet: boolean): { title: string; description: string } {
  if (popup === "lock") {
    return {
      title: "锁定此浏览器？",
      description: lockNote + "下次访问时需重新输入密码。",
    };
  }
  if (popup === "clear") {
    return {
      title: "清除访问密码？",
      description: "所有公网浏览器将被锁定。再次使用公网入口前，需从本机、局域网或 Tailscale 私网重新设密。",
    };
  }
  if (popup === "password") {
    return {
      title: passwordSet ? "重设访问密码" : "设置访问密码",
      description: passwordSet
        ? "所有公网浏览器都将重新上锁。云端同步和播放器密钥不受影响。"
        : "OpenTunnel 与自建反代共用这个密码。局域网和 Tailscale 仍可直接进入。",
    };
  }
  return {
    title: "撤销访问？",
    description: popup.label + " 下次访问时需要重新输入密码。其他浏览器和同步设备不受影响。",
  };
}

export function PasswordForm({ submit, busy, button }: {
  submit: (password: string) => void; busy: boolean; button: string;
}) {
  return <form method="post" className="mt-5 grid gap-3" onSubmit={event => {
    event.preventDefault();
    submit(String(new FormData(event.currentTarget).get("password") ?? ""));
  }}>
    <label htmlFor="access-password-input" className="m2-field-label">实例访问密码</label>
    <input id="access-password-input" name="password" className="m2-input" type="password" autoComplete="new-password"
      minLength={6} required placeholder="至少 6 位" />
    <Button type="submit" disabled={busy}>{busy ? "正在保存…" : button}</Button>
  </form>;
}

export function AccessPasswordCard({ initialPasswordSet, remoteEnabled = false, current, devices = [] }: {
  initialPasswordSet: boolean | "unknown"; remoteEnabled?: boolean;
  current?: { entry: Browser["entry"]; remember: boolean } | null;
  devices?: Browser[] | null;
}) {
  const [popup, setPopup] = useState<"password" | "clear" | "lock" | Browser | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const router = useRouter();
  const passwordSet = initialPasswordSet === true;
  const unknown = initialPasswordSet === "unknown";
  function close() { setError(""); setPopup(null); }
  async function confirm(password?: string) {
    if (!popup || pending) return;
    if (popup === "lock") return lockBrowser();
    setPending(true);
    setError("");
    try {
      if (typeof popup === "object") {
        const res = await fetch("/api/auth/session", {
          method: "DELETE", redirect: "error", headers: { "content-type": "application/json" },
          body: JSON.stringify({ key: popup.key }),
        });
        if (!res.ok || (await res.json()).ok !== true) throw Error();
        setNotice("已撤销该浏览器的访问权限。");
      } else {
        const result = await submitAccessPasswordRequest(popup === "clear" ? { clear: true } : { password: password! });
        if (!result.ok) return setError(result.error);
        if (current) return lockBrowser(true);
        setNotice(result.notice);
      }
      close();
      router.refresh();
    } catch { setError("操作未完成，请重试。"); }
    finally { setPending(false); }
  }
  const copy = popup ? passwordDialogCopy(popup, passwordSet) : null;
  return <section id="access-password" data-testid="access-password-card" className="m2-card m2-form-col m2-access">
    <h2 className="m2-card-title">访问锁</h2>
    {current && <div className="m2-current-browser">
      <div className="m2-access-row">
        <LockKeyholeOpen className="is-live" />
        <div><h3>此浏览器</h3><p>{label(current.entry)} · {current.remember ? "在此浏览器保留 30 天" : "本次访问（最长 8 小时）"}</p></div>
        <Button variant="secondary" size="sm" onClick={() => setPopup("lock")}><LockKeyhole size={15} />锁定此浏览器</Button>
      </div>
      <p className="m2-pref-note">{lockNote}</p>
    </div>}
    <div className="m2-access-row">
      <KeyRound />
      <div><h3>实例访问密码</h3><p>{unknown ? "暂时无法确认密码状态" : passwordSet ? "已设置 · 公网与反代共用" : "尚未设置 · 公网访问保持关闭"}</p></div>
      {unknown ? <Button size="sm" variant="secondary" onClick={() => router.refresh()}>重试</Button> :
        <Button variant={passwordSet ? "secondary" : "primary"} size="sm" onClick={() => setPopup("password")}>{passwordSet ? "重设密码" : "设置密码"}</Button>}
    </div>
    {devices === null ? <p role="alert">无法读取已解锁的浏览器，请刷新重试。</p> : devices.length > 0 && <details className="m2-service-disclosure">
      <summary>{current ? "其他已解锁的浏览器" : "已解锁的浏览器"} · {devices.length}<ChevronRight size={16} aria-hidden /></summary>
      <div className="m2-service-body">
        {devices.map(device => <div className="m2-access-row" key={device.key}>
          <Laptop /><div><h3>{device.label}</h3><p>{label(device.entry)} · {device.origin}</p>
            <p>有效至 <time dateTime={device.expiresAt}>{device.expiresAt.slice(0, 16).replace("T", " ")} UTC</time></p></div>
          <Button variant="ghost" size="sm" onClick={() => setPopup(device)}>撤销访问</Button>
        </div>)}
      </div>
    </details>}
    {passwordSet && (remoteEnabled ? <p className="m2-pref-note mt-3">清除密码前请先关闭 OpenTunnel。</p> :
      <Button variant="ghost" size="sm" className="mt-2 px-0" onClick={() => setPopup("clear")}>清除访问密码<ChevronRight size={14} /></Button>)}
    {notice && <p role="status" className="m2-pref-note">{notice}</p>}
    <Dialog open={!!popup} onOpenChange={open => { if (!open && !pending) close(); }}>
      <DialogContent className="max-w-md overflow-y-auto p-6">
        <DialogTitle className="m2-card-title">{copy?.title}</DialogTitle>
        <DialogDescription className="m2-card-note mt-2">{copy?.description}</DialogDescription>
        {popup === "password" && <PasswordForm busy={pending} submit={confirm} button={passwordSet ? "保存新密码" : "保存密码"} />}
        {error && <p role="alert" className="mt-3 text-sm text-[var(--m2-danger)]">{error}</p>}
        <div className="mt-5 flex justify-end gap-3">
          <Button variant="ghost" disabled={pending} onClick={close}>取消</Button>
          {popup !== "password" && <Button variant={popup === "lock" ? "primary" : "danger"} disabled={pending} onClick={() => void confirm()}>
            {popup === "lock" ? "确认锁定" : popup === "clear" ? "确认清除" : "确认撤销"}
          </Button>}
        </div>
      </DialogContent>
    </Dialog>
  </section>;
}
