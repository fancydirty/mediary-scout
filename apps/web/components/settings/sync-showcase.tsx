"use client";

import { CircleHelp, Mail, Monitor, Play, ScanLine, ShieldCheck, Ticket } from "lucide-react";
import { CueFace } from "../mediary-brand";
import { Button } from "../ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import type { DeviceSummary } from "../../lib/sync/device-summary";
import { PASS_PLANS } from "./sync-payment";

const examples = [
  { id: "watch", title: "接着看", host: "正在追更 · 间谍过家家", phone: "接着看到 08:12" },
  { id: "library", title: "片库与追更", host: "巡检中 · 缺 2 集待补", phone: "片库一致" },
  { id: "cue", title: "Cue 记得你", host: "Cue 正在整理记忆", phone: "影伴记得你" },
] as const;

function SyncStage() {
  return <Tabs className="sc-stage" defaultValue="watch" aria-label="多设备同步示意">
    <TabsList className="sc-tabs" aria-label="同步效果">
      {examples.map(example => <TabsTrigger key={example.id} value={example.id}>{example.title}</TabsTrigger>)}
    </TabsList>
    {examples.map(example => <TabsContent key={example.id} value={example.id} className="sc-demo">
      <div className="sc-host">
        <span className="sc-host-ic"><Monitor size={19} aria-hidden /></span>
        <div><strong>书房的 Mac mini</strong><small>{example.host}</small></div>
        <span className="tag">主机</span>
      </div>
      <div className="sc-link" aria-hidden><i /><span>同 步</span><i /></div>
      <div className="sc-phone m2-tabular">
        <div className="sc-phone-bar" aria-hidden><i /></div>
        <div className="sc-screen">
          {example.id === "watch" ? <>
            <div className="sc-watch-thumb"><Play size={14} fill="currentColor" aria-hidden /></div>
            <div className="sc-watch-name">间谍过家家 · 第 5 集</div>
            <div className="sc-watch-sub"><span>看到 08:12</span><span>14:55</span></div>
            <div className="sc-bar" aria-hidden><i /></div>
          </> : example.id === "library" ? <>
            <div className="sc-gridmini" aria-hidden><i /><i /><i /><i /><i /><i /></div>
            <div className="sc-watch-sub"><span>片库 19 部</span><span>追更中 5 部</span></div>
          </> : <div className="sc-cuemini"><CueFace size={26} /><p>「记得你喜欢原声和简中字幕，周五晚是追更时间。」</p></div>}
        </div>
        <div className="sc-phone-cap"><b>iPhone</b><span>{example.phone}</span></div>
      </div>
    </TabsContent>)}
  </Tabs>;
}

export function SyncShowcase({ surface, limit, disabled, onEmail, onScan }: {
  surface: DeviceSummary["surface"]; limit: number; disabled: boolean; onEmail: () => void; onScan: () => void;
}) {
  const viewers = Math.max(0, limit - 1);
  const scan = surface === "mobile" && <Button disabled={disabled} variant="heroGhost" onClick={onScan}>
    <ScanLine size={16} aria-hidden />扫码加入家里的影院
  </Button>;
  if (surface === "mobile") return <section aria-label="设备与同步">
    <h2 className="m2-card-title">加入家里的影院</h2>
    <p className="m2-card-note">使用电脑或 NAS 主机上的邮箱登录，或扫描主机上的快捷登录二维码。</p>
    <div className="m2-sync-actions"><Button disabled={disabled} onClick={onEmail}>用邮箱登录</Button>{scan}</div>
  </section>;

  return <section className="sc" aria-label="设备与同步">
    <div className="sc-hero">
      <div className="sc-hero-copy">
        <p className="sc-eyebrow">MEDIARY SYNC · 同步通行证</p>
        <h2 className="sc-h">一个邮箱，<br />让你的影院<span className="whitespace-nowrap">不止一块屏幕。</span></h2>
        <p className="sc-p">片库、看到哪一集、Cue 的脾气，在最多 {limit} 台设备上保持一致。主机还是你的电脑或 NAS，继续负责找片、追更和转存。</p>
        <div className="sc-acts">
          <Button disabled={disabled} onClick={onEmail}><Mail size={17} aria-hidden />用邮箱开通或登录</Button>
          {scan}
        </div>
        <p className="sc-hint">不用先注册：输入邮箱收到验证码，第一次用会自动开通，已有账号会自动登录。</p>
      </div>
      <SyncStage />
    </div>
    <div className="sc-facts">
      <div><b>最多 {limit} 台设备</b><span>1 台主机（电脑或 NAS）＋ 最多 {viewers} 台观影设备，手机、平板、另一台电脑都可以。</span></div>
      <div><b>¥{PASS_PLANS.month.priceYuan} / {PASS_PLANS.month.shortLabel} · ¥{PASS_PLANS.year.priceYuan} / {PASS_PLANS.year.shortLabel}</b><span>{PASS_PLANS.month.label} {PASS_PLANS.month.days} 天，{PASS_PLANS.year.label} {PASS_PLANS.year.days} 天。一次付清，不自动续费。</span></div>
      <div><b>到期也照常</b><span>本机单机功能永久免费，网盘原片和本地片库不受影响。</span></div>
    </div>
    <div className="sc-compare">
      <section className="sc-col">
        <h3><ShieldCheck size={17} aria-hidden />不开通行证，也永久免费</h3>
        <ul className="sc-list">
          <li>六大网盘接入与播放</li><li>自动巡检追更</li><li>Cue 影伴</li><li>虚拟 Emby</li>
          <li>远程访问（Tailscale / OpenTunnel）</li>
        </ul>
      </section>
      <section className="sc-col is-pass">
        <h3><Ticket size={17} aria-hidden />通行证多给的</h3>
        <ul className="sc-list">
          <li>最多 {limit} 台设备共用同一座影院</li><li>片库、观影进度、外挂字幕跨设备一致</li>
          <li>Cue 人格与偏好记忆一起同步</li><li>每个网盘都可单独设为「仅本机登录」</li>
        </ul>
        <p className="sc-fine">六大网盘（115 / 夸克 / UC / 光鸭 / 123 / 天翼）组内共用后，手机和电脑无论在家还是出门在外都可直接播放；播放直接走你的网盘，巡影不做公网中转。</p>
      </section>
    </div>
    <ol className="sc-steps">
      <li><span>1</span><div><b>用邮箱验证</b><p>一个邮箱就是账号。先确认主机和每个网盘的共享范围。</p></div></li>
      <li><span>2</span><div><b>选时长开通</b><p>按月或按年，核实付款后生效。已有通行证可直接使用。</p></div></li>
      <li><span>3</span><div><b>其他设备登录</b><p>用同一邮箱登录，或扫描主机「影院设备」里的二维码。</p></div></li>
    </ol>
    <p className="sc-foot"><CircleHelp size={15} aria-hidden />原始 Cue 聊天、附件和私网连接器留在本机。到期不续费，手机和观影电脑暂停访问，本机照常。云端副本保留 180 天，期间续费即可恢复。</p>
  </section>;
}
