"use client";

import { Check, ChevronRight, Copy, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyText } from "../../lib/copy-text";
import { sourceSetupPrompt } from "../../lib/source-setup-prompt";
import { useRouter } from "../../lib/use-router";
import { CueFace } from "../mediary-brand";
import { Button } from "../ui/button";

type Stage = "waiting" | "pending" | "approved" | "finished" | "expired";
type Grant = { ticket: string; status: Stage; code?: string };
type Action = "begin" | "status" | "approve" | "cancel";
const slot = "mediary.sourceSetup.ticket";

async function pair(operation: Action, ticket?: string, code?: string): Promise<Grant> {
  const response = await fetch("/api/settings/source-setup", {
    method: "POST", cache: "no-store", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation, ...(ticket ? { ticket } : {}), ...(code ? { code } : {}) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 410) return { ticket: "", status: "expired" };
  if (!response.ok) throw Error(response.status === 409 ? "busy" : response.status === 403 ? "blocked" : "offline");
  const next = await response.json();
  if (!["waiting","pending","approved","finished"].includes(next.status) ||
      (next.status === "pending" && !/^\d{6}$/.test(next.code)) ||
      !/^[\w-]{43}$/.test(ticket ?? next.ticket)) throw Error("invalid");
  return { status: next.status, ticket: ticket ?? next.ticket, ...(next.code ? { code: next.code } : {}) };
}

function remember(ticket?: string) {
  // This identifier cannot grant access. The matching HttpOnly cookie stays in the original browser.
  try { if (ticket) sessionStorage.setItem(slot, ticket); else sessionStorage.removeItem(slot); } catch { /* optional reload recovery */ }
}

function setupInstructionText(opts: { ticket: boolean; copied: boolean; agentOrigin: string | null | undefined }): string {
  if (opts.ticket) {
    return "将指令粘贴到编程助手，10 分钟内回到这里核对号码。请确保助手能连接指令中的主机地址。";
  }
  if (opts.copied) {
    return "粘贴到可连接影院主机的编程助手，配置完成后回到这里。";
  }
  if (opts.agentOrigin?.startsWith("http://127.")) {
    return "请在影院主机或容器内运行助手。也可通过 MEDIA_TRACK_LAN_ORIGIN 指定助手能连接的局域网地址。";
  }
  return "把指令发给能操作电脑或 NAS 的助手，如 DeepSeek Harness、Claude Code 或 Codex。";
}

export function SourceSetup({ desktop, agentOrigin, missing, repair, children, configured, publicSearch }: {
  desktop: boolean; agentOrigin: string | null; missing: string[]; repair: boolean; children: ReactNode; configured: boolean; publicSearch?: boolean;
}) {
  const router = useRouter();
  const [grant, setGrant] = useState<Grant>();
  const [manual, setManual] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const promptField = useRef<HTMLTextAreaElement>(null);
  const active = grant && (grant.status === "waiting" || grant.status === "pending" || grant.status === "approved") ? grant : null;
  const ticket = active?.ticket;
  const approved = active?.status === "approved";
  const needsSetup = missing.length > 0 || repair;
  const offer = needsSetup || !!active;

  useEffect(() => {
    if (desktop || !agentOrigin) return;
    let cached: string | null = null;
    try { cached = sessionStorage.getItem(slot); } catch { return; }
    if (!cached || !/^[\w-]{43}$/.test(cached)) return;
    setGrant({ ticket: cached, status: "waiting" });
  }, [desktop, agentOrigin]);

  useEffect(() => {
    if (!desktop || !prompt) return;
    const refresh = () => router.refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [desktop, prompt, router]);

  useEffect(() => {
    if (!ticket || busy) return;
    let stopped = false;
    const current = generation.current;
    let handle: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await pair("status", ticket);
        if (stopped || current !== generation.current) return;
        setError("");
        setGrant(next);
        if (next.status === "expired" || next.status === "finished") {
          remember(); setPrompt(""); setShow(false); setCopied(false);
          router.refresh();
          return;
        }
      } catch (e) {
        if (stopped || current !== generation.current) return;
        if (e instanceof Error && e.message === "blocked") {
          remember(); setGrant(undefined); setPrompt(""); setCopied(false); setShow(false);
          setError("这次配对已失效，请在发起配置的浏览器重试。");
          return;
        }
        setError("暂时连不上影院，正在重试。");
      }
      handle = setTimeout(() => void poll(), approved ? 4500 : 2200);
    };
    void poll();
    return () => { stopped = true; clearTimeout(handle); };
  }, [ticket, busy, approved, router]);

  async function interact(action: "copy" | "preview" | "approve" | "cancel") {
    if (busy) return;
    // A local preview or second copy can finish in a single React batch.
    // Keep the existing invitation's status poll alive through either action.
    const current = action === "approve" || action === "cancel" || !ticket
      ? ++generation.current : generation.current;
    setBusy(true); setError("");
    try {
      if (action === "approve" || action === "cancel") {
        const next = await pair(action, ticket, action === "approve" ? active?.code : undefined);
        if (current !== generation.current) return;
        setGrant(next); setPrompt(""); setShow(false); setCopied(false);
        if (next.status !== "approved") { remember(); router.refresh(); }
        return;
      }
      let text = prompt;
      if (!text) {
        if (desktop) text = sourceSetupPrompt(repair);
        else {
          const next = active ?? await pair("begin");
          if (current !== generation.current) return;
          setGrant(next); remember(next.ticket);
          text = sourceSetupPrompt(repair, { origin: agentOrigin!, ticket: next.ticket });
        }
        setPrompt(text);
      }
      if (action === "preview") { setShow(!show); return; }
      const ok = await copyText(text);
      if (current !== generation.current) return;
      setCopied(ok);
      if (!ok) {
        setShow(true); setError("请手动复制下方指令。");
        requestAnimationFrame(() => promptField.current?.select());
      }
    } catch (e) {
      setError(e instanceof Error && e.message === "busy" ? "另一个窗口正在配对，请先在那里结束授权。" :
        "暂时无法配对，请在影院主机或局域网内重试。");
    } finally { if (current === generation.current) setBusy(false); }
  }

  const provider = missing.join("、");
  const title = repair ? "检查片源" : publicSearch ? "为自动追更配置片源" : "让 Cue 帮你找片";
  const request = active?.status === "pending";
  return (
    <>
      {offer && (
        <div className="flex min-w-0 items-start gap-3 pb-5 pt-1 sm:gap-4">
          <span className="hidden shrink-0 pt-1 sm:inline-flex"><CueFace size={35} /></span>
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold">{title}</h3>
            {request ? (
              <div role="status" className="mt-2">
                <p className="m2-pref-note">请核对编程助手显示的六位数。只有一致时才授权。</p>
                <p className="m2-tabular my-3 font-mono text-2xl font-semibold tracking-[.23em]">{active.code}</p>
                <p className="m2-pref-note">允许它查询、接入和调整片源，有效期 30 分钟。不能下单或改动网盘。</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button disabled={busy} onClick={() => void interact("approve")}>号码一致，允许配置</Button>
                  <Button variant="ghost" disabled={busy} onClick={() => void interact("cancel")}>取消</Button>
                </div>
              </div>
            ) : approved ? (
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
                <p className="m2-pref-note" role="status">已授权本次片源配置。完成后会自动断开，最长 30 分钟。</p>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void interact("cancel")}>结束授权</Button>
              </div>
            ) : (
              <>
                <p className="m2-pref-note">
                  {repair ? "可以用片名检测已有服务，或请编程助手排查故障、补齐缺少的片源。" : publicSearch ?
                    `现在就能让 Cue 联网找片、获取。要在${provider || "已连接的网盘"}定时追更，请接入搜索服务。` :
                    `为${provider || "已连接的网盘"}接入搜索服务后，找片和追更就可以直接交给 Cue。`}
                </p>
                {(desktop || agentOrigin) ? (
                  <>
                    <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-2">
                      <Button disabled={busy} onClick={() => void interact("copy")}>
                        {copied ? <Check size={16} /> : <Copy size={16} />}{copied ? "已复制" : "复制给编程助手"}
                      </Button>
                      <Button variant="ghost" size="sm" aria-expanded={show} disabled={busy} onClick={() => void interact("preview")}>
                        {show ? "收起指令" : "查看指令"}
                      </Button>
                      {ticket && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void interact("cancel")}>取消配对</Button>}
                      {desktop && copied && <Button size="sm" variant="secondary" onClick={() => router.refresh()}><RefreshCw size={14} />刷新结果</Button>}
                    </div>
                    {show && <textarea ref={promptField} readOnly value={prompt} onFocus={event => event.currentTarget.select()}
                      aria-label="给编程助手的指令" rows={5} className="m2-input mt-3 w-full resize-y text-[13px]" />}
                    <p className="m2-pref-note mt-2" role="status">
                      {setupInstructionText({ ticket: !!ticket, copied, agentOrigin })}
                    </p>
                  </>
                ) : <p className="m2-pref-note">暂时无法确认助手可用的主机地址，仍可手动配置。</p>}
              </>
            )}
            {grant?.status === "expired" && <p role="status" className="m2-pref-note">配对已过期，请重新复制指令。</p>}
            {grant?.status === "finished" && <p role="status" className="m2-pref-note">已结束本次授权。</p>}
            {error && <p role="alert" className="mt-2 text-sm text-[var(--m2-danger)]">{error}</p>}
          </div>
        </div>
      )}
      {offer && !configured ? (
        <details className="m2-setting-fold" open={manual} onToggle={event => setManual(event.currentTarget.open)}>
          <summary>自己配置<ChevronRight size={17} aria-hidden /></summary>
          <div className="pb-4">{children}</div>
        </details>
      ) : children}
    </>
  );
}
