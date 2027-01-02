"use client";

import { useEffect, useState, type FormEvent } from "react";
import { ArrowRight, Eye, EyeOff, Globe2, LoaderCircle } from "lucide-react";
import { MediaryWordmark } from "../../components/mediary-brand";
import { Button } from "../../components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../components/ui/dialog";
import "./login.css";

type GateEntry = "opentunnel" | "proxy" | "lan" | null;

function gateHeading(state: "unknown" | "setup" | "ready", locked: boolean): string {
  if (state === "unknown") return "暂时无法确认访问状态";
  if (state === "setup") return "尚未设置访问密码";
  return locked ? "此浏览器已锁定" : "解锁影院";
}

function entryLabel(entry: GateEntry): string {
  if (entry === "lan") return "局域网";
  if (entry === "opentunnel") return "OpenTunnel 公网";
  if (entry === "proxy") return "自建反代";
  return "公网访问";
}

export default function LoginPage() {
  const [state, setState] = useState<"loading" | "unknown" | "setup" | "ready">("loading");
  const [entry, setEntry] = useState<GateEntry>(null);
  const [visible, setVisible] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    const clearLegacy = () => {
      if (location.hash.startsWith("#pair=")) history.replaceState(history.state, "", location.pathname + location.search);
    };
    clearLegacy();
    window.addEventListener("hashchange", clearLegacy);
    setLocked(new URLSearchParams(location.search).has("locked"));
    const controller = new AbortController();
    void fetch("/api/auth/bootstrap", { cache: "no-store", signal: controller.signal })
      .then(async res => {
        const data = await res.json();
        if (!res.ok || typeof data.passwordSet !== "boolean") throw Error();
        if (data.authenticated === true) return location.replace("/");
        const lan = data.remote === false && data.entry === "lan" && data.passwordSet;
        if (data.remote === false && !lan) return location.replace("/");
        setEntry(lan ? "lan" : data.entry === "opentunnel" || data.entry === "proxy" ? data.entry : null);
        setState(data.passwordSet ? "ready" : "setup");
      }).catch(() => { if (!controller.signal.aborted) { setEntry(null); setState("unknown"); } });
    return () => { controller.abort(); window.removeEventListener("hashchange", clearLegacy); };
  }, []);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
        body: JSON.stringify({ password: data.get("password"), remember: data.get("duration") === "30d" }),
      });
      const result = await response.json();
      if (response.ok && result.ok === true) return location.replace("/");
      setError(result.error || "解锁失败，请重试。");
    } catch { setError("暂时无法连接影院，请重试。"); }
    setBusy(false);
  }

  return <main className="m2-gate">
    <div className="gate-sky" aria-hidden="true" />
    <header><MediaryWordmark /></header>
    <section className="gate-content" aria-labelledby="gate-heading">
      {state === "loading" ? <LoaderCircle className="animate-spin" aria-label="正在确认访问状态" /> : <>
        <div className="entry-line"><Globe2 size={15} />{entryLabel(entry)}</div>
        <h1 id="gate-heading">{gateHeading(state, locked)}</h1>
        {state !== "ready" ? <>
          <p className="gate-note">{state === "setup"
            ? "请从本机、局域网或 Tailscale 私网打开主机，在「设置 → 系统与更新 → 访问密码与浏览器」中设置实例访问密码，然后刷新本页。"
            : "请检查主机连接后重试。"}</p>
          <Button className="mt-5" variant="secondary" onClick={() => location.reload()}>重新检查</Button>
        </> : <form className="pw" method="post" autoComplete="on" onSubmit={unlock}>
          <div className="password-label"><label htmlFor="instance-password">实例访问密码</label>
            <button type="button" className="recovery" onClick={() => setRecovery(true)}>忘记密码？</button></div>
          <div className="pw-line">
            <input name="password" id="instance-password" className="m2-input" type={visible ? "text" : "password"}
              placeholder="输入访问密码" required autoComplete="current-password" autoCapitalize="none" autoCorrect="off"
              spellCheck={false} onInput={() => setError("")} aria-invalid={!!error} aria-describedby={error ? "error" : undefined} />
            <button type="button" onClick={() => setVisible(!visible)} aria-pressed={visible} aria-label={visible ? "隐藏密码" : "显示密码"}>
              {visible ? <EyeOff size={19} /> : <Eye size={19} />}
            </button>
          </div>
          {error && <p className="field-error" role="alert" id="error">{error}</p>}
          <fieldset className="keep"><legend className="sr-only">解锁时长</legend>
            <label><input type="radio" name="duration" value="8h" defaultChecked={entry !== "lan"} />本次访问（最长 8 小时）</label>
            <label><input type="radio" name="duration" value="30d" defaultChecked={entry === "lan"} />在此浏览器保留 30 天</label>
          </fieldset>
          <Button type="submit" className="cta" disabled={busy}>{busy ? "正在解锁…" : "解锁此浏览器"}<ArrowRight size={17} /></Button>
        </form>}
      </>}
    </section>
    <Dialog open={recovery} onOpenChange={setRecovery}>
      <DialogContent className="max-w-md p-6">
        <DialogTitle className="m2-card-title">忘记访问密码？</DialogTitle>
        <DialogDescription className="m2-card-note my-4">请在主机部署目录运行 <code>docker compose exec web node scripts/reset-password.mjs</code> 生成新密码。所有已登录浏览器都需要重新解锁。</DialogDescription>
        <Button onClick={() => setRecovery(false)}>知道了</Button>
      </DialogContent>
    </Dialog>
  </main>;
}
