import { randomToken } from "./auth.js";
import { billingConfig, PORTAL_PATHS, waffoConfig, type BillingBindings } from "./billing-env.js";
import { agreement, plans } from "./orders.js";
import { eclipse, seal, wordmark } from "./portal-art.js";
import { portalClient } from "./portal-client.js";
import { portalStyle } from "./portal-style.js";
import { HttpError } from "./store.js";

const playback = "六大网盘（115 / 夸克 / UC / 光鸭 / 123 / 天翼）组内共用后，手机和电脑无论在家还是出门在外都可直接播放；播放直接走你的网盘，巡影不做公网中转。";
const capacity = "1 台主机（电脑或 NAS）＋ 最多 4 台观影设备";
const message = `<p class="err" id="message" role="alert"></p>`;
const tick = `<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="m5 12 4.5 4.5L19 7"/></svg>`;
const mail = `<svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m2 7 10 6L22 7"/></svg>`;

// Shared inline email verification. Only an ordinary checkout may create a new account.
function identity(checkout = false) {
  return `<div class="auth-fields">
    <form id="stageEmail" novalidate>
      <label class="lbl" for="email">邮箱地址</label>
      <input id="email" type="email" inputmode="email" autocomplete="email" maxlength="254" placeholder="name@example.com" required aria-describedby="authError">
      <p class="hint" id="emailHint">${checkout ? "不用提前注册：填邮箱、收验证码就会自动建好账号，已有账号会自动登录。买完在巡影里用同一个邮箱登录就行。" : "请填写你在巡影里使用的邮箱。"}</p>
      <button id="send" class="primary wide" type="submit" disabled${checkout ? " hidden" : ""}>发送邮箱验证码</button>
    </form>
    <form id="stageCode" hidden novalidate>
      <div class="whochip">${mail}<b id="codeEmail"></b><button type="button" class="link" id="swapEmail">换个邮箱</button></div>
      <p class="hint" id="codeHint">验证码已发到这个邮箱，10 分钟内有效。请填写最新的 6 位数字。</p>
      <div class="code" id="codeBoxes">
        <span aria-hidden="true"></span><span aria-hidden="true"></span><span aria-hidden="true"></span><i></i>
        <span aria-hidden="true"></span><span aria-hidden="true"></span><span aria-hidden="true"></span>
        <input id="code" aria-label="6 位邮箱验证码" type="text" inputmode="numeric" autocomplete="one-time-code"
          maxlength="6" pattern="[0-9]{6}" enterkeyhint="done" spellcheck="false" required aria-describedby="authError">
      </div>
      <div class="coderow"><button type="button" class="link quiet" id="resend" disabled>60 秒后可重发</button>
        <button type="submit" class="link strong" id="verify">确认验证码</button></div>
    </form>
    <p class="err" id="authError" role="alert"></p>
  </div>
  <div id="stageVerified" hidden>
    <div class="${checkout ? "whochip ok" : "who-line"}">${checkout ? tick : mail}
      <b id="verifiedEmail"></b><button type="button" class="link" id="changeEmail">切换邮箱</button></div>
    ${checkout ? '<p class="hint">通行证会绑定到这个邮箱。买完在巡影里用同一个邮箱登录就行。</p>' : ""}
  </div>`;
}

const header = (orders: boolean) => `<header class="top">
  <a class="brand" href="${PORTAL_PATHS.checkout}">${wordmark}<span class="brandsub">同步通行证</span></a>
  <nav class="topnav">${orders
    ? `<a class="button primary" href="${PORTAL_PATHS.checkout}">开通 / 续费</a>`
    : `<a class="navlink" href="${PORTAL_PATHS.orders}">权益与订单</a>`}</nav>
</header>`;
const footer = `<footer><span>巡影 Mediary · 同步通行证</span>
  <nav><button type="button" class="link quiet" id="footTerms">服务条款</button>
    <button type="button" class="link quiet" id="footPrivacy">隐私政策</button>
    <a href="${PORTAL_PATHS.deleteAccount}">注销账号</a></nav>
</footer>`;

