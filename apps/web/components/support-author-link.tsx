"use client";

import { Coffee, ExternalLink, X } from "lucide-react";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";

const THANKS_URL =
  "https://github.com/fancydirty/mediary-scout/blob/main/docs/support/thanks.md";

/**
 * Quiet inline global footer trigger + Mediary 2.0 dialog for voluntary coffee support
 * and the public thanks list (`docs/support/thanks.md`).
 */
export function SupportAuthorLink() {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-auto gap-1.5 px-1.5 py-0.5 text-xs font-normal text-[var(--m2-ink-3)] hover:bg-transparent hover:text-[var(--m2-ink)]"
        >
          <Coffee size={13} aria-hidden />
          觉得好用？请作者喝杯咖啡
        </Button>
      </DialogTrigger>
      <DialogContent className="w-[min(480px,calc(100vw-24px))] p-0 max-md:w-full">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--m2-rule-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <Coffee size={16} className="shrink-0 text-[var(--m2-accent-text)]" aria-hidden />
            <DialogTitle className="truncate text-base font-semibold text-[var(--m2-ink)]">
              请作者喝杯咖啡
            </DialogTitle>
          </div>
          <DialogClose asChild>
            <button
              type="button"
              aria-label="关闭打赏窗口"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--m2-ink-3)] transition-colors hover:bg-[var(--m2-paper-2)] hover:text-[var(--m2-ink)]"
            >
              <X size={15} />
            </button>
          </DialogClose>
        </div>

        <div className="flex flex-col gap-5 px-5 py-5">
          <DialogDescription className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
            巡影 Mediary 核心功能开源免费、自部署数据全留本地。如果它帮你省了时间，金额随意，一块也是鼓励。打赏不换任何额外功能。
          </DialogDescription>

          <div className="grid grid-cols-2 gap-3.5">
            <figure className="m-0 flex flex-col items-center gap-2.5 rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] p-3.5">
              <div className="w-full rounded-[12px] bg-white p-2.5 shadow-xs">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/support/wechat.png"
                  alt="微信赞赏二维码"
                  className="aspect-square w-full rounded-[6px] object-contain"
                />
              </div>
              <figcaption className="text-xs font-medium text-[var(--m2-ink)]">微信</figcaption>
            </figure>

            <figure className="m-0 flex flex-col items-center gap-2.5 rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] p-3.5">
              <div className="w-full rounded-[12px] bg-white p-2.5 shadow-xs">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="/support/alipay.png"
                  alt="支付宝打赏二维码"
                  className="aspect-square w-full rounded-[6px] object-contain"
                />
              </div>
              <figcaption className="text-xs font-medium text-[var(--m2-ink)]">支付宝</figcaption>
            </figure>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] text-xs text-[var(--m2-ink-3)]">
          <span>感谢每一位支持巡影的朋友</span>
          <a
            href={THANKS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-[var(--m2-accent-text)] no-underline hover:underline"
          >
            鸣谢名单
            <ExternalLink size={12} aria-hidden />
          </a>
        </div>
      </DialogContent>
    </Dialog>
  );
}
