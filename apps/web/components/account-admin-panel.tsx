"use client";

import { useState, useTransition } from "react";
import { LoaderCircle } from "lucide-react";
import { resetUserPasswordAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

interface ManagedAccount {
  id: string;
  username: string;
  isOwner: boolean;
  createdAt: string;
  driveCount: number;
}

/** Owner-only account list with per-user password reset. The owner check is also
 *  enforced server-side in resetUserPasswordAction — this UI is convenience, not the
 *  gate. Resetting never touches the user's drives or library. */
export function AccountAdminPanel({ accounts }: { accounts: ManagedAccount[] }) {
  return (
    <div className="divide-y divide-[var(--m2-rule-subtle)] overflow-hidden rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)]">
      {accounts.map((account) => (
        <AccountAdminRow key={account.id} account={account} />
      ))}
    </div>
  );
}

function AccountAdminRow({ account }: { account: ManagedAccount }) {
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const submit = () => {
    setMsg(null);
    startTransition(async () => {
      const r = await runAction(
        () => resetUserPasswordAction(account.id, pw),
        (err) => setMsg({ ok: false, text: err }),
      );
      if (!r.ok) return;
      const res = r.value;
      if (res.ok) {
        setMsg({ ok: true, text: `已重置「${account.username}」的密码，请把新密码交给 TA。` });
        setOpen(false);
        setPw("");
      } else {
        setMsg({ ok: false, text: res.error ?? "重置失败。" });
      }
    });
  };

  const created = account.createdAt.slice(0, 10);

  return (
    <div className="flex flex-col gap-3 px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-[var(--m2-ink)]">{account.username}</span>
          {account.isOwner ? <span className="m2-badge m2-badge-ok">站主</span> : null}
          <span className="m2-tabular text-xs text-[var(--m2-ink-3)]">
            {created} · {account.driveCount} 个网盘
          </span>
        </div>

        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          {open ? (
            <>
              <input
                type="text"
                className="m2-input min-w-[160px] flex-1 sm:w-48 sm:flex-none"
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                placeholder="新密码（至少 6 位）"
                aria-label={`${account.username} 的新密码`}
              />
              <Button type="button" variant="primary" size="sm" onClick={submit} disabled={isPending}>
                {isPending ? <LoaderCircle size={14} className="animate-spin" aria-hidden /> : "确认"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setOpen(false);
                  setPw("");
                }}
              >
                取消
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setOpen(true);
                setMsg(null);
              }}
            >
              重置密码
            </Button>
          )}
        </div>
      </div>

      {msg ? (
        <p
          className={`m-0 text-xs leading-relaxed ${
            msg.ok ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-danger)]"
          }`}
          role="status"
        >
          {msg.text}
        </p>
      ) : null}
    </div>
  );
}
