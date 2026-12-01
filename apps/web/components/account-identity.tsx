"use client";

import { useTransition } from "react";
import { LogOut, LoaderCircle } from "lucide-react";
import { Button } from "./ui/button";

/** Single-user remote-session sign-out control. */
export function AccountIdentity() {
  const [isPending, startTransition] = useTransition();
  const logout = () => {
    startTransition(async () => {
      await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
      window.location.href = "/login";
    });
  };

  return (
    <Button variant="ghost" size="sm" onClick={logout} disabled={isPending} aria-label="退出登录" title="退出登录" className="px-2.5 sm:px-4">
      {isPending ? <LoaderCircle size={15} className="animate-spin" aria-hidden /> : <LogOut size={15} aria-hidden />}
      <span className="hidden sm:inline">退出登录</span>
    </Button>
  );
}