const legal = `<dialog id="terms" aria-labelledby="termsTitle">
  <div class="doc">
    <button class="close" aria-label="关闭" data-close>×</button>
    <h2 id="termsTitle">同步通行证服务条款</h2><small class="ver">版本 ${agreement.termsRev}</small>
    <p class="lead">开通前请读一遍。这里写的是巡影同步通行证实际提供的服务和规则。</p>
    <h3>一、通行证是什么</h3>
    <p>同步通行证让同一座影院在最多 5 台设备之间保持一致，${capacity}。一个已验证邮箱对应一个账号和一座影院。手机属于观影设备，网页不占设备席位。</p>
    <h3>二、价格与有效期</h3>
    <p>月卡 ¥${plans.month.priceCents / 100}／${plans.month.days} 天，首发年卡 ¥${plans.year.priceCents / 100}／${plans.year.days} 天，按连续 24 小时计算。一次付清，不自动续费，到期不扣款。有效期自付款核实起算（即使尚未连接主机），续费时新增时长接在当前到期时间之后。</p>
    <h3>三、到期与暂停</h3>
    <p>到期后，本机（电脑或 NAS）的单机功能永久免费继续使用，网盘原片和本地片库不受影响，手机和观影电脑暂停访问同步影院，云端副本保留 180 天，期间续费即可恢复。</p>
    <h3>四、设备与主机</h3>
    <p>一座影院同一时间只有一台主机负责找片、巡检和派单，可在设置中更换主机。设备达到 5 台上限时，需先移除一台不用的设备才能添加新设备。已经完成的同步内容不会因为主机休眠而丢失。</p>
    <h3>五、共享范围与隐私边界</h3>
    <p>${playback}首次启用时请确认共享范围，每个网盘都可单独设为「仅本机登录」。原始 Cue 聊天、附件和私网资源连接器留在本机，不参与同步。</p>
    <h3>六、付款与退款</h3>
    <p>付款由第三方收银服务 Waffo Pancake 提供，支持微信支付与支付宝，巡影不接触支付密码。仅在你确认后才会创建订单。核实付款后通行证生效。退出、清空云端数据或注销不会自动退款。退出或清空不影响剩余时长，注销后剩余时长作废。全额退款会收回该笔未用时长，不影响其他订单。重复扣费或交付故障，可联系收银方核实处理，依法享有的退款救济不受影响。</p>
    <h3>七、账号注销</h3>
    <p>可以在网页上自助注销，立即断开所有设备并开始清理云端副本，无需等待 180 天。注销后仅依法保留对账、退款和法定留档必需的去关联结算凭证。</p>
    <div class="docfoot"><button class="primary" data-close>我已阅读</button></div>
  </div>
</dialog>

<dialog id="privacy" aria-labelledby="privacyTitle">
  <div class="doc">
    <button class="close" aria-label="关闭" data-close>×</button>
    <h2 id="privacyTitle">同步服务隐私政策</h2><small class="ver">版本 ${agreement.privacyRev}</small>
    <p class="lead">这里说明账号、设备和同步数据的用途，以及如何删除它们。</p>
    <h3>一、我们用到哪些信息</h3>
    <ul>
      <li>邮箱用于识别同步账号、接收登录验证码、核对订单和管理设备。</li>
      <li>同步内容包括片库元数据（片名、季集、状态、封面地址等）、观影进度、外挂字幕、Cue 的人格与偏好记忆。</li>
      <li>我们用设备名称、类型（电脑／NAS／手机）、角色、最近同步时间来显示设备列表和判断在线状态。手机属于观影设备，网页不占设备席位。</li>
      <li>只上传你在「共享范围」中明确设为「组内共用」的网盘登录凭证。设为「仅本机登录」的凭证不会离开这台设备。${playback}</li>
      <li>公网模型和可共享的公网连接器配置及密钥会加密同步。内网模型、私网连接器和仅本机使用的搜索服务配置留在本机。</li>
      <li>订单信息包括套餐、金额、下单时间、支付渠道返回的交易号与核实状态。</li>
    </ul>
    <h3>二、不会同步的内容</h3>
    <ul>
      <li>Cue 的原始聊天记录、附件与上传文件</li>
      <li>私网资源连接器（如 Prowlarr）配置，只在本机</li>
      <li>本机片库文件本身和播放器缓存</li>
      <li>你的支付密码、银行卡信息（由收银方处理，我们看不到）</li>
    </ul>
    <h3>三、谁能看到</h3>
    <p>共享凭证会分发给影院内已验证的设备，请只添加你信任的设备。同步数据在服务端加密存储，影院密钥由巡影托管，用于在你验证过的设备上恢复片库、进度、偏好和获准共享的登录。我们不会把你的片库或邮箱用于广告，也不会出售给任何第三方。</p>
    <h3>四、数据保留多久</h3>
    <p>通行证失效后，云端副本保留 180 天，期间续费即可恢复。你可以在影院主机「设置 → 设备与同步」里清空云端数据，或在本站注销账号——两者都会立即开始清理，无需等待 180 天。</p>
    <h3>五、注销与删除</h3>
    <p>你可以在本页底部选择「注销账号」，无需安装应用。注销不会自动退款，剩余时长作废。注销会解除邮箱与数据的关联并立即断开所有设备。网盘原片和你电脑、NAS 上的本地片库不受影响。仅保留对账、退款和法定留档所必需的去关联结算凭证。清理完成后，注销回执保留 7 天。</p>
    <h3>六、支付与第三方服务</h3>
    <p>付款由第三方收银服务 Waffo Pancake 和所选的微信支付／支付宝完成。一次性付款，不自动续费。收银方会收到付款邮箱、商品及金额，巡影只记录核单所需的交易信息，不接触支付密码和银行卡信息。我们使用第三方云服务为账号托管加密后的同步数据并发送登录验证邮件，只为提供上述服务。</p>
    <h3>七、联系我们</h3>
    <p>订单状态可以在「权益与订单」里重新核单，仍有问题，请通过官网公布的联系方式联系我们。</p>
    <div class="docfoot"><button class="primary" data-close>我已阅读</button></div>
  </div>
</dialog>`;

