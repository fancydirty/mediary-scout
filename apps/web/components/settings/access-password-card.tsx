"use client";

import { useState } from "react";
import { KeyRound, Laptop, LockKeyhole, LockKeyholeOpen } from "lucide-react";
import { CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE } from "../../lib/request-boundary";
import { useRouter } from "../../lib/use-router";
import type { remoteBrowsers } from "../../lib/remote-identity";
import { lockBrowser } from "../browser-lock";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Row, SettingsDialog, State } from "./companion-ui";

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

type PasswordProps = {
  initialPasswordSet: boolean | "unknown"; remoteEnabled?: boolean;
  current?: { entry: Browser["entry"]; remember: boolean } | null;
  devices?: Browser[] | null;
};

function passwordStateBadge(status: boolean | "unknown"): { tone: "warn" | "dim" | undefined; label: string } {
  if (status === "unknown") return { tone: "warn", label: "暂不可用" };
  if (status) return { tone: undefined, label: "已设置" };
  return { tone: "dim", label: "未设置" };
}

function passwordSwitchHint(unknown: boolean, passwordSet: boolean, remoteEnabled: boolean): string | undefined {
  if (unknown) return "暂时无法确认密码状态";
  if (passwordSet && remoteEnabled) return CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE;
  return undefined;
}

export function AccessPasswordCard(props: PasswordProps) {
  const [open, setOpen] = useState(false);
  const badge = passwordStateBadge(props.initialPasswordSet);
  return <>
    <Row id="access-password" openOnHash icon={LockKeyhole} name="访问密码与浏览器" hint="首次设置请使用本机、局域网或 Tailscale" onClick={() => setOpen(true)}>
      <State tone={badge.tone}>{badge.label}</State>
    </Row>
    {open && <SettingsDialog title="访问密码" body="OpenTunnel 与自建反代共用实例访问密码。" onClose={() => setOpen(false)}
      className="service-dialog" footer={<Button onClick={() => setOpen(false)}>完成</Button>}>
      <AccessPasswordPanel {...props} />
    </SettingsDialog>}
  </>;
}

export function AccessPasswordPanel({ initialPasswordSet, remoteEnabled = false, current, devices = [] }: PasswordProps) {
  const [popup, setPopup] = useState<PasswordDialogAction | null>(null);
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
    setNotice("");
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
  const clearBlocked = remoteEnabled || !!current;
  const passwordHint = passwordSwitchHint(unknown, passwordSet, clearBlocked);
  return <>
    <Row name="启用访问密码" hint={passwordHint}>
      {unknown ? <Button size="sm" variant="secondary" onClick={() => router.refresh()}>重试</Button> :
        <Switch aria-label="启用访问密码" checked={passwordSet} disabled={pending || passwordSet && clearBlocked}
          onCheckedChange={() => setPopup(passwordSet ? "clear" : "password")} />}
    </Row>
    {passwordSet && <Row name="重设密码" icon={KeyRound} onClick={() => setPopup("password")} />}
    {current && <Row icon={LockKeyholeOpen} name="此浏览器"
      hint={label(current.entry) + " · " + (current.remember ? "保留 30 天" : "本次登录，最长 8 小时")}>
      <Button variant="secondary" size="sm" onClick={() => setPopup("lock")}>锁定此浏览器</Button>
    </Row>}
    {devices === null ? <p className="notice warn" role="alert">无法读取已登录的浏览器。<button className="textbtn" onClick={() => router.refresh()}>重试</button></p> :
      devices.length > 0 && <>
        <h4 className="mt-4">{current ? "其他已登录浏览器" : "已登录浏览器"} · {devices.length}</h4>
        {devices.map(device => <Row icon={Laptop} key={device.key} name={device.label} hint={<>{label(device.entry)} · {device.origin}<br />
          有效至 <time dateTime={device.expiresAt}>{device.expiresAt.slice(0, 16).replace("T", " ")} UTC</time></>}>
          <Button variant="ghost" size="sm" onClick={() => setPopup(device)}>撤销访问</Button>
        </Row>)}
      </>}
    {notice && <p role="status" className="notice ok">{notice}</p>}
    {copy && <SettingsDialog title={copy.title} body={copy.description} confirm onClose={() => { if (!pending) close(); }}
      footer={<>
        <Button variant="ghost" data-safe disabled={pending} onClick={close}>取消</Button>
        {popup !== "password" && <Button variant={popup === "lock" ? "primary" : "danger"} disabled={pending} onClick={() => void confirm()}>
          {popup === "lock" ? "确认锁定" : popup === "clear" ? "确认清除" : "确认撤销"}
        </Button>}
      </>}>
      {popup === "password" && <PasswordForm busy={pending} submit={confirm} button={passwordSet ? "保存新密码" : "保存密码"} />}
      {error && <p role="alert" className="notice warn">{error}</p>}
    </SettingsDialog>}
  </>;
}
