"use client";

import { useState } from "react";
import { KeyRound, Laptop, LockKeyhole, LockKeyholeOpen } from "lucide-react";
import { CLEAR_PASSWORD_REMOTE_ACTIVE_MESSAGE } from "../../lib/request-boundary";
import { useRouter } from "../../lib/use-router";
import type { remoteBrowsers } from "../../lib/remote-identity";
import { beginBrowserSessionTransition, lockBrowser } from "../browser-lock";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { Row, SettingsDialog, State } from "./companion-ui";

export type AccessPasswordSubmitResult =
  | { ok: true; passwordSet: boolean; notice: string }
  | { ok: false; error: string };

const ACCESS_PASSWORD_TIMEOUT_MS = 15_000;

export async function submitAccessPasswordRequest(input: {
  password?: string;
  currentPassword?: string | undefined;
  requireLanAuth?: boolean;
  clear?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<AccessPasswordSubmitResult> {
  const clear = input.clear === true;
  const change = input.requireLanAuth !== undefined ? { requireLanAuth: input.requireLanAuth }
    : clear ? { clear: true } : { password: input.password ?? "" };
  const fetchFn = input.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? ACCESS_PASSWORD_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn("/api/auth/password", {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...change, currentPassword: input.currentPassword }),
      signal: controller.signal,
    });
    const body = await Promise.race([
      response.json().catch(() => ({})) as Promise<{ ok?: boolean; error?: string; passwordSet?: boolean }>,
      new Promise<never>((_, reject) => {
        if (controller.signal.aborted) {
          reject(controller.signal.reason ?? new Error("aborted"));
          return;
        }
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason ?? new Error("aborted")), { once: true });
      }),
    ]);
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
      notice: input.requireLanAuth !== undefined
        ? (input.requireLanAuth ? "局域网访问已启用密码。" : "局域网已恢复免密访问。")
        : (clear ? "访问密码已清除。公网访问已锁定。" : "访问密码已更新。"),
    };
  } catch {
    return { ok: false, error: "网络连接失败，请重试。" };
  } finally {
    clearTimeout(timer);
  }
}

type Browser = Awaited<ReturnType<typeof remoteBrowsers>>[number];
type PasswordDialogAction = "password" | "clear" | "lock" | "enableLan" | "disableLan" | Browser;
const label = (entry: Browser["entry"]) => entry === "lan" ? "局域网" : entry === "opentunnel" ? "OpenTunnel" : "自建反代";

function passwordDialogCopy(popup: PasswordDialogAction, passwordSet: boolean, keepCurrent: boolean): { title: string; description: string } {
  if (popup === "enableLan") return { title: "开启局域网访问密码？", description: "本机和局域网浏览器需使用实例访问密码。内置 Tailscale 仍可直接进入。" };
  if (popup === "disableLan") return { title: "恢复局域网免密访问？", description: "局域网内能连接主机的设备将可直接管理影院。" };
  if (popup === "lock") {
    return {
      title: "锁定此浏览器？",
      description: "锁定后，当前浏览器下次访问需重新输入密码。",
    };
  }
  if (popup === "clear") {
    return {
      title: "清除访问密码？",
      description: "局域网将恢复免密访问，所有公网浏览器将被锁定。",
    };
  }
  if (popup === "password") {
    return {
      title: passwordSet ? "重设访问密码" : "设置访问密码",
      description: !passwordSet ? "局域网验证、OpenTunnel 与自建反代共用这个密码。"
        : keepCurrent ? "此浏览器将保持登录，其他浏览器需用新密码解锁。" : "所有已登录浏览器都需用新密码解锁。",
    };
  }
  return {
    title: "撤销访问？",
    description: popup.label + " 下次访问时需要重新输入密码。",
  };
}

export function PasswordForm({ submit, busy, button, current = false, newPassword = true, danger = false }: {
  submit: (password: string, currentPassword?: string) => void; busy: boolean; button: string;
  current?: boolean; newPassword?: boolean; danger?: boolean;
}) {
  return <form method="post" className="mt-5 grid gap-3" onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    submit(String(data.get("password") ?? ""), current ? String(data.get("currentPassword") ?? "") : undefined);
  }}>
    {current && <>
      <label htmlFor="access-password-current" className="m2-field-label">当前访问密码</label>
      <input id="access-password-current" name="currentPassword" className="m2-input" type="password" autoComplete="current-password" required />
    </>}
    {newPassword && <>
      <label htmlFor="access-password-input" className="m2-field-label">{current ? "新访问密码" : "实例访问密码"}</label>
      <input id="access-password-input" name="password" className="m2-input" type="password" autoComplete="new-password"
        minLength={6} required placeholder="至少 6 位" />
    </>}
    <Button type="submit" variant={danger ? "danger" : "primary"} disabled={busy}>{busy ? "正在保存…" : button}</Button>
  </form>;
}

