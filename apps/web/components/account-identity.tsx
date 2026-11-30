"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronDown, KeyRound, LoaderCircle, LogOut, Users } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

/**
 * Topbar account-identity control (multi-user only): who am I + a popover menu to
 * change password, log out, and (owner only) open account management.
 */
export function AccountIdentity({ username, isOwner }: { username: string; isOwner: boolean }) {
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const initial = username.trim().charAt(0).toUpperCase() || "?";
  // Preserve the active workspace (?w) —
  // otherwise opening 账号 settings from a non-primary drive resets the context.
  const w = useSearchParams().get("w");
  const accountHref = (hash: string) =>
    `/settings?tab=account${w ? `&w=${encodeURIComponent(w)}` : ""}${hash}`;

  const logout = () => {
    startTransition(async () => {
      await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
      window.location.href = "/login";
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] pr-2.5 pl-1.5 text-xs font-medium text-[var(--m2-ink)] transition-colors hover:border-[var(--m2-rule-strong)] hover:bg-[var(--m2-paper-2)]"
          aria-label={`当前账号 ${username}`}
        >
          <span
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--m2-accent-soft)] text-[11px] font-semibold text-[var(--m2-accent-text)]"
            aria-hidden
          >
            {initial}
          </span>
          <span className="max-w-[96px] truncate">{username}</span>
          {isOwner ? (
            <span className="rounded-full bg-[var(--m2-accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--m2-accent-text)]">
              站主
            </span>
          ) : null}
          <ChevronDown size={13} aria-hidden className="shrink-0 text-[var(--m2-ink-3)]" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-52 p-1.5">
        <div className="mb-1 flex items-center justify-between gap-2 border-b border-[var(--m2-rule-subtle)] px-2.5 py-2">
          <span className="truncate text-xs font-semibold text-[var(--m2-ink)]">{username}</span>
          {isOwner ? <span className="m2-badge m2-badge-ok px-2 py-0.5 text-[10px]">站主</span> : null}
        </div>
        <div className="flex flex-col gap-0.5">
          <Link
            href={accountHref("#password")}
            onClick={() => setOpen(false)}
            className="flex min-h-9 items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] text-[var(--m2-ink-2)] no-underline transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
          >
            <KeyRound size={14} aria-hidden />
            修改密码
          </Link>
          {isOwner ? (
            <Link
              href={accountHref("#accounts")}
              onClick={() => setOpen(false)}
              className="flex min-h-9 items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] text-[var(--m2-ink-2)] no-underline transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
            >
              <Users size={14} aria-hidden />
              账号管理
            </Link>
          ) : null}
          <button
            type="button"
            onClick={logout}
            disabled={isPending}
            className="flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-xl border-0 bg-transparent px-2.5 py-2 text-left text-[13px] text-[var(--m2-ink-2)] transition-colors hover:bg-[var(--m2-danger-soft)] hover:text-[var(--m2-danger)] disabled:opacity-50"
          >
            {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : <LogOut size={14} aria-hidden />}
            退出登录
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
