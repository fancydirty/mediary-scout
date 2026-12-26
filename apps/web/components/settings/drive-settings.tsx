"use client";

import { useEffect, useState, useTransition } from "react";
import { ChevronRight, Info, Plus, QrCode, Radio } from "lucide-react";
import { settingsDriveAnchorAction, testStorageConnectionAction, unbindStorageAction } from "../../app/actions";
import { runAction } from "../../lib/run-action";
import { useRouter } from "../../lib/use-router";
import { BrandChoices, DriveIcon, DriveLogin, brands, type DriveBrand } from "../add-drive-brand-tabs";
import { Button } from "../ui/button";
import { markSettingsTrigger } from "./sync-ui";
import { Row, SettingsDialog, State } from "./companion-ui";

export type SettingsDrive = {
  id: string; provider: DriveBrand; account: string; capacity: string; percent: number | null;
  frozen: boolean; provisioned: boolean;
};

function isSpaceTight(percent: number | null): boolean {
  return percent !== null && percent >= 85;
}

function disambiguateDriveAccounts(drives: SettingsDrive[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const drive of drives) {
    const key = `${drive.provider}\0${drive.account}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const drive of drives) {
    const key = `${drive.provider}\0${drive.account}`;
    if ((counts.get(key) ?? 0) > 1) {
      const next = (seen.get(key) ?? 0) + 1;
      seen.set(key, next);
      labels.set(drive.id, `${drive.account} · #${next}`);
    } else {
      labels.set(drive.id, drive.account);
    }
  }
  return labels;
}

function DriveState({ drive }: { drive: SettingsDrive }) {
  if (drive.frozen) return <State tone="warn">重新登录</State>;
  if (!drive.provisioned) return <State tone="warn">目录待建</State>;
  if (drive.percent === 100) return <State tone="warn">空间已满</State>;
  if (isSpaceTight(drive.percent)) return <State tone="warn">空间紧张</State>;
  return <State>就绪</State>;
}

function DriveDetail({ drive, displayAccount, close, refresh }: {
  drive: SettingsDrive; displayAccount: string; close: () => void; refresh: (removed: boolean) => void;
}) {
  const [step, setStep] = useState<"detail" | "login" | "remove">("detail");
  const [busy, start] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const name = brands[drive.provider][0];
  function back() { setStep("detail"); setResult(undefined); }
  function run(remove: boolean) {
    if (busy) return;
    setResult(undefined);
    start(async () => {
      const done = await runAction(
        () => remove ? unbindStorageAction(drive.id) : testStorageConnectionAction(drive.id),
        message => setResult({ ok: false, message }),
      );
      if (!done.ok) return;
      if (!remove || !done.value.ok) setResult(done.value);
      refresh(remove && done.value.ok);
    });
  }
  const receipt = result && <p role={result.ok ? "status" : "alert"} className={result.ok ? "notice ok" : "notice warn"}>
    <Info size={16} aria-hidden />{result.message}
  </p>;
  if (step === "remove") return <SettingsDialog title={"解绑" + name + "？"} confirm
    body={displayAccount + "　·　解绑后将停止使用这个账号，不删除网盘文件。追踪记录会保留，重绑同一账号即可恢复。"}
    onClose={() => { if (!busy) back(); }} footer={<>
      <Button variant="ghost" data-safe disabled={busy} onClick={back}>取消</Button>
      <Button variant="danger" disabled={busy} onClick={() => run(true)}>{busy ? "正在解绑…" : "确认解绑"}</Button>
    </>}>{receipt}</SettingsDialog>;
  if (step === "login") return <SettingsDialog title={"重新登录" + name} back={back} onClose={close}>
    <DriveLogin provider={drive.provider} expected={drive.id} />
  </SettingsDialog>;
  return <SettingsDialog title={name} onClose={close} footer={<>
    <Button variant="ghost" disabled={busy} onClick={() => { setResult(undefined); setStep("remove"); }}>解绑网盘</Button>
    <Button onClick={close}>完成</Button>
  </>}>
    <div className="driver big-drive"><DriveIcon provider={drive.provider} size={43} />
      <div><h4>{name}</h4><small>{displayAccount}　·　{drive.capacity}</small></div><DriveState drive={drive} />
    </div>
    <Row name="测试连接" icon={Radio} disabled={busy} onClick={() => run(false)}>
      {busy && <State busy>测试中</State>}
    </Row>
    <Row name="重新登录" icon={QrCode} disabled={busy} hint="重新绑定同一个网盘账号。" onClick={() => setStep("login")} />
    {receipt ?? (drive.frozen && <p className="notice warn"><Info size={16} aria-hidden />登录已失效。巡检会跳过这个网盘，重新登录后恢复。</p>)}
  </SettingsDialog>;
}

