"use client";

import { useRef, useState, type CSSProperties } from "react";
import {
  ArrowUp,
  ArrowRight,
  LockKeyhole,
  Maximize,
  Monitor,
  Play,
  ScanLine,
  Smartphone,
  Subtitles,
  TvMinimal,
  Volume2,
} from "lucide-react";
import { CueFace, MediaryWordmark } from "../mediary-brand";
import { Button } from "../ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { PASS_PLANS, TRIAL_SETUP, TRIAL_TITLE } from "./sync-payment";
import type { DeviceSummary } from "../../lib/sync/device-summary";

function asset(file: string) {
  return file.endsWith(".svg") ? "/brands/" + file : "/sync/" + file;
}

const { month, year } = PASS_PLANS;

export function TrialIntro() {
  return <>在外用手机跟 Cue 说声想看什么，回家打开电视已经连同双语字幕准备好了。<span className="block">新用户直接免费体验 7 天，不用先付钱，到期绝不自动扣费。</span></>;
}

export function TrialTerms({ limit }: { limit: number }) {
  const pricing = `¥${month.priceYuan}/月 · ¥${year.priceYuan}/首发年`;
  return <>1 台主机（电脑或 NAS）＋ 最多 {Math.max(0, limit - 1)} 台观影设备 · 体验满意后再按需购买时长<span className="inline-block">（{pricing}，微信 / 支付宝一次付清）</span>；不买也不影响本机永久免费使用。</>;
}

const drives = [
  ["115", asset("pan115.svg")],
  ["夸克", asset("quark.svg")],
  ["UC", asset("uc.svg")],
  ["光鸭", asset("guangya.svg")],
  ["123", asset("pan123.svg")],
  ["天翼", asset("tianyi.svg")],
  ["PikPak", asset("pikpak.svg")],
] as const;
const prints = [
  ["人生切割术", asset("severance.avif")],
  ["星际穿越", asset("interstellar.avif")],
  ["沙丘", asset("dune.avif")],
  ["降临", asset("arrival.avif")],
  ["最后生还者", asset("last.avif")],
] as const;
const scenes = [
  {
    key: "watch",
    label: "接着看",
    art: asset("dune-wide.avif"),
    caption: "在电脑上暂停，换到手机，从同一秒继续。",
    alt: "电脑和 iPhone 同步《沙丘》的播放进度，平板显示同一片库",
  },
  {
    key: "library",
    label: "片库与追更",
    art: asset("E01-wide.avif"),
    caption: "电脑或 NAS 主机继续找片、追更和转存。新集入库后，手机和平板也能看到。",
    alt: "电脑、平板和手机上的《人生切割术》都已更新到第 7 集",
  },
  {
    key: "cue",
    label: "Cue 记得你",
    art: asset("last-wide.avif"),
    caption: "换台设备，Cue 仍记得你的观影偏好。原始聊天只留在本机。",
    alt: "电脑与手机上的 Cue 记得同样的观影偏好",
  },
  {
    key: "tv",
    label: "客厅电视",
    art: asset("interstellar-wide.avif"),
    caption: "客厅里的 Android TV（如索尼大屏）也能加入影院，直接从网盘续播。",
    alt: "客厅电视从手机上次停下的位置继续播放《星际穿越》",
  },
] as const;
type Scene = (typeof scenes)[number];
const clock = (seconds: number) =>
  [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(x => String(x).padStart(2, "0"))
    .join(":");
const duration = 9300;

function PosterLine({ count = 5 }: { count?: number }) {
  return (
    <div className="sx-prints">
      {prints.slice(0, count).map(([name, src]) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img key={name} src={src} alt={name} draggable={false} loading="lazy" />
      ))}
    </div>
  );
}