function option(plan: keyof typeof plans, name: string, description: string) {
  const { priceCents, days } = plans[plan];
  return `<label class="plan"><input type="radio" name="plan" value="${plan}" ${plan === "year" ? "checked" : ""}>
    <span class="plan-body"><b>${name}</b><small>${days} 天 · ${description}</small></span>
    ${plan === "year" ? "<em>最划算</em>" : ""}<strong><sup>¥</sup>${priceCents / 100}</strong></label>`;
}

function checkout() {
  return `${header(false)}<main class="checkout">
  <section class="showcase">
    <div class="scene" aria-hidden="true">
      <img class="horizon" alt="" src="${eclipse}">
      <div class="ticket">
        <div>
          <b>Mediary Sync</b>
          <p>一座影院 · 最多 5 台设备</p>
          <div class="tk-row"><span id="card">年卡</span><strong id="duration">365 天</strong></div>
        </div>
        <aside><img alt="" src="${seal}"><i></i></aside>
      </div>
    </div>
    <p class="eyebrow">MEDIARY SYNC · 同步通行证</p>
    <h2>合上电脑，手机接着看<i aria-hidden="true"></i></h2>
    <p class="lede">同一个邮箱，一座影院。片库、看到哪一集、Cue 的脾气，最多 5 台设备一起用。</p>
    <ul class="perks">
      <li><span class="perk-ic"><svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l12-7.5-12-7.5Z"/></svg></span><div><strong>看到哪，就是哪</strong><p>电脑上停在 08:12，手机打开就从 08:12 继续。</p></div></li>
      <li><span class="perk-ic"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8M12 18v3"/></svg></span><div><strong>片库与追更留在主机</strong><p>主机还是你的电脑或 NAS，负责找片、巡检和转存。其他设备直接用。</p></div></li>
      <li><span class="perk-ic"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3.5 14 9l5.5 2-5.5 2-2 5.5-2-5.5L4.5 11 10 9l2-5.5Z"/></svg></span><div><strong>Cue 也记得你</strong><p>影伴的人格和偏好记忆一起同步到每台设备。</p></div></li>
    </ul>
    <p class="freeline">单机永久免费 · 不续费也不影响本机与网盘原片</p>
  </section>
  <section class="bill">
    <div class="card">
      <div class="cardhead">
        <p class="kicker" id="kicker">开通 · MEDIARY SYNC</p>
        <h1 id="heading">开通同步通行证</h1>
        <p class="sub" id="subhead">一次付清，不自动续费。</p>
      </div>
      ${message}
      <div id="purchase">
        <div class="notice" id="ticketNotice" hidden>${tick}<span>已带上你在巡影里验证过的邮箱 <b id="ticketEmail"></b>，这里不用再收一次验证码。</span></div>
        <div class="step" id="planStep">
          <div class="steplabel"><span class="num">1</span><h2>选择时长</h2></div>
          <fieldset class="plans" aria-label="选择时长">
            ${option("year", "首发年卡", "折合每月约 ¥" + (plans.year.priceCents / 1200).toFixed(1))}
            ${option("month", "月卡", "与年卡权益相同")}
          </fieldset>
        </div>
        <div class="step">
          <div class="steplabel"><span class="num" id="emailNumber">2</span><h2>确认邮箱</h2><span class="badge ok" id="emailBadge" hidden>已验证</span></div>
          ${identity(true)}
        </div>
        <div class="step" id="reviewStep">
          <div class="steplabel"><span class="num">3</span><h2>核对并支付</h2></div>
          <dl class="quote">
            <div><dt>套餐</dt><dd id="qPlan">首发年卡 · 365 天 · ¥68</dd></div>
            <div><dt>可用设备</dt><dd>${capacity}</dd></div>
            <div><dt>生效时间</dt><dd id="qStart">核实付款后立即生效</dd></div>
            <div><dt>预计到期</dt><dd class="time"><time id="deadline">验证邮箱后显示</time><small>北京时间</small></dd></div>
          </dl>
          <div class="agree" id="agreeRow"><input id="agree" type="checkbox" aria-describedby="agreeErr">
            <span><label for="agree">我已阅读并同意</label> <button type="button" class="link" id="readTerms">服务条款</button>
              和 <button type="button" class="link" id="readPrivacy">隐私政策</button></span></div>
          <p class="err" role="alert" id="agreeErr" hidden>请先勾选同意服务条款与隐私政策，再继续付款。</p>
          <button id="pay" type="button" class="primary wide" disabled>验证邮箱并继续</button>
          <p class="merchant">支持微信支付、支付宝 · 由 <b>Waffo Pancake</b> 提供第三方收银服务，巡影不接触支付信息<br>一次性付款 · 不自动续费 · 到期不扣款</p>
        </div>
      </div>
      <div id="return" hidden>
        <div class="who-line" id="orderIdentity"><b id="orderEmail"></b><button class="link quiet" id="orderSwitch">切换邮箱</button></div>
        <div id="current" aria-live="polite"></div>
        <div class="actions">
          <a class="primary button" id="resume" target="_blank" rel="noopener noreferrer" hidden>继续支付</a>
          <button type="button" id="check" hidden>重新核单</button>
          <a class="link quiet" id="another" href="${PORTAL_PATHS.checkout}" hidden>返回购卡</a>
        </div>
      </div>
    </div>
    <p class="billnote" id="billnote">还没装巡影？可以先<a href="https://mediaryscout.app/" target="_blank" rel="noopener noreferrer">免费安装体验单机功能</a>再决定。</p>
  </section>
</main>
<section class="faq" id="faq" aria-label="购买前常见问题">
  <div>
    <p class="eyebrow">BEFORE YOU BUY</p>
    <h2>买之前<br>你可能想知道</h2>
    <p class="faq-lede">开通前，先看看自己的设备和网盘怎么用。</p>
  </div>
  <div>
    <details open><summary>我只有一台电脑和一台手机，能用吗？</summary><p>可以，这也是最常见的用法。电脑（或 NAS）是主机，手机是观影设备。主机负责找片、巡检和转存，手机直接连上来接着看。</p></details>
    <details><summary>还没装巡影、也没配好 NAS，可以先买吗？</summary><p>可以，但建议先把主机装好、试过单机功能再买。通行证从付款核实后开始计时（即使还没连接主机），提前买可能会少用几天。</p></details>
    <details><summary>到期不续费会怎样？</summary><p>本机（电脑或 NAS）的单机功能永久免费继续使用，网盘原片和本地片库不受影响。手机和观影电脑会暂停访问同步影院，云端副本保留 180 天，期间续费即可恢复。</p></details>
    <details><summary>手机端怎么用？</summary><p>手机或另一台电脑用同一个邮箱登录，或在主机的「影院设备」里点「显示快捷登录二维码」扫一下即可加入。一座影院最多 5 台设备（1 台主机 + 最多 4 台观影设备）。</p></details>
    <details><summary>出门在外还能看吗？</summary><p>${playback}</p></details>
    <details><summary>同步了哪些数据？</summary><p>片库元数据、观影进度、外挂字幕、Cue 影伴的人格与偏好记忆，以及你明确同意共享的网盘登录。原始 Cue 聊天、附件和私网资源连接器留在本机，不上云。</p></details>
    <details><summary>能同时在两台电脑上跑追更吗？</summary><p>一座影院只有一台主机负责巡检和派单，其它设备是观影端。想换主机，可以在「设置 → 设备与同步」里把另一台设为影院主机。</p></details>
    <details><summary>换手机或换 NAS 怎么办？有没有退款？</summary><p>在「设置 → 设备与同步」里移除旧设备，再用同一邮箱登录新设备即可。一次付清、不自动续费。退出或注销不会自动退款，注销后剩余时长作废。重复扣费、交付故障等可联系收银方核实处理。</p></details>
  </div>
</section>${footer}${legal}`;
}

