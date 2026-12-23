"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, ChevronRight, Mail, MonitorSmartphone, RefreshCw, ShieldCheck, X } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import type { AccountView, DriveChoice } from "../../lib/sync/v2-actions";
import type { SyncDriveCredentialMode } from "../../lib/sync-types";
import { EmailCode } from "./sync-otp";
import { QuickLoginCode, QuickLoginScanner } from "./quick-login";
import { submitSyncRequest, useCinemaAccount, type SyncScreen } from "./sync-client";
import { SyncRoster } from "./sync-roster";

const providers: Record<string, string> = { pan115: "115", quark: "夸克", uc: "UC", guangya: "光鸭", pan123: "123", tianyi: "天翼" };
type Modes = Record<string, SyncDriveCredentialMode>;
export function driveName(d: DriveChoice) {
  const brand = providers[d.provider] ?? d.provider;
  return d.label && !d.label.includes(brand) ? brand + " · " + d.label : d.label || brand;
}
export function DriveChoices({ drives, modes, choose, disabled }: {
  drives: DriveChoice[]; modes: Modes; choose: (id: string, mode: SyncDriveCredentialMode) => void; disabled: boolean;
}) {
  if (!drives.length) return <p className="m2-pref-note">本机暂未登录网盘。以后连接时可以单独选择登录方式。</p>;
  return <div className="m2-sync-drives divide-y divide-rule-subtle">
    {drives.map(d => <label className="m2-pref-row" key={d.storageId}>
      <span>{driveName(d)}
        {d.provider === "pan123" && <small className="m2-pref-note">多地同时登录可能使其他设备掉线。</small>}
      </span>
      <select className="m2-select" aria-label={driveName(d) + "登录方式"} value={modes[d.storageId] ?? d.mode} disabled={disabled}
        onChange={e => choose(d.storageId, e.currentTarget.value as SyncDriveCredentialMode)}>
        <option value="synced">组内共用</option><option value="local_override">仅本机登录</option>
      </select>
    </label>)}
  </div>;
}

export function leaveLabel({ hasLocalLibrary, hasLocalDrives, role, surface }: {
  hasLocalLibrary: boolean; hasLocalDrives: boolean; role: string; surface: string;
}) {
  if (surface === "mobile") return "退出登录";
  if (role === "host") return "退出同步组";
  if (role === "standalone") return "退出登录";
  if (hasLocalLibrary) return "退出影院，回到原来的单机片库";
  return hasLocalDrives ? "退出影院，保留本机网盘" : "退出影院，转为全新免费单机";
}

function Summary({ title, children, body }: { title: string; children: ReactNode; body: ReactNode }) {
  return <><DialogTitle>{title}</DialogTitle><DialogDescription>{body}</DialogDescription>{children}</>;
}

function Receipt() {
  const { run, busy, close, refresh, error, account } = useCinemaAccount();
  const [result, setResult] = useState(account?.deletion);
  const done = result === "done";
  const [sequence, advance] = useState(0);
  async function check() {
    const reply = await run({ op: "deletion-status" });
    if (reply?.deletion) setResult(reply.deletion);
    advance(n => n + 1);
  }
  useEffect(() => {
    if (done || error || busy || sequence >= 10) return;
    const timer = setTimeout(() => { void check(); }, Math.min(1500 * 2 ** sequence, 15000));
    return () => clearTimeout(timer);
  }, [done, error, busy, sequence]);
  return <Summary title={done ? "账号已注销" : result ? "注销请求已受理" : "正在核对注销回执"} body={done
    ? "云端副本已清除。网盘原片和电脑本地片库不受影响。"
    : result ? "所有设备已断开，正在清理云端副本。可以随时从本机设置查看清理进度。"
      : "正在查询原请求的状态，确认前请勿重复提交。"}>
    <Button className="w-full" disabled={!!busy} onClick={() => {
      if (done) { close(); refresh(); } else void check();
    }}>{done ? "返回登录" : "查看清理进度"}</Button>
  </Summary>;
}

