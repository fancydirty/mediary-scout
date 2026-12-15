"use client";

import { useEffect, useState, useTransition } from "react";
import { MediaryWordmark } from "../../components/mediary-brand";
import { LoaderCircle, ShieldAlert } from "lucide-react";
import { Button } from "../../components/ui/button";

/**
 * Single-user LAN password setup and password-only remote login.
 *
 * 单用户 + 尚未设密码（`singleUser && passwordSet === false`）是**设置密码**屏。
 * 表单打 `POST /api/auth/password`：该端点在「还没有密码」时不要求认证、但**只接受
 * 局域网请求**（见 app/api/auth/password/route.ts），设置成功后再登录换取 session。
 * 经隧道来的外网访客不能做第一次设置，所以只给说明、不给表单。
 */
export default function LoginPage() {
  const [password, setPassword] = useState("");
  const [pair, setPair] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [bootstrap, setBootstrap] = useState<{
    singleUser?: boolean;
    passwordSet?: boolean;
    remote?: boolean;
    browserPairing?: boolean;
  } | null>(null);

  // 读完 bootstrap 之前不渲染表单：否则外网访客（以及服务端渲染出的首屏）会先看到一个
  // 登录/设密码表单，等状态回来才换成「回局域网设置」的说明。读失败时照旧给登录表单——
  // 第一次设置在服务端只认局域网，外网提交会被拒并给出同样的说明。
  const [bootstrapLoaded, setBootstrapLoaded] = useState(false);

  useEffect(() => {
    // A fragment is never sent in HTTP requests or access logs. Remove it before exchanging it.
    const code = /^#pair=([a-zA-Z0-9_-]{43})$/.exec(location.hash)?.[1];
    if (code) {
      window.history.replaceState(window.history.state, "", location.pathname);
      setPair(code);
    }
    fetch("/api/auth/bootstrap")
      .then((res) => res.json())
      .then((data) => setBootstrap(data))
      .catch(() => setBootstrap(null))
      .finally(() => setBootstrapLoaded(true));
  }, []);

  // 单用户且还没有密码 → 设置密码屏（而不是登录屏）。
  const settingPassword = bootstrap?.passwordSet === false;

  /** 首次设置访问密码，然后立刻用它登录换 session，最后回媒体库。 */
  const submitNewPassword = () => {
    setError(null);
    startTransition(async () => {
      try {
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
      } catch {
        setError("网络连接失败，请重试。");
      }
    });
  };

  const submit = () => {
    setError(null);
    startTransition(async () => {
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "", password }),
        });
        if (res.ok) {
          window.location.href = "/";
          return;
        }
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? "操作失败，请重试。");
      } catch {
        setError("网络连接失败，请重试。");
      }
    });
  };

  const title = !settingPassword ? "输入密码" : "设置访问密码";
  const note = settingPassword
    ? "设置后，从外网访问需要登录。局域网内依然免登录。"
    : bootstrap?.browserPairing
      ? "也可以在家里的巡影打开「设置 → 播放 → 远程访问」，用手机扫码登录。"
      : "这台实例已设置访问密码。局域网内无需登录，从外网访问需要输入密码。";
  const buttonText = settingPassword ? "设置密码并进入" : "进入";

  const brandHeader = (
    <div className="mb-6 flex flex-col items-center gap-2">
      <MediaryWordmark />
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

  if (pair && bootstrap?.browserPairing && bootstrap.passwordSet === true) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-[var(--m2-paper)] px-5 py-12">
        <section className="m2-card w-full max-w-[420px] p-6 text-center sm:p-8">
          {brandHeader}
          <h1 className="m-0 text-xl font-semibold">在此浏览器登录？</h1>
          <p className="my-4 text-sm leading-relaxed text-[var(--m2-ink-2)]">
            此浏览器可以访问你的私人影院，登录保留 30 天。请仅在自己的设备上确认。
          </p>
          <Button type="button" variant="primary" className="w-full" disabled={isPending} onClick={() => {
            startTransition(async () => {
              try {
                const res = await fetch("/api/auth/pair", {
                  method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ code: pair }),
                });
                if (res.ok) { location.replace("/"); return; }
                setError("登录码已失效，请重新扫码或使用访问密码。");
              } catch { setError("暂时无法连接，请重新扫码或使用访问密码。"); }
              setPair("");
            });
          }}>{isPending ? "登录中…" : "确认登录"}</Button>
          <Button type="button" variant="ghost" className="mt-2 w-full" disabled={isPending}
            onClick={() => setPair("")}>用密码登录</Button>
        </section>
      </main>
    );
  }

  const lanOnly = bootstrap?.passwordSet === false && bootstrap.remote === true
    ? { title: "请回到局域网设置访问密码", note: "第一次设置访问密码只能在局域网内完成。请在家里的网络打开这台机器的局域网地址；设置后即可从外网使用密码登录。" }
    : null;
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
              minLength={settingPassword ? 6 : undefined}
              required
              autoComplete={
                settingPassword ? "new-password" : "current-password"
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


      </div>
    </main>
  );
}
