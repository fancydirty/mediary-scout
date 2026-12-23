"use client";

import { useEffect, useRef, useState } from "react";
import { Mail } from "lucide-react";
import { Button } from "../ui/button";
import { DialogDescription, DialogTitle } from "../ui/dialog";

export function normalizeCode(raw: string) {
  return raw.normalize("NFKC").replace(/[\s-]/g, "");
}

export function EmailCode({ address, busy, resendAt, onVerify, onResend, onSwap }: {
  address: string; busy: boolean; resendAt: number; onVerify: (code: string) => void;
  onResend: () => void; onSwap?: (() => void) | undefined;
}) {
  const [value, set] = useState("");
  const [now, tick] = useState(() => Date.now());
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const left = Math.max(0, Math.ceil((resendAt - now) / 1000));
  useEffect(() => {
    tick(Date.now());
  }, [resendAt]);
  useEffect(() => {
    if (!busy) { input.current?.focus(); input.current?.select(); }
  }, [busy]);
  useEffect(() => {
    if (!left) return;
    const timer = setTimeout(() => tick(Date.now()), 1000);
    return () => clearTimeout(timer);
  }, [left, now]);
  const update = (raw: string, paste = false) => {
    const digits = normalizeCode(raw);
    if (!/^\d{0,6}$/.test(digits) || paste && digits.length !== 6) { setInvalid(true); return; }
    setInvalid(false);
    set(digits);
  };
  return <form className="m2-sync-verify" onSubmit={e => {
    e.preventDefault();
    if (!busy && value.length === 6 && !invalid) onVerify(value);
  }}>
    <Mail size={32} strokeWidth={1.6} className="mx-auto mb-5 text-accent-text" aria-hidden />
    <DialogTitle>输入邮箱验证码</DialogTitle>
    <DialogDescription>验证码已发送至 <strong>{address}</strong><br />请在 10 分钟内输入。</DialogDescription>
    <div className="m2-sync-otp">
      <input ref={input} value={value} type="text" aria-label="6 位邮箱验证码" inputMode="numeric"
        autoComplete="one-time-code" pattern="[0-9]{6}" enterKeyHint="done" required disabled={busy}
        onPaste={e => { e.preventDefault(); update(e.clipboardData.getData("text"), true); }}
        onChange={e => update(e.currentTarget.value)} />
      {Array.from({ length: 6 }, (_, index) =>
        <span key={index} aria-hidden className={index === Math.min(5, value.length) ? "is-current" : ""}>{value[index]}</span>)}
    </div>
    {invalid && <p role="alert" className="text-danger">请输入完整的 6 位数字。</p>}
    <Button type="submit" disabled={busy || invalid || value.length !== 6} className="w-full">{busy ? "正在验证…" : "验证邮箱"}</Button>
    <div className="m2-sync-actions">
      {onSwap && <button type="button" onClick={onSwap} disabled={busy}>换个邮箱</button>}
      <button type="button" disabled={busy || left > 0} onClick={() => { set(""); onResend(); }}>
        {left > 0 ? left + " 秒后可重发" : "重新发送"}
      </button>
    </div>
  </form>;
}