const orders = `${header(true)}<main class="history">
  <header class="pagehead">
    <p class="eyebrow">ACCOUNT</p>
    <h1>通行证与订单</h1>
    <p class="lede">查看有效期、剩余时长和每笔订单的核实状态。</p>
  </header>
  ${identity()}${message}
  <div id="historyBody" hidden>
    <section class="pass" id="passCard">
      <div class="pass-body">
        <div class="pass-main" aria-live="polite">
          <p class="pass-kicker" id="passState"></p><h2 class="pass-title" id="balance"></h2><p class="pass-sub" id="passSub"></p>
          <div class="pass-actions"><a class="primary button" id="renew" href="${PORTAL_PATHS.checkout}">续费通行证</a>
            <button type="button" class="ghost" id="refreshCheck">重新核单</button></div>
        </div>
        <aside class="pass-side" id="passSide" aria-hidden="true"><img src="${seal}" alt=""><span>Mediary Sync</span><i class="barcode"></i></aside>
      </div>
    </section>
    <p class="passnote">在巡影里用这个邮箱登录后，可以在「设置 → 设备与同步」查看设备、共享的网盘和云端副本。</p>
    <section class="orders-sec">
      <div class="orders-head"><h2>订单记录</h2><span class="count" id="orderCount"></span></div>
      <div id="orders"></div><button type="button" id="more" hidden>查看更多订单</button>
    </section>
  </div>
</main>${footer}${legal}`;

