"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "../../lib/use-router";
import {
  connectAbandonOrderAction,
  connectAccountAction,
  connectBindAction,
  connectCancelLinkAction,
  connectCheckoutAction,
  connectOrderStatusAction,
  connectPollLinkAction,
  connectProbeAction,
  connectProvisionAction,
  connectSlugCheckAction,
  connectStartLinkAction,
  connectUnlinkAction,
  type ConnectAccountView,
} from "../../app/connect-actions";
import type { TestRemoteAccessResult } from "../../app/actions";
import { copyText } from "../../lib/copy-text";
import { Button } from "../ui/button";

export type ConnectWizardPending = { email: string; verifyCode: string; expiresAt: string; interval?: number };

export type ConnectWizardProps = {
  linked: boolean;
  email: string | null;
  pending: ConnectWizardPending | null;
  account: ConnectAccountView | null;
  hasTunnelToken: boolean;
  /** The name this instance's tunnel serves, when known (MEDIARY_CONNECT_HOSTNAME or a binding). */
  boundHostname?: string | null;
  /** The tunnel id decoded from this instance's token, null when unknown. */
  boundTunnelId?: string | null;
  passwordSet: boolean | "unknown";
  multiUser?: boolean;
  compact?: boolean;
  /** A checkout this instance is still waiting on, with its payment page (kept across reloads). */
  pendingOrder?: { orderId: string; checkoutUrl: string } | null;
};

type Step = 1 | 2 | 3 | 4 | 5;

type Notice = { text: string; tone?: "danger" | "success" | "muted" };

export function connectSlugReasonText(reason: string | undefined): string {
  switch (reason) {
    case "reserved":
      return "这个名字被保留了（可能与商标冲突）";
    case "invalid":
      return "这个名字不符合规则";
    case "taken":
      return "这个名字已被占用";
    default:
      return "这个名字暂时不能用";
  }
}

/** Delay before the next link poll: Connect's interval (seconds, 3 when missing or odd),
 *  two seconds slower after each slow_down, never more than ten seconds. */
export function nextLinkPollDelayMs(currentMs: number, intervalSec: number | undefined, slowDown: boolean): number {
  const base =
    typeof intervalSec === "number" && Number.isFinite(intervalSec) && intervalSec > 0
      ? Math.min(Math.max(intervalSec * 1_000, 1_000), 10_000)
      : 3_000;
  return slowDown ? Math.min(Math.max(currentMs, base) + 2_000, 10_000) : base;
}

/**
 * Whether this instance's tunnel serves the account's name. A token alone only says some tunnel
 * is set up: after 断开 and linking another account it still serves the old name. An instance
 * that does not know its hostname (connected by an older connect.sh) is trusted as before.
 */
function tunnelServesAccount(account: ConnectAccountView, hasTunnelToken: boolean, boundHostname: string | null | undefined, boundTunnelId?: string | null): boolean {
  if (!hasTunnelToken || account.endpoint === null) return false;
  // A restored address keeps its name but gets a new tunnel: compare tunnels when both are known.
  const accountTunnel = account.endpoint.tunnelId?.toLowerCase();
  if (accountTunnel && boundTunnelId) return accountTunnel === boundTunnelId.toLowerCase();
  return !boundHostname || boundHostname === account.endpoint.hostname;
}

/** Where a linked instance continues, from the account it just read. An account that already
 *  paid and picked a name on the website goes straight to connecting. */
export function stepForAccount(
  account: ConnectAccountView,
  hasTunnelToken: boolean,
  boundHostname?: string | null,
  boundTunnelId?: string | null,
): Step {
  if (!account.active) return 3;
  if (!account.endpoint) return 4;
  return tunnelServesAccount(account, hasTunnelToken, boundHostname, boundTunnelId) ? 3 : 5;
}

/**
 * Where a confirmed payment leads. It is a renewal only when this instance's tunnel already
 * serves the account's name; otherwise (no name yet, or the tunnel serves another account's
 * name) the wizard goes on to pick a name or to 接入.
 */
