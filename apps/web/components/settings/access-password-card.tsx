"use client";

import { useState, useTransition } from "react";
import { KeyRound, LoaderCircle, Shield, ShieldCheck } from "lucide-react";
import { Button } from "../ui/button";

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
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(clear ? { clear: true } : { password: input.password ?? "" }),
    });
    const body = (await response.json().catch(() => ({}))) as { error?: string; passwordSet?: boolean };
    if (!response.ok) {
      return {
        ok: false,
        error:
          body.error ??
          (response.status === 401
            ? "请先登录后再修改访问密码。"
            : response.status === 403
              ? "此操作仅允许同源请求，并且首次设置只能在局域网完成。"
              : response.status === 415
                ? "请求格式无效，请刷新页面后重试。"
                : "操作失败，请重试。"),
      };
    }
    return {
      ok: true,
      passwordSet: body.passwordSet === true,
      notice: clear
        ? "访问密码已清除；局域网继续免密，从外网访问需先回局域网重新设置密码。"
        : "访问密码已更新；所有外网登录会话已重置，外网设备需使用新密码重新登录。",
    };
  } catch {
    return { ok: false, error: "网络连接失败，请重试。" };
  }
}

export function AccessPasswordCard({ initialPasswordSet, remoteEnabled = false }: { initialPasswordSet: boolean; remoteEnabled?: boolean }) {
  const [passwordSet, setPasswordSet] = useState(initialPasswordSet);
  const [password, setPassword] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const save = (clear = false) => {
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await submitAccessPasswordRequest(clear ? { clear: true } : { password });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setPasswordSet(result.passwordSet);
      setPassword("");
      setConfirmClear(false);
      setNotice(result.notice);
    });
  };

  return (
    <section id="access-password" data-testid="access-password-card" className="m2-card m2-form-col">
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] text-[var(--m2-accent-text)]">
          <KeyRound size={18} aria-hidden />
        </span>
        <div className="min-w-0">
          <h2 className="m2-card-title">访问密码</h2>
          <p className="m2-card-note mt-1">局域网内免登录。外网可用访问密码登录，开启远程访问后也可在家里扫码登录。</p>
        </div>
      </div>

      <div className="mt-6 flex flex-col gap-4">
        <div className="flex items-center gap-2 text-xs text-[var(--m2-ink-2)]">
          {passwordSet ? (
            <ShieldCheck size={15} className="text-[var(--m2-accent-text)]" aria-hidden />
          ) : (
            <Shield size={15} className="text-[var(--m2-ink-3)]" aria-hidden />
          )}
          <span>{passwordSet ? "已启用外网访问密码" : "当前未设置访问密码"}</span>
        </div>
        {!confirmClear ? (
          <form className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end" onSubmit={(event) => { event.preventDefault(); save(); }}>
            <div className="min-w-0 flex-1">
              <label htmlFor="access-password-input" className="m2-field-label">{passwordSet ? "新密码" : "访问密码"}</label>
              <input id="access-password-input" className="m2-input h-11 w-full" type="password" autoComplete="new-password" minLength={6} value={password} onChange={(event) => setPassword(event.target.value)} placeholder="至少 6 位" required />
            </div>
            <Button type="submit" variant="primary" size="md" disabled={pending || password.length < 6} className="w-full sm:w-auto">
              {pending ? <LoaderCircle size={15} className="animate-spin" aria-hidden /> : null}{passwordSet ? "修改密码" : "设置访问密码"}
            </Button>
          </form>
        ) : (
          <div className="rounded-2xl border border-[var(--m2-danger)]/45 bg-[var(--m2-paper-2)] p-4">
            <p className="m-0 text-sm font-semibold text-[var(--m2-danger)]">确定清除访问密码？</p>
            <p className="mt-1 mb-4 text-xs leading-relaxed text-[var(--m2-ink-2)]">清除后所有现有外网会话将失效，且外网在重新设密前会被拦截（局域网始终免密）。</p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                variant="danger"
                className="bg-[var(--m2-danger)] text-[var(--m2-paper)] border-[var(--m2-danger)] hover:bg-[var(--m2-danger)] hover:opacity-90"
                disabled={pending}
                onClick={() => save(true)}
              >
                {pending ? "正在清除…" : "确认清除密码"}
              </Button>
              <Button variant="secondary" disabled={pending} onClick={() => setConfirmClear(false)}>取消</Button>
            </div>
          </div>
        )}
        {passwordSet && !confirmClear ? (
          <div className="border-t border-[var(--m2-rule-subtle)] pt-4">
            {remoteEnabled ? <p className="m2-pref-note">如需清除密码，请先在「播放」中关闭远程访问。</p> : (
              <Button variant="secondary" size="sm" onClick={() => { setError(null); setNotice(null); setConfirmClear(true); }}>
                清除密码
              </Button>
            )}
          </div>
        ) : null}
        {error ? <p role="alert" className="m-0 rounded-xl border border-[var(--m2-danger)]/35 bg-[var(--m2-danger-soft)] px-3 py-2 text-sm text-[var(--m2-danger)]">{error}</p> : null}
        {notice ? <p role="status" className="m-0 text-sm text-[var(--m2-accent-text)]">{notice}</p> : null}
      </div>
    </section>
  );
}