const deletion = `<main class="deletion" id="page-delete">
  <div class="brand">${wordmark}</div>
  <p class="eyebrow">ACCOUNT · 注销</p>
  <h1>注销同步账号</h1>
  <p class="lede">无需安装应用。请验证当前邮箱，再由你最后确认。</p>

  <div class="delgrid">
    <section class="delcard is-remove">
      <h2>会被删除</h2>
      <ul>
        <li>云端片库副本、观影进度、Cue 人格与偏好记忆</li>
        <li>共享的外挂字幕与同意共享的网盘登录</li>
        <li>所有设备的登录状态（立即断开）</li>
        <li>同步账号和邮箱关联（剩余时长作废）</li>
      </ul>
    </section>
    <section class="delcard is-keep">
      <h2>不受影响</h2>
      <ul>
        <li>网盘里的原片文件</li>
        <li>电脑或 NAS 上的本地片库与播放记录</li>
        <li>设为「仅本机登录」的网盘凭证</li>
        <li>单机功能的永久免费使用权</li>
      </ul>
    </section>
  </div>
  <p class="delnote">注销不会自动退款，剩余同步时长会作废。对账、退款和法定留档所必需的去关联结算凭证会依法保留。清理完成后，回执在本页保留 7 天。</p>
  <div class="delbody">
    <ol class="delsteps"><li aria-current="step">验证邮箱</li><li>最后确认</li><li>清理云端副本</li></ol>
    <div id="deleteStart">
      ${identity()}
      <div class="actions" id="deleteActions" hidden><button id="sendDelete" class="primary" type="button" disabled>发送注销验证码</button>
        <button id="cancel" class="link quiet" type="button">保留账号</button></div>
    </div>
    <section id="final" hidden>
    <h2>确认永久注销？</h2>
    <p>将永久删除 <strong id="deleteEmail"></strong> 的同步账号和云端副本，断开所有设备，剩余时长作废。此操作无法撤销。</p>
    <p>网盘原片和本地片库不变。仅保留依法对账、退款和法定留档必需的去关联凭证。</p>
    <div class="actions"><button id="keep" type="button">保留账号</button>
      <button id="confirm" type="button" class="danger">确认永久注销</button></div>
  </section>
  <section id="receipt" aria-live="polite" hidden>
    <h2 id="receiptTitle"></h2><ol class="timeline" id="timeline" hidden>
      <li>请求已受理</li><li>全部设备已断开</li><li>云端副本已清除</li><li>完成 · 回执保留 7 天</li>
    </ol><p id="progress"></p>
    <div class="actions"><button type="button" id="retryReceipt" hidden>继续查询</button>
      <button type="button" id="startOver" class="link" hidden>返回账号验证</button></div>
  </section>${message}
  </div>
</main>`;