function DeviceSet({ scene, seconds }: { scene: Scene; seconds: number }) {
  const tv = scene.key === "tv";
  const cue = scene.key === "cue";
  const library = scene.key === "library";
  const progress = tv ? 5430 : seconds;
  const movie = tv ? "星际穿越" : "沙丘";
  const style = {
    "--sx-position": (progress / (tv ? 10140 : duration)) * 100 + "%",
    "--sx-art": 'url("' + scene.art + '")',
  } as CSSProperties;
  return (
    <div className="sx-stage" data-scene={scene.key} role="img" aria-label={scene.alt} style={style}>
      <div className="sx-cast" aria-hidden="true">
        <div className="sx-light" />
        <div className="sx-main-device">
          <div className="sx-glass">
            {library ? (
              <div className="sx-collection">
                <div className="sx-mini-brand">
                  <MediaryWordmark compact />
                  <span>我的片库</span>
                </div>
                <div className="sx-featured">
                  <span>追更中</span>
                  <b>人生切割术</b>
                  <span>第 2 季 · 已更新至第 7 集</span>
                </div>
                <PosterLine />
              </div>
            ) : cue ? (
              <div className="sx-memory">
                <CueFace size={46} />
                <strong>周五了，想接着看哪一部？</strong>
                <span>记得你喜欢原声和简中字幕。</span>
                <div>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={prints[4][1]} alt="" loading="lazy" />
                  <div>
                    <b>最后生还者</b>
                    <small>第 1 季 · 第 3 集</small>
                  </div>
                  <Play size={16} fill="currentColor" />
                </div>
              </div>
            ) : (
              <div className="sx-film">
                <div className="sx-mini-brand">
                  <MediaryWordmark compact />
                </div>
                <div className="sx-movie">
                  <span>{tv ? "继续播放" : "正在播放"}</span>
                  <strong>{movie}</strong>
                </div>
                <div className="sx-controller">
                  <Play size={16} fill="currentColor" />
                  <time>{clock(progress)}</time>
                  <i className="sx-playhead" />
                  <Volume2 size={16} />
                  <Maximize size={16} />
                </div>
              </div>
            )}
          </div>
          {tv ? (
            <div className="sx-feet">
              <i />
              <i />
            </div>
          ) : (
            <div className="sx-hinge" />
          )}
        </div>
        <div className="sx-pad">
          <div className="sx-glass">
            <div className="sx-shelf">
              <span>{library ? "追更中" : "我的片库"}</span>
              <CueFace size={18} />
            </div>
            <div className="sx-marquee">
              <span>{library ? "人生切割术" : cue ? "最后生还者" : tv ? "星际穿越" : "沙丘"}</span>
              {library ? <small>第 2 季 · 更新至第 7 集</small> : <i className="sx-playhead" />}
            </div>
            <PosterLine count={4} />
          </div>
        </div>
        <div className="sx-phone">
          <div className="sx-glass">
            <i className="sx-lens" />
            {cue ? (
              <div className="sx-phone-cue">
                <CueFace size={28} />
                <b>Cue</b>
                <span>你的观影偏好</span>
                <div>
                  <Volume2 size={13} />
                  原声
                </div>
                <div>
                  <Subtitles size={13} />
                  简中字幕
                </div>
              </div>
            ) : (
              <>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  className="sx-phone-art"
                  src={library ? prints[0][1] : tv ? prints[1][1] : prints[2][1]}
                  alt=""
                  draggable={false}
                  loading="lazy"
                />
                <div className="sx-phone-caption">
                  <strong>{library ? "人生切割术" : movie}</strong>
                  {library ? (
                    <span>更新至第 7 集</span>
                  ) : (
                    <>
                      <i className="sx-playhead" />
                      <time>
                        <Play size={10} fill="currentColor" />
                        {clock(progress)}
                      </time>
                    </>
                  )}
                </div>
              </>
            )}
            <i className="sx-home" />
          </div>
        </div>
      </div>
    </div>
  );
}

export function LivingRoom() {
  return <DeviceSet scene={scenes[3]} seconds={5430} />;
}

