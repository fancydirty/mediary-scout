"use client";

import { useState, type FormEvent } from "react";
import type { ServiceInput } from "../lib/connector-registry";
import { settingsNoAutofill } from "../lib/settings-inputs";
import { Button } from "./ui/button";

/** Authentication is explicit: never try an account password against other service types. */
export function PanSouForm({ pending, onConnect, address, onCancel }: {
  pending: boolean;
  onConnect: (input: ServiceInput) => void;
  address?: string;
  onCancel?: () => void;
}) {
  const [auth, setAuth] = useState(address ? "account" : "none");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const read = (name: string) => String(fields.get(name) ?? "");
    const url = read("address").trim();
    onConnect({
      driver: "pansou",
      baseUrl: url.includes("://") ? url : "https://" + url,
      ...(auth === "token" ? { bearerToken: read("key").trim() } : {}),
      ...(auth === "account" ? { panSouAccount: { username: read("username").trim(), password: read("password") } } : {}),
    });
  }
  return (
    <form onSubmit={submit} aria-label="连接 PanSou">
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[1fr_auto]">
          <label className="min-w-0">
            <span className="m2-field-label">PanSou 服务地址</span>
            <input className="m2-input w-full" placeholder="https://example.com" inputMode="url" name="address"
              required maxLength={2048} defaultValue={address} readOnly={!!address} {...settingsNoAutofill} />
          </label>
          <label className="min-w-0">
            <span className="m2-field-label">登录方式</span>
            <select className="m2-select" value={auth} onChange={event => setAuth(event.target.value)}>
              {!address && <option value="none">无需登录</option>}
              <option value="account">账号密码</option>
              <option value="token">访问密钥</option>
            </select>
          </label>
        </div>
        {auth === "account" ? (
          <div key="account" className="grid gap-3 sm:grid-cols-2">
            <label><span className="m2-field-label">PanSou 账号</span>
              <input className="m2-input w-full" name="username" maxLength={256} required {...settingsNoAutofill} /></label>
            <label><span className="m2-field-label">PanSou 密码</span>
              <input className="m2-input w-full m2-secret-masked" name="password" type="text" required maxLength={1024} {...settingsNoAutofill} /></label>
          </div>
        ) : auth === "token" && (
          <label key="token" className="block"><span className="m2-field-label">PanSou 访问密钥</span>
            <input className="m2-input w-full m2-secret-masked" type="text" name="key" required maxLength={2048} {...settingsNoAutofill} /></label>
        )}
        <p className="m2-pref-note">填写巡影主机能访问的服务根地址。登录信息仅保存在这台主机。</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" type="submit">{pending ? "连接中…" : address ? "更新登录" : "连接 PanSou"}</Button>
          {onCancel && <Button size="sm" variant="ghost" onClick={onCancel}>取消</Button>}
        </div>
      </fieldset>
    </form>
  );
}
