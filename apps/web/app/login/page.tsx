"use client";

import { useEffect, useState, useTransition } from "react";
import { HelpCircle, LoaderCircle, Play, ShieldAlert } from "lucide-react";
import { remoteFirstSetupNotice } from "../../lib/remote-access-copy";
import { Button } from "../../components/ui/button";

/**
 * §7 P1 login / register, with a context-aware CLAIM screen. Only reachable when
 * MEDIA_TRACK_MULTI_USER=1. On an UNCLAIMED instance (`/api/auth/bootstrap` →
 * needsClaim) the page becomes a claim screen: it registers the first user, which
 * adopts the seeded acct_default (keeping any existing library), and the copy makes
 * that explicit (接管 if a library already exists, otherwise 创建站主). Once claimed,
 * it's the normal login + open self-registration.
 *
 * 单用户 + 尚未设密码（`singleUser && passwordSet === false`）是**设置密码**屏。
 * 表单打 `POST /api/auth/password`：该端点在「还没有密码」时不要求认证、但**只接受
 * 局域网请求**（见 app/api/auth/password/route.ts），设置成功后再登录换取 session。
 * 经隧道来的外网访客（bootstrap.remote）不能做第一次设置——设密码和认领站主都一样，
 * 谁先在外网打开地址谁就能把实例变成自己的——所以只给说明、不给表单
 * （remoteFirstSetupNotice）。
 */