function SyncStage() {
  const [value, setValue] = useState("watch");
  const [seconds, seek] = useState(4092);
  return (
    <Tabs className="sx-exhibit" value={value} onValueChange={setValue} aria-label="多屏同步演示">
      <TabsList className="sx-tabs" aria-label="同步效果">
        {scenes.map(({ key, label }) => (
          <TabsTrigger key={key} value={key}>
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
      {scenes.map(scene => (
        <TabsContent key={scene.key} value={scene.key} tabIndex={-1} className="sx-scene">
          <DeviceSet scene={scene} seconds={seconds} />
          <div className="sx-caption" aria-live="polite">
            <p>{scene.caption}</p>
            {scene.key === "watch" && (
              <div
                className="sx-scrub"
                style={{ "--sx-position": (seconds / duration) * 100 + "%" } as CSSProperties}
              >
                <span>
                  <Monitor size={16} />
                  电脑
                </span>
                <input
                  type="range"
                  min={0}
                  max={duration}
                  step={1}
                  value={seconds}
                  aria-label="调整电脑与 iPhone 的同步进度"
                  aria-valuetext={clock(seconds)}
                  onChange={e => seek(Number(e.target.value))}
                />
                <span>
                  <Smartphone size={15} />
                  iPhone <time>{clock(seconds)}</time>
                </span>
              </div>
            )}
            {scene.key === "tv" && (
              <p className="sx-detail-line">
                在主机上选「连接客厅电视」，输入电视显示的 <span className="sx-unit">8 位字母短码</span>
                ，核对名称和数字后批准连接。
              </p>
            )}
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
}

function Comparison({ viewers }: { viewers: number }) {
  const rows = [
    [
      "设备",
      "这台电脑或 NAS 独立使用",
      <>
        <span>1 台主机（电脑或 NAS）</span>
        <span>＋ 最多 {viewers} 台观影设备</span>
      </>,
    ],
    [
      "片库与追更",
      <>
        本机找片、<span>自动巡检追更和转存</span>
      </>,
      <>
        片库、追更状态、<span>播放进度和外挂字幕跨设备同步</span>
      </>,
    ],
    [
      "网盘播放",
      <>
        七大网盘接入与播放，<span>支持私人影院直连</span>
      </>,
      <>
        每个网盘可选<span>「组内共用」</span>
        <span>或「仅本机登录」</span>
      </>,
    ],
    ["Cue 影伴", "在本机陪你选片、看剧", "同步 Cue 的人格与偏好记忆"],
    [
      "远程访问",
      "Tailscale / OpenTunnel",
      <>
        保留单机功能，<span>外网也能直连共用网盘</span>
      </>,
    ],
  ] as const;
  return (
    <section id="benefits" className="sx-section sx-benefits" aria-labelledby="benefit-title">
      <h3 id="benefit-title">
        <span className="sx-unit">本机永久免费，</span>
        <span className="sx-unit">通行证多了什么？</span>
      </h3>
      <table className="sx-table">
        <thead>
          <tr>
            <th scope="col">
              <span className="sr-only">功能</span>
            </th>
            <th scope="col">不开通行证</th>
            <th scope="col">同步通行证</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, solo, pass]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>
                <span aria-hidden="true">本机免费</span>
                <div>{solo}</div>
              </td>
              <td>
                <span aria-hidden="true">通行证</span>
                <div>{pass}</div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="sx-privacy">
        <LockKeyhole size={17} />
        <span>原始 Cue 聊天、附件和私网连接器只留在本机。</span>
      </p>
    </section>
  );
}

function Joining() {
  return (
    <section id="joining" className="sx-section sx-join" aria-labelledby="joining-title">
      <h3 id="joining-title">三步，让其他屏幕加入</h3>
      <ol>
        <li>
          <span>01</span>
          <div>
            <b>用邮箱验证</b>
            <p>
              填个邮箱直接免费试 7 天，不用先付钱。
            </p>
          </div>
        </li>
        <li>
          <span>02</span>
          <div>
            <b>把本机设为影院主机</b>
            <p>{TRIAL_SETUP}</p>
          </div>
        </li>
        <li>
          <span>03</span>
          <div>
            <b>其他设备登录</b>
            <p>
              手机或平板可扫描主机「影院设备」里的二维码，或用同一邮箱登录；<span>另一台电脑用邮箱登录；</span>
              <span>客厅电视用短码连接。</span>
            </p>
          </div>
        </li>
      </ol>
    </section>
  );
}

export function SyncShowcase({
  surface,
  limit,
  disabled,
  onEmail,
  onScan,
  onTv,
}: {
  surface: DeviceSummary["surface"];
  limit: number;
  disabled: boolean;
  onEmail: () => void;
  onScan: () => void;
  onTv: () => void;
}) {
  const viewers = Math.max(0, limit - 1);
  const cta = useRef<HTMLButtonElement>(null);
  if (surface === "mobile") {
    return (
      <section className="sx-join-only" aria-label="多端同步">
        <h2 className="m2-card-title">加入家里的影院</h2>
        <p className="m2-card-note">使用电脑或 NAS 主机上的邮箱登录，或扫描主机上的快捷登录二维码。</p>
        <div className="m2-sync-actions">
          <Button disabled={disabled} onClick={onEmail}>
            用邮箱登录
          </Button>
          <Button disabled={disabled} variant="heroGhost" onClick={onScan}>
            <ScanLine size={16} aria-hidden />
            扫码加入家里的影院
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section className="sx" aria-label="多端同步" id="sync-pass">
      <header className="sx-intro">
        <h2>{TRIAL_TITLE}</h2>
        <p className="sx-lede"><TrialIntro /></p>
        <div className="sx-entrances">
          <Button ref={cta} className="sx-email" disabled={disabled} onClick={onEmail}>
            免费体验 7 天<ArrowRight size={17} aria-hidden />
          </Button>
          <Button variant="secondary" disabled={disabled} onClick={onTv}>
            <TvMinimal size={17} aria-hidden />连接客厅电视
          </Button>
          <button type="button" disabled={disabled} onClick={onEmail}>已有账号登录</button>
        </div>
      </header>
      <SyncStage />
      <div className="sx-reading">
        <a className="sx-quote" href="#price"><TrialTerms limit={limit} /></a>
        <section className="sx-stream" aria-labelledby="stream-title">
          <h3 id="stream-title">在家或出门，都直连原盘。</h3>
          <p>
            主机支持七大网盘。组内共用后，<span>手机、平板、电脑和客厅电视</span>在外网也能直接播放各自支持的网盘。<wbr />
            <strong>巡影不做公网中转。</strong>
          </p>
          <ul>
            {drives.map(([name, src]) => (
              <li key={name}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={src} alt="" width="44" height="44" loading="lazy" />
                {name}
              </li>
            ))}
          </ul>
        </section>
        <Comparison viewers={viewers} />
        <section id="price" tabIndex={-1} className="sx-section sx-price" aria-labelledby="price-title">
          <h3 id="price-title">一次付清，不自动续费。</h3>
          <p className="m2-pref-note">最多 {limit} 台设备</p>
          <div className="sx-prices">
            {[month, year].map(plan => (
              <div key={plan.label}>
                <strong>
                  <span>¥</span>
                  {plan.priceYuan}
                </strong>
                <div>
                  <b>{plan.label}</b>
                  <p>{plan.days} 天</p>
                </div>
              </div>
            ))}
          </div>
          <p className="sx-expiry">
            到期不续费，观影设备暂停访问。<span className="sx-unit">本机单机功能永久免费，</span>
            网盘原片和本地片库不受影响。<span className="sx-unit">云端副本保留 <b>180 天</b>，</span>
            期间续费即可恢复。
          </p>
          <Button className="mt-4" size="sm" disabled={disabled} onClick={onEmail}>免费体验 7 天</Button>
        </section>
        <Joining />
        <footer className="sx-footer">
          <button
            type="button"
            onClick={() => {
              cta.current?.focus({ preventScroll: true });
              document.querySelector(".sx-intro")?.scrollIntoView({
                block: "start",
                behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
              });
            }}
          >
            回到顶部 <ArrowUp size={15} />
          </button>
        </footer>
      </div>
    </section>
  );
}