export function servePortal(request: Request, env: BillingBindings) {
  const url = new URL(request.url);
  const nonce = randomToken();
  const headers = {
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer", "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; ` +
      `connect-src 'self'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
  };
  try {
    if (request.method !== "GET") throw new HttpError(405, "method_not_allowed");
    if (billingConfig(env).origin !== url.origin) throw new HttpError(403, "forbidden");
    const page = url.pathname === PORTAL_PATHS.deleteAccount ? "deletion" : url.pathname === PORTAL_PATHS.orders ? "orders" : "checkout";
    if (page !== "deletion") waffoConfig(env);
    const title = page === "checkout" ? "同步通行证" : page === "orders" ? "通行证与订单" : "注销账号";
    const content = page === "checkout" ? checkout() : page === "orders" ? orders : deletion;
    // Only fixed markup, local art and the random nonce are interpolated. All
    // identity, query-string and API data is handled as text by the client.
    return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
      <title>${title} · 巡影 Mediary</title><style nonce="${nonce}">${portalStyle}</style></head>
      <body>${content}<div class="toast" id="toast" role="status"></div><noscript>请启用 JavaScript 以验证邮箱和查看账号状态。</noscript>
      <script nonce="${nonce}">${portalClient(page)}</script></body></html>`,
    { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
  } catch (error) {
    return new Response("此页面暂时不可用。", { status: error instanceof HttpError ? error.status : 503, headers });
  }
}