export function paymentOutcome(
  account: ConnectAccountView,
  hasTunnelToken: boolean,
  boundHostname?: string | null,
  boundTunnelId?: string | null,
): { step: Step; renewal: boolean } {
  return {
    step: stepForAccount(account, hasTunnelToken, boundHostname, boundTunnelId),
    renewal: tunnelServesAccount(account, hasTunnelToken, boundHostname, boundTunnelId),
  };
}

/** What one reachability probe after 接入 means for the loop. A 503 came back through the
 *  tunnel, so the tunnel works and retrying would only end in a wrong "no response". */
export function probeVerdict(result: TestRemoteAccessResult): "reachable" | "instance_problem" | "retry" {
  if (result.ok) return "reachable";
  return result.detail === "instance_problem" ? "instance_problem" : "retry";
}

/** Expiry in China time, like the rest of the app: the server (often UTC in Docker) and the
 *  browser must render the same text, or hydration mismatches and the time jumps. */
function formatExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function initialStep(props: ConnectWizardProps): Step {
  if (!props.linked) return props.pending ? 2 : 1;
  if (!props.account) return 3;
  return stepForAccount(props.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId);
}

function friendlyError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (!message || /HTTP\s*\d{3}|(?:no_updater|invalid_input|pull_failed|compose_failed|at_capacity|unauthorized|rate_limited)/i.test(message)) {
    return "操作没完成，请稍后再试。";
  }
  return message;
}