export function DriveSettings({ drives: incoming, envConnected }: { drives: SettingsDrive[]; envConnected: boolean }) {
  const router = useRouter();
  const [unbound, setUnbound] = useState<{ source: SettingsDrive[]; remaining: SettingsDrive[] }>();
  const drives = unbound?.source === incoming ? unbound.remaining : incoming;
  const accountLabels = disambiguateDriveAccounts(drives);
  const [selected, select] = useState<string>();
  const [add, setAdd] = useState<DriveBrand | "choose">();
  const [bookmarkError, setBookmarkError] = useState("");
  const current = drives.find(d => d.id === selected);
  useEffect(() => {
    let active = true;
    const resolveBookmark = () => {
      const hash = window.location.hash;
      if (!hash.startsWith("#drive-")) return;
      let id: string;
      try { id = decodeURIComponent(hash.slice(7)); } catch { return; }
      if (!id || id.length > 256 || document.getElementById("drive-" + id)) return;
      void settingsDriveAnchorAction(id).then(ref => {
        if (active && ref && window.location.hash === hash) {
          const nextHash = "#drive-" + encodeURIComponent(ref);
          if (ref !== id && window.location.hash !== nextHash) {
            window.history.replaceState(
              window.history.state,
              "",
              (window.location.pathname ?? "") + (window.location.search ?? "") + nextHash,
            );
          }
          setBookmarkError("");
          const row = document.getElementById("drive-" + ref);
          row?.focus({ preventScroll: true });
          row?.scrollIntoView({ block: "start" });
          row?.click();
        }
      }, () => {
        if (active && window.location.hash === hash) {
          setBookmarkError("暂时无法定位该网盘，请从列表中手动选择。");
        }
      });
    };
    resolveBookmark();
    window.addEventListener("hashchange", resolveBookmark);
    return () => { active = false; window.removeEventListener("hashchange", resolveBookmark); };
  }, []);
  return <section>
    <div className="setting-heading between"><h2>网盘与片源</h2>
      <Button variant="secondary" className="button" id="add-drive" onClick={() => setAdd("choose")}>
        <Plus size={15} aria-hidden />添加网盘
      </Button>
    </div>
    {bookmarkError && <p role="status" className="notice warn"><Info size={16} aria-hidden />{bookmarkError}</p>}
    <div className="drive-table">
      {drives.map(d => {
        const displayAccount = accountLabels.get(d.id) ?? d.account;
        return <button type="button" className="drive-line" key={d.id} id={"drive-" + d.id}
          ref={markSettingsTrigger} data-settings-open="pending" onClick={() => { setBookmarkError(""); select(d.id); }}>
          <span className="driver"><DriveIcon provider={d.provider} size={37} />
            <span><b>{brands[d.provider][0]}</b><small>{displayAccount}</small></span>
          </span>
          <span className={"capacity" + (isSpaceTight(d.percent) ? " almost" : "")}>
            <small>{d.capacity}</small>
            {d.percent !== null && <span className="meter" role="meter" aria-label="已用空间"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={d.percent}><b style={{ width: d.percent + "%" }} /></span>}
          </span>
          <DriveState drive={d} /><ChevronRight size={16} aria-hidden />
        </button>;
      })}
      {envConnected && <Row name="115 网盘" graphic={<DriveIcon provider="pan115" size={37} />} hint="来自环境变量">
        <State>已配置</State>
      </Row>}
      {!drives.length && !envConnected && <p className="notice"><Info size={16} aria-hidden />选择用来保存影片的网盘。</p>}
    </div>
    {current && <DriveDetail key={current.id} drive={current} displayAccount={accountLabels.get(current.id) ?? current.account} close={() => select(undefined)} refresh={removed => {
      if (removed) {
        setUnbound({ source: incoming, remaining: drives.filter(d => d.id !== current.id) });
        select(undefined);
      }
      router.refresh();
    }} />}
    {add && <SettingsDialog title={add === "choose" ? "添加或重新登录网盘" : "连接" + brands[add][0]}
      onClose={() => setAdd(undefined)} back={add === "choose" ? undefined : () => setAdd("choose")}>
      {add === "choose" ? <BrandChoices connected={drives.map(d => d.provider)} onChoose={setAdd} /> : <DriveLogin key={add} provider={add} />}
    </SettingsDialog>}
  </section>;
}

/** Viewing devices can only renew one already replicated, independent login. */
export function LocalDriveLogins({ drives }: {
  drives: { provider: string; mode: string; storageId: string; label: string; sharePending?: boolean }[];
}) {
  const [selected, select] = useState<string>();
  const local = drives.filter((d): d is typeof d & { provider: DriveBrand } =>
    d.mode === "local_override" && !d.sharePending && Object.hasOwn(brands, d.provider));
  return local.map(d => {
    const label = brands[d.provider][0] + (d.label ? " · " + d.label : "");
    return <div key={d.storageId}>
      <Row name={"重新登录" + label} hint="只更新本机的同一网盘账号。" graphic={<DriveIcon provider={d.provider} />}
        onClick={() => select(d.storageId)} />
      {selected === d.storageId && <SettingsDialog title={"重新登录" + label} onClose={() => select(undefined)}>
        <DriveLogin provider={d.provider} expected={d.storageId} />
      </SettingsDialog>}
    </div>;
  });
}