export default function LoginPage() {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [whyOpen, setWhyOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [bootstrap, setBootstrap] = useState<{
    needsClaim: boolean;
    hasExistingLibrary: boolean;
    singleUser?: boolean;
    passwordSet?: boolean;
    remote?: boolean;
  } | null>(null);

  // 读完 bootstrap 之前不渲染表单：否则外网访客（以及服务端渲染出的首屏）会先看到一个
  // 登录/设密码表单，等状态回来才换成「回局域网设置」的说明。读失败时照旧给登录表单——
  // 第一次设置在服务端只认局域网，外网提交会被拒并给出同样的说明。
  const [bootstrapLoaded, setBootstrapLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/auth/bootstrap")
      .then((res) => res.json())
      .then((data) => setBootstrap(data))
      .catch(() => setBootstrap(null))
      .finally(() => setBootstrapLoaded(true));
  }, []);

  const claiming = bootstrap?.needsClaim === true;
  // 单用户实例只有 acct_default 一个账号：用户名对最终用户不可见，
  // 只渲染密码框，且没有「创建账号」这回事。
  const singleUser = bootstrap?.singleUser === true;
  // 单用户且还没有密码 → 设置密码屏（而不是登录屏）。
  const settingPassword = singleUser && bootstrap?.passwordSet === false;
  // While unclaimed, only registration (→ adopt acct_default) is possible.
  // 单用户永远是登录（只输密码），没有注册这条路。
  const effectiveMode: "login" | "register" = singleUser ? "login" : claiming ? "register" : mode;

  /** 首次设置访问密码，然后立刻用它登录换 session，最后回媒体库。 */
  const submitNewPassword = () => {
    setError(null);
    startTransition(async () => {
      const res = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? "设置失败，请重试。");
        return;
      }
      // 设完密码，远程这条路仍然需要 session：顺手登录，免得用户再输一次。
      // 登录失败（例如限流）也不算致命——密码已经设好，跳回首页会被引导到登录屏。
      await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "", password }),
      }).catch(() => undefined);
      window.location.href = "/";
    });
  };

  const submit = () => {
    setError(null);
    startTransition(async () => {
      const res = await fetch(`/api/auth/${effectiveMode}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      if (res.ok) {
        window.location.href = "/";
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? "操作失败，请重试。");
    });
  };

  const title = singleUser
    ? bootstrap?.passwordSet
      ? "输入密码"
      : "设置访问密码"
    : claiming
      ? bootstrap?.hasExistingLibrary
        ? "接管这台实例"
        : "创建站主账号"
      : mode === "login"
        ? "登录"
        : "创建账号";
  const note = singleUser
    ? bootstrap?.passwordSet
      ? "这台实例已设置访问密码。局域网内无需登录，从外网访问需要输入密码。"
      : "给这台实例设一个访问密码。局域网内依旧免登录；以后从外网（远程访问）打开时，要输入这个密码才能进来。"
    : claiming
      ? bootstrap?.hasExistingLibrary
        ? "这台实例已有媒体库。设置站主用户名 + 密码来接管它——你的库和网盘都会原样归你。"
        : "你是第一个用户。这个账号将成为站主，拥有管理权限。"
      : mode === "login"
        ? "登录以访问你的私人影院"
        : "创建一个本地账号开始使用";
  const buttonText = settingPassword
    ? "设置密码并进入"
    : singleUser
      ? "进入"
      : claiming
        ? "接管并进入"
        : mode === "login"
          ? "登录"
          : "创建并登录";

  const brandHeader = (
    <div className="mb-6 flex flex-col items-center gap-2">
      <div className="inline-flex items-center gap-2.5">
        <span className="m2-brand-mark" aria-hidden="true">
          <Play size={12} fill="currentColor" strokeWidth={0} />
        </span>
        <span className="m2-brand-word text-lg">巡影</span>
        <span className="text-xs font-medium tracking-wide text-[var(--m2-ink-3)]">Mediary</span>
      </div>
    </div>
  );

  if (!bootstrapLoaded) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-[var(--m2-paper)] px-5 py-12">
        <div
          className="m2-card flex w-full max-w-[420px] flex-col items-center justify-center py-12 text-center shadow-[var(--m2-shadow-overlay)]"
          aria-busy="true"
        >
          {brandHeader}
          <LoaderCircle size={20} className="animate-spin text-[var(--m2-ink-2)]" aria-label="加载中" />
        </div>
      </main>
    );
  }

  const lanOnly = remoteFirstSetupNotice(bootstrap);
  if (lanOnly) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-[var(--m2-paper)] px-5 py-12">
        <div className="m2-card w-full max-w-[420px] text-center shadow-[var(--m2-shadow-overlay)]">
          {brandHeader}
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full border border-[var(--m2-warn)]/40 bg-[var(--m2-warn-soft)] text-[var(--m2-warn)]">
            <ShieldAlert size={20} aria-hidden />
          </div>
          <h1 className="m2-display m-0 mb-2 text-xl font-semibold text-[var(--m2-ink)]">
            {lanOnly.title}
          </h1>
          <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">{lanOnly.note}</p>
        </div>
      </main>
    );
  }

  return (
    <main className="relative flex min-h-[100dvh] items-center justify-center overflow-hidden bg-[var(--m2-paper)] px-5 py-12">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-40 left-1/2 h-[360px] w-[540px] -translate-x-1/2 rounded-full opacity-40 blur-3xl"
        style={{ background: "radial-gradient(circle, var(--m2-accent-soft) 0%, transparent 72%)" }}
      />
      <div className="m2-card relative z-10 w-full max-w-[420px] p-6 sm:p-8 shadow-[var(--m2-shadow-overlay)]">
        {brandHeader}
        <div className="mb-6 text-center">
          <h1 className="m2-display m-0 mb-2 text-2xl font-semibold text-[var(--m2-ink)]">
            {title}
          </h1>
          <p className="m-0 text-[13px] leading-relaxed text-[var(--m2-ink-2)]">
            {note}
          </p>
        </div>

        <form
          className="flex flex-col gap-3.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (settingPassword) {
              submitNewPassword();
            } else {
              submit();
            }
          }}
        >
          {singleUser ? null : (
            <div>
              <label className="m2-field-label" htmlFor="login-username">
                用户名
              </label>
              <input
                id="login-username"
                className="m2-input"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                placeholder="输入用户名"
                aria-label="用户名"
                autoComplete="username"
              />
            </div>
          )}
          <div>
            <label className="m2-field-label" htmlFor="login-password">
              {settingPassword ? "访问密码" : "密码"}
            </label>
            <input
              id="login-password"
              type="password"
              className="m2-input"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={settingPassword ? "设置密码（至少 6 位）" : "输入密码"}
              aria-label={settingPassword ? "设置访问密码" : "密码"}
              autoComplete={
                settingPassword || effectiveMode === "register" ? "new-password" : "current-password"
              }
            />
          </div>
          {error ? (
            <div
              role="alert"
              className="rounded-xl border border-[var(--m2-danger)]/40 bg-[var(--m2-danger-soft)] px-3.5 py-2.5 text-xs leading-relaxed text-[var(--m2-danger)]"
            >
              {error}
            </div>
          ) : null}
          <Button
            type="submit"
            variant="primary"
            size="md"
            disabled={isPending}
            className="mt-1 w-full"
          >
            {isPending ? <LoaderCircle size={15} className="animate-spin" aria-hidden /> : buttonText}
          </Button>
        </form>

        {!claiming && !singleUser && mode === "register" ? (
          <div className="mt-4 text-center">
            <button
              type="button"
              onClick={() => setWhyOpen((open) => !open)}
              aria-expanded={whyOpen}
              className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--m2-ink-3)] transition hover:text-[var(--m2-ink-2)]"
            >
              <HelpCircle size={13} aria-hidden />
              为什么我需要创建账号？
            </button>
            {whyOpen ? (
              <p className="m2-card-subtle mt-2.5 text-left text-xs leading-relaxed text-[var(--m2-ink-2)]">
                这个站点支持<strong className="text-[var(--m2-ink)]">多人共用</strong>。注册账号后，你可以绑定<strong className="text-[var(--m2-ink)]">自己的</strong>网盘，拥有一份只属于你的私人片库——你的获取记录、收藏都与其他用户互不可见。和家人或朋友合用同一个站点时，各自注册、各连各的网盘即可。
              </p>
            ) : null}
          </div>
        ) : null}

        {/* While unclaimed there is nobody to log in as, so hide the toggle.
            Single-user has exactly one account, so registration is meaningless. */}
        {!claiming && !singleUser ? (
          <p className="mt-5 mb-0 text-center text-xs text-[var(--m2-ink-2)]">
            {mode === "login" ? "还没有账号？" : "已有账号？"}{" "}
            <button
              type="button"
              onClick={() => {
                setMode(mode === "login" ? "register" : "login");
                setError(null);
                setWhyOpen(false);
              }}
              className="cursor-pointer border-0 bg-transparent p-0 font-medium text-[var(--m2-accent-text)] hover:underline"
            >
              {mode === "login" ? "创建账号" : "去登录"}
            </button>
          </p>
        ) : null}
      </div>
    </main>
  );
}