export function ConnectWizard(props: ConnectWizardProps) {
  const router = useRouter();
  const [step, setStep] = useState<Step>(() => initialStep(props));
  const [linked, setLinked] = useState(props.linked);
  const [email, setEmail] = useState(props.email ?? props.pending?.email ?? "");
  const [pending, setPending] = useState(props.pending);
  const [account, setAccount] = useState<ConnectAccountView | null>(props.account);
  const [accountUnavailable, setAccountUnavailable] = useState(props.linked && props.account === null);
  const [passwordSet, setPasswordSet] = useState(props.passwordSet);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, startTransition] = useTransition();
  const [slug, setSlug] = useState("");
  const [slugCheck, setSlugCheck] = useState<{ slug: string; available: boolean; reason?: string; suggestions: string[] } | null>(null);
  const [order, setOrder] = useState<{ orderId: string; checkoutUrl: string } | null>(props.pendingOrder ?? null);
  const orderId = order?.orderId ?? null;
  const [tunnelStarting, setTunnelStarting] = useState(false);
  const [fallbackCommand, setFallbackCommand] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const probeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped by every new probe loop and on unmount: a probe answering for an older loop (or after
  // the page was left) stops instead of scheduling another one.
  const probeGeneration = useRef(0);

  useEffect(() => {
    setLinked(props.linked);
    setPending(props.pending);
    setEmail(props.email ?? props.pending?.email ?? "");
    setAccount(props.account);
    setAccountUnavailable(props.linked && props.account === null);
    setPasswordSet(props.passwordSet);
    setStep(initialStep(props));
    setOrder(props.pendingOrder ?? null);
    // A connect.sh command belongs to the account it was issued for.
    if (!props.linked) setFallbackCommand(null);
  }, [props.linked, props.email, props.pending, props.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId, props.passwordSet, props.pendingOrder]);

  useEffect(() => {
    if (step !== 2 || !pending) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = nextLinkPollDelayMs(3_000, pending.interval, false);
    // Next poll only after this one answered (no overlap), slower after slow_down.
    const poll = async () => {
      let slowDown = false;
      try {
        const result = await connectPollLinkAction();
        if (stopped) return;
        if (result.state === "linked") {
          setLinked(true);
          setPending(null);
          setNotice({ text: "已连接 Mediary Connect。", tone: "success" });
          try {
            const accountResult = await connectAccountAction();
            if (accountResult.state === "linked") {
              setAccount(accountResult.account);
              setAccountUnavailable(false);
              setStep(stepForAccount(accountResult.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId));
            } else if (accountResult.state === "unlinked") {
              setLinked(false);
              setStep(1);
              setAccountUnavailable(false);
            } else {
              setAccountUnavailable(true);
              setStep(3);
            }
          } catch (error) {
            setAccountUnavailable(true);
            setStep(3);
            setNotice({ text: friendlyError(error), tone: "danger" });
          }
          return;
        } else if (result.state === "expired") {
          setPending(null);
          setStep(1);
          setNotice({ text: "确认邮件已失效，请重新发送。", tone: "danger" });
          return;
        } else if (result.state === "slow_down") {
          slowDown = true;
        } else if (result.state === "none") {
          // Nothing pending any more: another tab (or this page before a refresh) already took
          // the approval, or the request was cleared. Follow the account; read it before
          // clearing `pending`, which re-runs this effect and would drop the updates below.
          let accountResult: Awaited<ReturnType<typeof connectAccountAction>> | null = null;
          try {
            accountResult = await connectAccountAction();
          } catch {
            accountResult = null;
          }
          if (stopped) return;
          if (accountResult?.state === "unlinked") {
            setStep(1);
          } else {
            // Linked (a credential is stored); an unreadable account still gets the retry view.
            setLinked(true);
            if (accountResult?.state === "linked") {
              setAccount(accountResult.account);
              setAccountUnavailable(false);
              setStep(stepForAccount(accountResult.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId));
            } else {
              setAccountUnavailable(true);
              setStep(3);
              if (accountResult?.state === "error") setNotice({ text: accountResult.message, tone: "danger" });
            }
          }
          setPending(null);
          return;
        } else if (result.state === "error") {
          setNotice({ text: result.message, tone: "danger" });
        }
      } catch (error) {
        if (!stopped) setNotice({ text: friendlyError(error), tone: "danger" });
      }
      if (stopped) return;
      delay = nextLinkPollDelayMs(delay, pending.interval, slowDown);
      timer = setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [step, pending]);

  useEffect(() => {
    // Any step: a reload restores a paid-but-unconfirmed order, and checking it is also what
    // lets Connect settle it when its webhook did not arrive.
    if (!orderId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Set once the order is fulfilled or closed: no further polls.
    let settling = false;
    // Set when a poll failed; the next readable status clears that error from the page.
    let failedPoll = false;
    const poll = async () => {
      try {
        const result = await connectOrderStatusAction(orderId);
        if (stopped) return;
        if (!result.ok && "unlinked" in result) {
          // Connect no longer accepts this instance's credential; the action forgot it and the order.
          settling = true;
          setOrder(null);
          setFallbackCommand(null);
          setLinked(false);
          setAccount(null);
          setAccountUnavailable(false);
          setStep(1);
          setNotice({ text: result.message, tone: "danger" });
        } else if (!result.ok && "stale" in result) {
          // Another tab settled this order or started a newer one: stop here and show the
          // account as it is now (read before clearing orderId, which re-runs this effect).
          const accountResult = await connectAccountAction();
          if (stopped) return;
          settling = true;
          setOrder(null);
          if (accountResult.state === "linked") {
            setAccount(accountResult.account);
            setAccountUnavailable(false);
            setStep(stepForAccount(accountResult.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId));
          } else if (accountResult.state === "unlinked") {
            resetToUnlinked("Mediary Connect 连接已失效，请重新连接。");
          } else {
            // The order may have been paid: show the retry view rather than the old account.
            setAccountUnavailable(true);
            setStep(3);
            setNotice({ text: accountResult.message, tone: "danger" });
          }
        } else if (!result.ok) {
          // Keep polling: a passing network error must not strand a paid order.
          setNotice({ text: result.message, tone: "danger" });
          failedPoll = true;
        } else if (result.status === "fulfilled") {
          // Read the account before clearing orderId: clearing it re-runs this effect, and the
          // cleanup's `stopped` would drop every update below (the wizard then sat on step 3).
          // Settled only once the read came back: if it throws, the next poll tries again.
          const accountResult = await connectAccountAction();
          if (stopped) return;
          settling = true;
          setOrder(null);
          if (accountResult.state === "linked") {
            setAccount(accountResult.account);
            setAccountUnavailable(false);
            const outcome = paymentOutcome(accountResult.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId);
            setStep(outcome.step);
            setNotice(
              outcome.renewal
                ? {
                    text: `续期成功，新的到期时间：${accountResult.account.expiresAt ? formatExpiry(accountResult.account.expiresAt) : "待确认"}`,
                    tone: "success",
                  }
                : { text: "付款已确认。", tone: "success" },
            );
          } else if (accountResult.state === "unlinked") {
            setLinked(false);
            setAccount(null);
            setAccountUnavailable(false);
            setStep(1);
            setNotice({ text: "Mediary Connect 连接已失效，请重新连接。", tone: "danger" });
          } else {
            setAccountUnavailable(true);
            setNotice({ text: "暂时读不到 Mediary Connect 账号信息。", tone: "danger" });
          }
        } else if (["closed", "expired"].includes(result.status)) {
          settling = true;
          setOrder(null);
          setNotice({ text: "这笔订单已关闭，请重新选择时长。", tone: "danger" });
        } else if (failedPoll) {
          failedPoll = false;
          setNotice(null);
        }
      } catch (error) {
        if (!stopped) setNotice({ text: friendlyError(error), tone: "danger" });
      }
      if (stopped || settling) return;
      timer = setTimeout(() => void poll(), 3_000);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [orderId, step]);

  useEffect(() => {
    if (step !== 4) {
      setSlugCheck(null);
      return;
    }
    const normalized = slug.trim().toLowerCase();
    // A result is only about the name it checked: drop it as soon as the input changes.
    setSlugCheck(null);
    if (!normalized) return;
    let stopped = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const result = await connectSlugCheckAction(normalized);
          if (stopped) return;
          if (result.ok) {
            setSlugCheck(
              result.available
                ? { slug: normalized, available: true, suggestions: [] }
                : { slug: normalized, available: false, reason: result.reason ?? "暂不可用", suggestions: result.suggestions ?? [] },
            );
          } else {
            setSlugCheck(null);
          }
          if (!result.ok) {
            if (isUnlinked(result)) resetToUnlinked(result.message);
            else setNotice({ text: result.message, tone: "danger" });
          }
        } catch (error) {
          if (!stopped) setNotice({ text: friendlyError(error), tone: "danger" });
        }
      })();
    }, 400);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [slug, step]);

  useEffect(() => () => {
    probeGeneration.current += 1;
    if (probeTimer.current) clearTimeout(probeTimer.current);
  }, []);

  const tiers = useMemo(() => account?.tiers ?? [], [account]);

  const retryAccount = () => {
    setNotice(null);
    startTransition(async () => {
      try {
        const result = await connectAccountAction();
        if (result.state === "unlinked") {
          setLinked(false);
          setAccount(null);
          setAccountUnavailable(false);
          setStep(1);
          setNotice({ text: "Mediary Connect 连接已失效，请重新连接。", tone: "danger" });
          return;
        }
        if (result.state !== "linked") {
          setAccountUnavailable(true);
          setNotice({ text: result.state === "error" ? result.message : "暂时读不到 Mediary Connect 账号信息。", tone: "danger" });
          return;
        }
        setAccount(result.account);
        setAccountUnavailable(false);
        setStep(stepForAccount(result.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId));
      } catch (error) {
        setAccountUnavailable(true);
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const sendLink = () => {
    setNotice(null);
    startTransition(async () => {
      try {
        const result = await connectStartLinkAction(email);
        if (!result.ok) {
          setNotice({ text: result.message, tone: "danger" });
          return;
        }
        setEmail(result.email);
        setPending({ email: result.email, verifyCode: result.verifyCode, expiresAt: "", interval: result.interval });
        setStep(2);
      } catch (error) {
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  /** Connect stopped accepting this instance's credential (the action already forgot it). */
  const resetToUnlinked = (message: string) => {
    setLinked(false);
    setAccount(null);
    setAccountUnavailable(false);
    setOrder(null);
    setFallbackCommand(null);
    setStep(1);
    setNotice({ text: message, tone: "danger" });
  };
  const isUnlinked = (result: unknown): result is { ok: false; unlinked: true; message: string } =>
    typeof result === "object" && result !== null && "unlinked" in result && (result as { unlinked?: unknown }).unlinked === true;

  const buy = (tier: "quarter" | "year" | "two_years") => {
    const popup = window.open("about:blank", "mediary-connect-checkout");
    setNotice(null);
    startTransition(async () => {
      try {
        const result = await connectCheckoutAction(tier);
        if (!result.ok) {
          popup?.close();
          if (isUnlinked(result)) resetToUnlinked(result.message);
          else setNotice({ text: result.message, tone: "danger" });
          return;
        }
        if (popup) {
          popup.opener = null;
          popup.location.href = result.checkoutUrl;
          setNotice({ text: "已打开微信支付页面，付款完成后这里会自动继续。", tone: "muted" });
        } else {
          setNotice({ text: "浏览器拦截了新窗口，请点击下面的链接完成支付。", tone: "danger" });
        }
        setOrder({ orderId: result.orderId, checkoutUrl: result.checkoutUrl });
      } catch (error) {
        popup?.close();
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const submitName = (slug: string, successText: (hostname: string) => string) => {
    startTransition(async () => {
      try {
        const result = await connectProvisionAction(slug);
        if (!result.ok) {
          if (isUnlinked(result)) {
            resetToUnlinked(result.message);
            return;
          }
          setNotice({ text: "reason" in result && result.reason === "slug_taken" ? "刚被别人抢先占用了，换一个吧。" : result.message, tone: "danger" });
          return;
        }
        setAccount((current) => current ? { ...current, restorable: null, endpoint: { slug, hostname: result.hostname, status: "active" } } : current);
        setStep(5);
        setNotice({ text: successText(result.hostname), tone: "success" });
      } catch (error) {
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const provision = () => {
    const normalized = slug.trim().toLowerCase();
    // Only the name that was checked: the choice is permanent.
    if (!slugCheck?.available || !normalized || slugCheck.slug !== normalized) return;
    submitName(normalized, (hostname) => `已选好名字：${hostname}`);
  };

  const restore = () => {
    if (!account?.restorable) return;
    submitName(account.restorable.slug, (hostname) => `已恢复：${hostname}，接着点「接入」。`);
  };

  const setAccessPassword = () => {
    setNotice(null);
    startTransition(async () => {
      try {
        const response = await fetch("/api/auth/password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password }),
        });
        const body = (await response.json().catch(() => ({}))) as { error?: string; passwordSet?: boolean };
        if (!response.ok || body.passwordSet !== true) {
          setNotice({ text: body.error || "设置密码失败，请在局域网里重试。", tone: "danger" });
          return;
        }
        setPassword("");
        setPasswordSet(true);
        setNotice({ text: "门禁密码已设置。", tone: "success" });
      } catch (error) {
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const probeUntilReachable = () => {
    if (probeTimer.current) clearTimeout(probeTimer.current);
    const generation = ++probeGeneration.current;
    const startedAt = Date.now();
    // Each probe can take seconds; schedule the next one only after this one answered.
    const probe = async () => {
      try {
        const result: TestRemoteAccessResult = await connectProbeAction();
        if (generation !== probeGeneration.current) return;
        const verdict = probeVerdict(result);
        if (verdict === "reachable") {
          setTunnelStarting(false);
          setNotice({ text: `已接通 https://${account?.endpoint?.hostname ?? ""}`, tone: "success" });
          router.refresh();
          return;
        }
        if (verdict === "instance_problem") {
          setTunnelStarting(false);
          setNotice({ text: "隧道已经通了，但实例内部有问题（如数据库），请检查这台机器。", tone: "danger" });
          router.refresh();
          return;
        }
      } catch (error) {
        if (generation !== probeGeneration.current) return;
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
      if (Date.now() - startedAt >= 120_000) {
        setTunnelStarting(false);
        setNotice({ text: "隧道还没有响应，请稍后点击重新接入。", tone: "danger" });
        return;
      }
      probeTimer.current = setTimeout(() => void probe(), 5_000);
    };
    void probe();
  };

  const bind = () => {
    setNotice(null);
    setFallbackCommand(null);
    setTunnelStarting(true);
    startTransition(async () => {
      try {
        const result = await connectBindAction();
        if (!result.ok) {
          setTunnelStarting(false);
          if (result.reason === "unlinked") {
            resetToUnlinked(result.message ?? "Mediary Connect 连接已失效，请重新连接。");
            return;
          }
          if (result.reason === "no_updater") {
            setFallbackCommand(result.command ?? null);
            setNotice(null);
          } else {
            setNotice({ text: result.message || (result.reason === "password_required" ? "请先设置访问密码。" : "接入没有完成。"), tone: "danger" });
          }
          return;
        }
        setNotice({ text: "正在启动隧道…", tone: "muted" });
        probeUntilReachable();
      } catch (error) {
        setTunnelStarting(false);
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const cancelLink = () => {
    if (!pending) return;
    const verifyCode = pending.verifyCode;
    startTransition(async () => {
      try {
        const result = await connectCancelLinkAction(verifyCode);
        if (!result.ok) {
          setNotice({ text: result.message, tone: "danger" });
          return;
        }
        // Back to the email form, keeping the address so it can be corrected or sent again.
        setPending(null);
        setStep(1);
        setNotice(null);
      } catch (error) {
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const abandonOrder = () => {
    if (!order) return;
    const abandoned = order.orderId;
    startTransition(async () => {
      try {
        const result = await connectAbandonOrderAction(abandoned);
        if (!result.ok) {
          if (isUnlinked(result)) resetToUnlinked(result.message);
          else setNotice({ text: result.message, tone: "danger" });
          return;
        }
        setOrder((current) => (current?.orderId === abandoned ? null : current));
        setNotice({ text: "已不再等待这笔订单，可以重新选择时长。", tone: "muted" });
        // Nothing watches that order any more: pick up the account as it is now, in case it was
        // paid after all.
        const accountResult = await connectAccountAction();
        if (accountResult.state === "linked") {
          setAccount(accountResult.account);
          setAccountUnavailable(false);
          setStep(stepForAccount(accountResult.account, props.hasTunnelToken, props.boundHostname, props.boundTunnelId));
        }
      } catch (error) {
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const unlink = () => {
    // Stop a probe still waiting for the name to answer: its result is no longer this page's.
    probeGeneration.current += 1;
    if (probeTimer.current) clearTimeout(probeTimer.current);
    setTunnelStarting(false);
    startTransition(async () => {
      try {
        const result = await connectUnlinkAction();
        if (!result.ok) {
          setNotice({ text: result.message, tone: "danger" });
          return;
        }
        setLinked(false);
        setPending(null);
        setAccount(null);
        setAccountUnavailable(false);
        // The order belonged to the account just unlinked: stop waiting for it. A connect.sh
        // command from a failed 接入 is that account's too, and stays valid for 15 minutes.
        setOrder(null);
        setFallbackCommand(null);
        setStep(1);
        setNotice({ text: "已断开 Mediary Connect。", tone: "success" });
      } catch (error) {
        setNotice({ text: friendlyError(error), tone: "danger" });
      }
    });
  };

  const stepTitle = ["未连接", "等你确认", "选时长", "选名字", "接入"][step - 1];
  const orderWaiting = order ? (
    <div className="mt-3 flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-3.5 py-2.5">
      <p className="m-0 text-xs text-[var(--m2-ink-2)]" role="status">
        等待支付结果…{" "}
        <a
          href={order.checkoutUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-[var(--m2-accent-text)] hover:underline"
        >
          打开微信支付页面
        </a>
      </p>
      <Button type="button" variant="ghost" size="sm" onClick={abandonOrder} disabled={busy}>
        不付了
      </Button>
    </div>
  ) : null;
  return (
    <div className="mt-4">
      <div className="mb-3 flex flex-wrap items-center gap-2.5">
        <strong className="text-sm font-semibold text-[var(--m2-ink)]">
          {props.compact ? "Mediary Connect" : stepTitle}
        </strong>
        {!props.compact ? (
          <span className="m2-badge m2-tabular text-[11px]">第 {step} 步，共 5 步</span>
        ) : null}
        {linked ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={unlink}
            disabled={busy || tunnelStarting}
          >
            断开
          </Button>
        ) : null}
      </div>

      {step === 1 ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            sendLink();
          }}
          className="flex max-w-[460px] flex-col gap-3"
        >
          <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
            {props.compact
              ? "用开通时的邮箱连上 Mediary Connect 账号，就能在这里续期、重新接入。我们会发一封确认邮件，点邮件里的「确认连接」即可。"
              : "输入邮箱，我们会发一封确认邮件。点击邮件里的「确认连接」后，这台实例就会和你的 Mediary Connect 账号关联。"}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              className="m2-input flex-1"
              type="email"
              name="email"
              inputMode="email"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="你的邮箱"
              aria-label="邮箱"
              required
            />
            <Button variant="primary" size="sm" type="submit" disabled={busy || !email.trim()} className="shrink-0 self-start sm:self-auto">
              发送确认邮件
            </Button>
          </div>
        </form>
      ) : null}

      {step === 2 && pending ? (
        <div className="m2-card-subtle flex flex-col gap-2.5">
          <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
            我们给 <strong className="text-[var(--m2-ink)]">{pending.email}</strong> 发了一封邮件。在任何设备上打开它，看邮件里的核对码和下面这个一样，再点「确认连接」，这里会自动继续。
          </p>
          <p className="m2-tabular m-0 font-mono text-xl font-bold tracking-wider text-[var(--m2-accent-text)]">
            核对码：{pending.verifyCode}
          </p>
          <p className="m-0 text-xs text-[var(--m2-ink-3)]">30 分钟内有效。</p>
          {/* A mistyped address or a mail that never arrives must not lock the page for 30 minutes. */}
          <div>
            <Button type="button" variant="ghost" size="sm" onClick={cancelLink} disabled={busy}>
              换个邮箱或重新发送
            </Button>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="flex flex-col gap-3">
          {accountUnavailable ? (
            <div className="flex flex-col items-start gap-2.5">
              <p className="m-0 text-[13px] text-[var(--m2-ink-2)]" role="status">
                暂时读不到 Mediary Connect 账号信息。
              </p>
              <Button type="button" variant="secondary" size="sm" onClick={retryAccount} disabled={busy}>
                重试
              </Button>
              {/* A payment page opened earlier must stay reachable while the account read fails. */}
              {order ? orderWaiting : null}
            </div>
          ) : (
            <>
              <p className="m-0 text-[13px] text-[var(--m2-ink-2)]">
                {account?.expiresAt
                  ? `当前到期时间：${formatExpiry(account.expiresAt)}`
                  : "选择一段使用时长，付款后继续。"}
              </p>
              {account?.restorable ? (
                <p className="m-0 text-xs text-[var(--m2-accent-text)]">
                  付款后可恢复原地址 {account.restorable.hostname}。
                </p>
              ) : null}
              {!account?.checkoutOpen ? (
                <p className="m-0 text-xs text-[var(--m2-warn)]" role="status">
                  现在暂时不能购买，请稍后再试。
                </p>
              ) : null}
              <div className="flex flex-col gap-2">
                {tiers.map((tier) => (
                  <div
                    key={tier.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-4 py-3"
                  >
                    <span className="flex flex-wrap items-center gap-1.5 text-[13px]">
                      <strong className="font-semibold text-[var(--m2-ink)]">{tier.label}</strong>
                      <span className="m2-tabular text-[var(--m2-ink-2)]">
                        {" "}· {tier.months} 个月 · ¥{tier.price.replace(/\.00$/, "")}
                      </span>
                      {tier.featured ? (
                        <span className="m2-badge m2-badge-ok ml-1 text-[11px]">推荐</span>
                      ) : null}
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      onClick={() => buy(tier.id)}
                      disabled={busy || !account?.checkoutOpen || order !== null}
                    >
                      微信支付
                    </Button>
                  </div>
                ))}
              </div>
              {props.compact && account?.endpoint ? (
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setStep(5)}
                    disabled={busy}
                  >
                    重新接入
                  </Button>
                </div>
              ) : null}
              {order ? orderWaiting : null}
            </>
          )}
        </div>
      ) : null}

      {step === 4 ? (
        account?.restorable ? (
          <div className="flex max-w-[500px] flex-col items-start gap-3">
            <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
              你的专属地址 <strong className="text-[var(--m2-ink)]">{account.restorable.hostname}</strong> 还为你保留着。恢复后再接入一次即可。
            </p>
            <Button variant="primary" size="sm" type="button" onClick={restore} disabled={busy}>
              恢复原地址
            </Button>
          </div>
        ) : (
          <div className="flex max-w-[520px] flex-col items-start gap-2.5">
            <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
              给这台实例选一个专属名字，最终地址是「名字.mediaryconnect.app」。
            </p>
            <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
              <input
                className="m2-input flex-1"
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                placeholder="例如 family"
                aria-label="专属名字"
              />
              <span className="shrink-0 font-mono text-xs text-[var(--m2-ink-3)]">.mediaryconnect.app</span>
            </div>
            <p className="m-0 text-xs text-[var(--m2-ink-3)]">
              小写字母、数字、连字符；不以连字符开头或结尾；1 到 32 个字符
            </p>
            <p className="m-0 text-xs text-[var(--m2-ink-3)]">
              选定后不可更改、永久保留（到期也不会被别人拿走）。
            </p>
            {slugCheck ? (
              <p
                className={`m-0 text-xs font-medium ${
                  slugCheck.available ? "text-[var(--m2-accent-text)]" : "text-[var(--m2-danger)]"
                }`}
                role="status"
              >
                {slugCheck.available ? "这个名字可以用。" : connectSlugReasonText(slugCheck.reason)}
              </p>
            ) : null}
            {slugCheck?.suggestions?.length ? (
              <p className="m-0 text-xs text-[var(--m2-ink-2)]">
                可以试试：{slugCheck.suggestions.join("、")}
              </p>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              type="button"
              onClick={provision}
              disabled={busy || !slugCheck?.available || slugCheck.slug !== slug.trim().toLowerCase()}
            >
              确定
            </Button>
          </div>
        )
      ) : null}

      {step === 5 ? (
        <div className="flex max-w-[540px] flex-col items-start gap-3">
          {!props.multiUser && passwordSet === "unknown" ? (
            // A failed read is not "no password": do not offer first-time setup, but keep 接入 off.
            <p className="m-0 text-xs leading-relaxed text-[var(--m2-warn)]" role="status">
              暂时读不到访问密码的状态（数据库读取失败），请稍后刷新页面再接入。
            </p>
          ) : null}
          {!props.multiUser && passwordSet === false ? (
            <div className="m2-card-subtle flex w-full flex-col gap-2.5">
              <strong className="text-[13px] font-semibold text-[var(--m2-ink)]">先设置访问密码</strong>
              <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                远程访问的门禁就是这个密码。第一次设置请在局域网里完成。
              </p>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  setAccessPassword();
                }}
                className="flex flex-col gap-2 sm:flex-row sm:items-center"
              >
                <input
                  className="m2-input flex-1 bg-[var(--m2-paper-1)]"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="至少 6 位"
                  aria-label="访问密码"
                  minLength={6}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  type="submit"
                  disabled={busy || password.length < 6}
                  className="shrink-0 self-start sm:self-auto"
                >
                  设置密码
                </Button>
              </form>
            </div>
          ) : null}
          <Button
            variant="primary"
            size="sm"
            type="button"
            onClick={bind}
            disabled={busy || tunnelStarting || (!props.multiUser && passwordSet !== true)}
          >
            {tunnelStarting ? "正在启动隧道…" : props.compact ? "重新接入" : "接入"}
          </Button>
          {fallbackCommand ? (
            <div className="m2-card-subtle flex w-full flex-col gap-2.5">
              <p className="m-0 text-xs leading-relaxed text-[var(--m2-ink-2)]">
                这台机器的更新助手还不支持一键接入（或没有装）。在部署目录（有 docker-compose.yml 的那个文件夹）运行下面这条命令完成接入，15 分钟内有效：
              </p>
              <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-all rounded-xl border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-3 font-mono text-xs text-[var(--m2-ink)]">
                {fallbackCommand}
              </pre>
              <div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void copyText(fallbackCommand).then((ok) =>
                      setNotice(
                        ok
                          ? { text: "已复制。", tone: "success" }
                          : { text: "复制没成功，请手动选中命令复制。", tone: "danger" },
                      ),
                    )
                  }
                >
                  复制命令
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Failures interrupt (alert); progress and success are announced politely (status). */}
      {notice ? (
        <p
          role={notice.tone === "danger" ? "alert" : "status"}
          className={`mt-3 mb-0 text-xs leading-relaxed ${
            notice.tone === "danger"
              ? "text-[var(--m2-danger)]"
              : notice.tone === "success"
                ? "text-[var(--m2-accent-text)]"
                : "text-[var(--m2-ink-2)]"
          }`}
        >
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}
