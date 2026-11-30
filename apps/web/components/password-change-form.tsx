"use client";

import { useState, useTransition } from "react";
import { LoaderCircle } from "lucide-react";
import { changePasswordAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

/** Self-service password change. On success all sessions are revoked server-side,
 *  so we send the user back to /login to sign in with the new password. */
export function PasswordChangeForm() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [isPending, startTransition] = useTransition();

  const submit = () => {
    setError(null);
    startTransition(async () => {
      const r = await runAction(
        () => changePasswordAction(current, next),
        (msg) => setError(msg),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.ok) {
        setDone(true);
        setTimeout(() => {
          window.location.href = "/login";
        }, 1200);
        return;
      }
      setError(res.error ?? "修改失败，请重试。");
    });
  };

  if (done) {
    return (
      <p className="m-0 text-sm font-medium text-[var(--m2-accent-text)]">
        已修改，正在跳转到登录页，请用新密码登录…
      </p>
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="max-w-[360px] space-y-3.5"
    >
      <div>
        <label className="m2-field-label" htmlFor="settings-current-password">
          当前密码
        </label>
        <input
          id="settings-current-password"
          type="password"
          className="m2-input"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          placeholder="输入当前密码"
          aria-label="当前密码"
          autoComplete="current-password"
        />
      </div>
      <div>
        <label className="m2-field-label" htmlFor="settings-new-password">
          新密码
        </label>
        <input
          id="settings-new-password"
          type="password"
          className="m2-input"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          placeholder="新密码（至少 6 位）"
          aria-label="新密码"
          autoComplete="new-password"
        />
      </div>
      {error ? (
        <p className="m-0 text-xs leading-relaxed text-[var(--m2-danger)]" role="alert">
          {error}
        </p>
      ) : null}
      <Button type="submit" variant="primary" size="sm" className="h-10 px-5" disabled={isPending}>
        {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : null}
        {isPending ? "保存中…" : "修改密码"}
      </Button>
    </form>
  );
}