type PasswordProps = {
  initialPasswordSet: boolean | "unknown"; remoteEnabled?: boolean;
  requireLanAuth?: boolean; lanAuthForced?: boolean;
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
    {open && <SettingsDialog title="访问密码" body="局域网验证、OpenTunnel 与自建反代共用实例访问密码。" onClose={() => setOpen(false)}
      className="service-dialog" footer={<Button onClick={() => setOpen(false)}>完成</Button>}>
      <AccessPasswordPanel {...props} />
    </SettingsDialog>}
  </>;
}

export function AccessPasswordPanel({ initialPasswordSet, remoteEnabled = false, current, devices = [],
  requireLanAuth = false, lanAuthForced = false }: PasswordProps) {
  const [popup, setPopup] = useState<PasswordDialogAction | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const router = useRouter();
  const passwordSet = initialPasswordSet === true;
  const unknown = initialPasswordSet === "unknown";
  function close() { setError(""); setPopup(null); }
  async function confirm(password?: string, currentPassword?: string) {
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
        const transition = beginBrowserSessionTransition();
        try {
          const change = popup === "clear" ? { clear: true } : popup === "password"
            ? { password: password! } : { requireLanAuth: popup === "enableLan" };
          const result = await submitAccessPasswordRequest({ ...change, currentPassword });
          if (!result.ok) {
            transition.abort();
            return setError(result.error);
          }
          if (popup === "password" && current && current.entry !== "lan") {
            transition.abort();
            return lockBrowser(true);
          }
          transition.commit();
          setNotice(result.notice);
        } catch (err) {
          transition.abort();
          throw err;
        }
      }
      close();
      router.refresh();
    } catch { setError("操作未完成，请重试。"); }
    finally { setPending(false); }
  }
  const copy = popup ? passwordDialogCopy(popup, passwordSet, current?.entry === "lan") : null;
  const clearBlocked = remoteEnabled || (!!current && current.entry !== "lan");
  const passwordHint = passwordSwitchHint(unknown, passwordSet, clearBlocked);
  return <>
    <Row name="启用访问密码" hint={passwordHint}>
      {unknown ? <Button size="sm" variant="secondary" onClick={() => router.refresh()}>重试</Button> :
        <Switch aria-label="启用访问密码" checked={passwordSet} disabled={pending || passwordSet && clearBlocked}
          onCheckedChange={() => setPopup(passwordSet ? "clear" : "password")} />}
    </Row>
    {passwordSet && <Row name="重设密码" icon={KeyRound} onClick={() => setPopup("password")} />}
    {passwordSet && <Row name="局域网访问也需要密码" hint={lanAuthForced ? "已由环境变量强制开启" : undefined}>
      <Switch aria-label="局域网访问也需要密码" checked={requireLanAuth} disabled={pending || lanAuthForced}
        onCheckedChange={checked => setPopup(checked ? "enableLan" : "disableLan")} />
    </Row>}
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
        {(popup === "lock" || typeof popup === "object") && <Button variant={popup === "lock" ? "primary" : "danger"} disabled={pending} onClick={() => void confirm()}>
          {popup === "lock" ? "确认锁定" : "确认撤销"}
        </Button>}
      </>}>
      {popup === "password" && <PasswordForm busy={pending} submit={confirm} current={passwordSet} button={passwordSet ? "保存新密码" : "保存密码"} />}
      {(popup === "clear" || popup === "enableLan" || popup === "disableLan") &&
        <PasswordForm busy={pending} submit={confirm} current newPassword={false} danger={popup !== "enableLan"}
          button={popup === "clear" ? "确认清除" : popup === "enableLan" ? "确认开启" : "确认关闭"} />}
      {error && <p role="alert" className="notice warn">{error}</p>}
    </SettingsDialog>}
  </>;
}