type Step = SyncScreen | "otp" | "merge" | "final" | "waiting";
function Flow({ start, onStep }: { start: SyncScreen; onStep?: (step: Step) => void }) {
  const { summary: s, account, run, busy, close, open, refresh, clearMessage, error } = useCinemaAccount();
  const [step, changeState] = useState<Step>(start);
  const change = (next: Step) => { changeState(next); onStep?.(next); };
  const [email, edit] = useState("");
  const [resendAt, resend] = useState(0);
  const [modes, setModes] = useState<Modes>({});
  const [consentedSignature, setConsentedSignature] = useState<string | null>(null);
  const [openedCheckout, setOpenedCheckout] = useState(false);
  const wasPendingAccount = useRef(false);
  const [plan, select] = useState<"handoff" | "takeover" | "replace">(start === "replace" ? "replace" : "handoff");
  const [preview, setPreview] = useState<AccountView["preview"]>();
  const [link, setLink] = useState("");
  const proof = useRef<{ id: string; scope: string } | null>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const read = start === "consent" || start === "wipe" || start === "delete" || start === "switch" || start === "replace" ||
    start === "account" || start === "roster";
  const active = useRef(true);
  const disabled = !!busy;

  useEffect(() => {
    if (account?.accountState === "wiping" || account?.accountState === "preparing") {
      wasPendingAccount.current = true;
    }
  }, [account?.accountState]);

  useEffect(() => {
    active.current = true;
    const timer = setTimeout(() => {
      if (read && (!account || start === "roster")) void run({ op: start === "roster" ? "roster" : "read" });
      if (start === "checkout") void checkout();
    }, 0);
    return () => {
      active.current = false;
      clearTimeout(timer);
      const issued = proof.current;
      if (issued) void submitDiscard(issued);
    };
  }, []);

  useEffect(() => {
    if (step === "final" || step === "delete" || step === "wipe" || step === "leave") safe.current?.focus();
  }, [step, disabled]);

  if (!s) return null;
  const mobile = s.surface === "mobile";
  const remove = start === "delete";
  const sensitive = remove || start === "wipe" || start === "switch" || start === "replace";
  const purpose = remove ? "delete_account" : start === "wipe" ? "wipe_cinema" : "switch_host";
  const drives = account?.drives ?? [];
  const choices = Object.fromEntries(drives.map(d => [d.storageId, modes[d.storageId] ?? d.mode]));
  const driveSignature = JSON.stringify(drives.map(d => [d.storageId, choices[d.storageId]]).sort(([a], [b]) => a!.localeCompare(b!)));
  const driveIdsKey = JSON.stringify(drives.map(d => d.storageId).sort());
  const consent = consentedSignature !== null && consentedSignature === driveSignature;
  const home = (data: AccountView) => {
    if (data.enabled && data.phase === "mounted") {
      if (window.location.pathname === "/welcome") window.location.replace("/");
      else { close(); refresh(); }
    }
  };
  const cancel = async () => {
    if (step === "merge" || s.phase === "preview") {
      if (!await run({ op: "cancel" })) return;
    }
    close();
  };

  async function send() {
    const data = await run(sensitive ? { op: "challenge", purpose } : { op: "send", email: email.trim() });
    if (!data || !active.current) return;
    const waitMs = data.resendAt && data.serverNow ? Math.max(0, data.resendAt - data.serverNow) : 60_000;
    resend(Date.now() + waitMs);
    change("otp");
  }

  async function verify(code: string) {
    if (sensitive && purpose !== "switch_host") {
      const data = await run({ op: "verify-intent", purpose, code });
      if (!data?.proof) return;
      const issued = { id: data.proof, scope: data.scope };
      if (!active.current) { await submitDiscard(issued); return; }
      proof.current = issued;
      change("final");
    } else if (sensitive) {
      const result = await run({ op: "switch", mode: plan, confirm: true, code });
      if (result) home(result);
    } else {
      const data = await run({ op: "verify", code });
      if (!data || !active.current) return;
      if (data.enabled) {
        const checked = await run({ op: "check" });
        if (checked) { close(); refresh(); }
        else if (active.current) change("account");
      } else if (mobile) { close(); refresh(); }
      else change(data.accountState === "wiping" || data.accountState === "preparing" ? "waiting" : "consent");
    }
  }

  async function confirm() {
    if (!proof.current) return;
    const result = await run({ op: remove ? "delete-account" : "wipe", confirm: true, proof: proof.current.id });
    if (!result) return;
    proof.current = null;
    if (remove) { open("receipt"); refresh(); }
    else { close(); refresh(); }
  }

  async function checkout() {
    const data = await run({ op: "checkout" });
    if (!data?.checkout || !active.current) return;
    if (!/^https:\/\/sync(?:-test)?\.mediaryscout\.app\/checkout$/.test(data.checkout) || !data.mayBill) return;
    if (!data.enabled && data.passEnd && data.passEnd > data.serverNow) { change("consent"); return; }
    setOpenedCheckout(true);
    setLink(data.checkout);
    change("checkout");
  }

  async function join(data: AccountView) {
    const unjoinedWithLocal = !data.enabled && (data.hasLocalLibrary || data.hasLocalDrives);
    if (data.hasCinema && !unjoinedWithLocal && (data.surface === "nas" || data.accountState === "needs_host")) {
      open("switch");
      return;
    }
    const result = await run(data.hasCinema ? { op: "preview", driveModes: choices } : { op: "start", driveModes: choices });
    if (!result || !active.current) return;
    if (result.preview) {
      const nextDriveIdsKey = JSON.stringify(result.preview.drives.map(d => d.id).sort());
      if (consentedSignature !== null && nextDriveIdsKey !== driveIdsKey) {
        setConsentedSignature(null);
        setPreview(undefined);
        change("consent");
        return;
      }
      setPreview(result.preview);
      change("merge");
    } else home(result);
  }

  async function recheck() {
    const result = await run({ op: "check" });
    if (!result) return;
    if (result.enabled) { if (result.access.view === "cinema") { close(); refresh(); } return; }
    if (result.accountState === "wiping" || result.accountState === "preparing") {
      wasPendingAccount.current = true;
      change("waiting");
      return;
    }
    if ((result.passEnd ?? 0) > result.serverNow) {
      if (consent) await join(result);
      else change("consent");
    } else if (wasPendingAccount.current && !openedCheckout) {
      wasPendingAccount.current = false;
      change("consent");
    } else change("waiting");
  }

  const cancelButton = (title: string) => <button type="button" ref={safe} className="m2-sync-safe"
    disabled={disabled} onClick={() => void cancel()}>{title}</button>;
  const safeAction = remove ? "保留账号" : "取消";
  switch (step) {
    case "quick": return <QuickLoginCode />;
    case "receipt": return <Receipt />;
    case "scan": return <QuickLoginScanner busy={disabled} onEmail={() => open("email")} onTicket={ticket => {
      void run({ op: "redeem", ticket }).then(data => {
        if (!data || !active.current) return;
        if (data.preview) { setPreview(data.preview); change("merge"); }
        else home(data);
      });
    }} />;
    case "retain": return <Summary title="先保留这台设备的片库" body="检测到旧开发版同步配置。片库和网盘仍在本机，旧云端副本无法通过邮箱恢复。确认后将停用旧连接，之后可用邮箱重新加入或新建影院。">
      <Button className="w-full" disabled={disabled} onClick={async () => {
        if (await run({ op: "retain-local", confirm: true })) { refresh(); change("email"); }
      }}>保留本机片库并继续</Button>
      {cancelButton("暂不处理")}
    </Summary>;
    case "email": return <form onSubmit={e => { e.preventDefault(); void send(); }}>
      <DialogTitle>用邮箱登录</DialogTitle>
      <DialogDescription>{mobile ? "输入电脑或 NAS 主机上使用的邮箱。" : s.enabled ? "请验证这座影院的持有人邮箱。"
        : "首次使用会创建账号。已有影院请用同一个邮箱登录，接着看之前的片库。"}</DialogDescription>
      <label className="m2-field-label" htmlFor="cinema-email">邮箱地址</label>
      <input className="m2-input mb-5 w-full" id="cinema-email" autoComplete="email" type="email" inputMode="email" maxLength={254}
        placeholder="name@example.com" required autoFocus disabled={disabled} value={email} onChange={e => edit(e.currentTarget.value)} />
      <Button type="submit" className="w-full" disabled={!email.trim() || disabled}><Mail size={17} />发送验证码</Button>
    </form>;
    case "otp": return <EmailCode address={sensitive ? account?.email ?? "当前邮箱" : email} busy={disabled} resendAt={resendAt}
      onVerify={code => void verify(code)} onResend={() => void send()} onSwap={sensitive ? undefined : () => { clearMessage(); change("email"); }} />;
    case "consent": {
      const paid = (account?.passEnd ?? 0) > (account?.serverNow ?? 0);
      return <Summary title="确认同步范围" body="共享片库、进度和 Cue 偏好。巡影托管影院密钥。原始聊天、附件和私网连接器留在本机。">
        <DriveChoices drives={drives} modes={modes} disabled={disabled} choose={(id, mode) => { setModes({ ...modes, [id]: mode }); setConsentedSignature(null); }} />
        <p className="m2-pref-note">组内共用的登录可用于其他设备播放。仅本机登录的凭证不会上传。</p>
        <label className="m2-sync-confirm"><input type="checkbox" checked={consent} disabled={disabled || !account}
          onChange={e => setConsentedSignature(e.currentTarget.checked ? driveSignature : null)} />我已核对每个网盘，同意按以上范围同步</label>
        <Button disabled={!consent || !account || disabled} className="w-full" onClick={() => {
          if (account && paid) void join(account); else void checkout();
        }}>{!paid ? "前往开通通行证" : account?.hasCinema ? "继续连接影院" : "将这台设为影院主机"}</Button>
        {cancelButton("暂不加入")}
      </Summary>;
    }
    case "merge": {
      if (!preview) return null;
      const finish = async (choice: "merge" | "cloud-only") => {
        const result = await run({ op: "join", choice, revision: preview.revision, driveModes: choice === "merge" ? choices : {} });
        if (result) home(result);
      };
      return <Summary title="保留这台电脑的片库" body={<>本机 {preview.local} 部，影院 {preview.remote} 部，其中 {preview.overlap} 部相同。退出影院后可以恢复原库。</>}>
        {s.holder && <button className="m2-cinema-choice" disabled={disabled} onClick={() => void finish("merge")}>
          <span>合并片库<span className="m2-pref-note">合并后共 {preview.merged} 部。保留双方片源，冲突时优先使用影院进度。</span></span><ChevronRight size={18} /></button>}
        <button className="m2-cinema-choice" disabled={disabled} onClick={() => void finish("cloud-only")}>
          <span>仅使用云端片库<span className="m2-pref-note">原库留在本机，不上传任何本机作品。</span></span><ChevronRight size={18} /></button>
        {error && <button className="m2-sync-safe" onClick={async () => {
          const result = await run({ op: "preview" });
          if (!result || !active.current) return;
          if (!result.preview) {
            setPreview(undefined);
            home(result);
            return;
          }
          const nextDriveIdsKey = JSON.stringify(result.preview.drives.map(d => d.id).sort());
          if (nextDriveIdsKey !== JSON.stringify(preview.drives.map(d => d.id).sort())) {
            setConsentedSignature(null);
            setPreview(undefined);
            change("consent");
            return;
          }
          setPreview(result.preview);
        }}>刷新预览</button>}
        {cancelButton("暂不加入")}
      </Summary>;
    }
    case "checkout": case "waiting": {
      const wiping = account?.accountState === "wiping";
      const missingLink = step === "checkout" && !link && !busy;
      let heading = "尚未核实付款";
      let description: ReactNode = "完成后重新检查状态即可，请勿重复下单。";
      if (step === "checkout") {
        heading = "同步通行证";
        description = missingLink
          ? "暂时无法打开结账页，请重新获取。"
          : <>请在结账页使用同一邮箱 <strong>{account?.email}</strong>，核单后回到这里。月卡 ¥10 / 30 天，年卡 ¥68 / 365 天。一次付清，不自动续费。</>;
      } else if (wiping) {
        heading = "正在清理云端副本";
        description = "旧云端副本无法恢复，请等清理完成后再继续。";
      } else if (account?.accountState === "preparing") {
        heading = "等主机准备好";
      }
      return <Summary title={heading} body={description}>
        {link && <Button asChild className="w-full"><a href={link} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">打开结账页 <ArrowUpRight size={16} /></a></Button>}
        {missingLink && <Button className="w-full" disabled={disabled} onClick={() => void checkout()}>重新获取结账页</Button>}
        <Button className="mt-3 w-full" variant="secondary" disabled={disabled} onClick={() => void recheck()}><RefreshCw size={16} />重新检查状态</Button>
      </Summary>;
    }
    case "roster": return <Summary title="影院设备" body="先移除一台不再使用的设备，随后重新检查。">
      {account && <SyncRoster status={account} />}
      <Button variant="secondary" className="mt-4 w-full" disabled={disabled} onClick={() => open("consent")}>继续连接影院</Button>
      {s.holder && <button className="m2-sync-safe" onClick={() => open("replace")}>替换失联的主机</button>}
    </Summary>;
    case "account": return <Summary title="账号与同步" body={s.holder ? account?.email ?? "邮箱登录" : "快捷登录 · 观影设备"}>
      {s.holder && <button className="m2-sync-danger" onClick={() => open("delete")}>注销账号</button>}
      <button className="m2-sync-safe" onClick={() => open("leave")}>退出登录</button>
      <button className="m2-sync-safe" onClick={() => open("privacy")}>数据与隐私</button>
    </Summary>;
    case "switch": case "replace": {
      const blockedByLocal = !s.enabled && (s.hasLocalLibrary || s.hasLocalDrives);
      return <Summary title="将这台设为影院主机？" body={blockedByLocal
        ? "本机已有片库或网盘，无法直接切换为主机。请先退出当前步骤并完成合并预览确认。"
        : "新主机将接手找片和追更。旧主机尚未上传的变化无法找回，仅在原机登录的网盘和私网连接器需要重新连接。"}>
        {!blockedByLocal && start === "switch" && s.enabled && <label className="m2-sync-confirm"><input type="checkbox" checked={plan === "takeover"}
          onChange={e => select(e.currentTarget.checked ? "takeover" : "handoff")} />原主机已失联，按上次同步的版本接管</label>}
        {!blockedByLocal && start === "replace" && <p className="m2-pref-note">将移除故障主机并使用它的席位。</p>}
        <Button className="w-full" disabled={disabled || !s.holder || blockedByLocal} onClick={() => {
          if (!s.enabled && start !== "replace") select("takeover");
          void send();
        }}>发送邮箱验证码</Button>
        {cancelButton("取消")}
      </Summary>;
    }
    case "leave": return <Summary title={s.role === "host" ? "主机退出同步组？" : "退出这座影院？"} body={mobile
      ? "只清除这台手机上的共享副本。其他设备上的影院和网盘原片不受影响。"
      : <>{s.role === "host" ? "其他设备将暂停连接，直到设置新主机。" : "本机将清除影院共享副本、缓存和共享登录。"}
        {s.hasLocalLibrary ? "原有片库和独立登录会保留。" : s.hasLocalDrives ? "保留本机独立登录的网盘。" : "退出后回到本机独立使用。"}网盘原片不会删除。</>}>
      <Button className="w-full" variant="danger" disabled={disabled} onClick={async () => {
        const result = await run({ op: "leave" });
        if (result) { close(); if (mobile) refresh(); else window.location.replace("/"); }
      }}>{mobile ? "退出登录" : "确认退出"}</Button>
      {cancelButton("取消")}
    </Summary>;
    case "delete": case "wipe": case "final": {
      const final = step === "final";
      return <div className="m2-sync-decision">
        <DialogTitle>{remove ? final ? "永久注销这个账号？" : "注销巡影同步账号？" : final ? "确认永久清空？" : "清空云端数据？"}</DialogTitle>
        <DialogDescription>
          {final && <><strong>{account?.email}</strong> 已通过验证。此操作无法撤销。<br /></>}
          {remove ? <>将永久删除同步账号和云端片库副本，<br />解绑全部设备，剩余同步时长作废。<br /></>
            : <>所有设备将断开，云端片库、进度、偏好和共享登录会被删除。账号与剩余时长保留。<br /></>}
          <strong>网盘原片和电脑本地片库不受影响。</strong>
        </DialogDescription>
        <p className="m2-pref-note">{final && remove ? "仅依法保留必要的结算凭证。" : "需要重新验证邮箱，再由你最后确认。"}</p>
        <Button className="w-full" variant={final ? "danger" : "secondary"} disabled={disabled || !account?.mayRequestOwnDeletion}
          onClick={() => void (final ? confirm() : send())}>
          {final ? remove ? "确认永久注销" : "确认清空云端数据" : "发送邮箱验证码"}
        </Button>
        {cancelButton(safeAction)}
      </div>;
    }
    case "privacy": case "help": return <Summary title={step === "privacy" ? "数据与隐私" : "登录同一座影院"}
      body={step === "privacy" ? "片库、进度和 Cue 偏好会加密同步。巡影托管影院密钥。原始聊天和附件不参与同步。账号持有人可在「账号与同步」中注销账号。"
        : "使用影院持有人的邮箱登录，或扫描主机「影院设备」中的快捷登录二维码。二维码仅用于登录。"}>
      <Button onClick={close} className="w-full"><ShieldCheck size={16} />知道了</Button>
    </Summary>;
    default: return null;
  }
}

async function submitDiscard(issued: { id: string; scope: string }) {
  await submitSyncRequest({ op: "discard-intent", proof: issued.id }, issued.scope);
}

export function SyncDialogs() {
  const { screen, summary, trigger, close, open, run, busy, error, notice } = useCinemaAccount();
  const [step, setStep] = useState<Step | null>(screen);
  useEffect(() => { setStep(screen); }, [screen]);
  if (!screen) return null;
  const dismiss = async () => {
    if (busy && step !== "quick" && !(step === "scan" && busy !== "redeem")) return;
    if ((step === "merge" || summary?.phase === "preview") && !await run({ op: "cancel" })) return;
    close();
  };
  return <Dialog open onOpenChange={value => { if (!value) void dismiss(); }}>
    <DialogContent className={`m2-sync-sheet m2-sync-${screen}`}
      onCloseAutoFocus={e => { e.preventDefault(); trigger()?.focus(); }}
      onOpenAutoFocus={e => {
        const safe = (e.currentTarget as HTMLElement).querySelector<HTMLElement>(".m2-sync-safe");
        if (safe) { e.preventDefault(); safe.focus(); }
      }}>
      <Flow key={screen} start={screen} onStep={setStep} />
      <button className="m2-sync-close" aria-label="关闭" type="button" onClick={() => void dismiss()}><X size={18} /></button>
      {error && <p role="alert" className="m2-sync-error">{error}</p>}
      {error && summary?.holder && summary.hasCinema && !summary.enabled && screen !== "roster" && <button type="button" onClick={() => {
        open("roster");
      }} className="m2-sync-safe"><MonitorSmartphone size={16} />查看设备</button>}
      {notice && <p role="status" className="m2-sync-feedback"><Check size={15} />{notice}</p>}
    </DialogContent>
  </Dialog>;
}
