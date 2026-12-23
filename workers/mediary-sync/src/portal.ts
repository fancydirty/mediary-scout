import { randomToken } from "./auth.js";
import { billingConfig, PORTAL_PATHS, waffoConfig, type BillingBindings } from "./billing-env.js";
import { agreement, plans } from "./orders.js";
import { eclipse, seal, wordmark } from "./portal-art.js";
import { portalClient } from "./portal-client.js";
import { portalStyle } from "./portal-style.js";
import { HttpError } from "./store.js";

const login = `<dialog id="auth" aria-labelledby="authTitle">
  <button class="close" id="close" aria-label="关闭" type="button">×</button>
  <form id="emailForm">
    <h2 id="authTitle">登录巡影</h2>
    <p>使用同一个邮箱，找回你的同步账号。</p>
    <label class="field" for="email">邮箱地址</label>
    <input id="email" type="email" autocomplete="email" maxlength="254" placeholder="name@example.com" required>
    <button class="primary wide" type="submit" id="send">发送邮箱验证码</button>
  </form>
  <form id="codeForm" hidden>
    <div class="letter" aria-hidden="true"></div>
    <h2 id="codeTitle">输入邮箱验证码</h2>
    <p>验证码已发送至 <strong id="sentTo"></strong><br>请在 10 分钟内输入最新的 6 位数字。</p>
    <div class="code">
      <span aria-hidden="true"></span><span aria-hidden="true"></span><span aria-hidden="true"></span><i></i>
      <span aria-hidden="true"></span><span aria-hidden="true"></span><span aria-hidden="true"></span>
      <input id="code" aria-label="6 位邮箱验证码" type="text" inputmode="numeric" autocomplete="one-time-code"
        pattern="[0-9]{6}" enterkeyhint="done" spellcheck="false" required>
    </div>
    <button class="primary wide" type="submit" id="verify" disabled>确认登录</button>
    <div class="row"><button type="button" id="swap" class="link">换个邮箱</button>
      <button type="button" id="resend" class="link" disabled>60 秒后可重发</button></div>
  </form>
  <p id="authError" role="alert"></p>
</dialog>`;

const identity = `<div class="identity">
  <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7">
    <rect x="2" y="4" width="20" height="16" rx="2"/><path d="m2 7 10 6L22 7"/>
  </svg>
  <span id="owner">请使用同步账号的邮箱登录</span><button class="link" type="button" id="login" disabled>登录</button>
</div>`;
const message = `<p id="message" role="alert"></p>`;
const header = (orders: boolean) => `<header><div class="brand">${wordmark}<span>同步通行证</span></div>
  <a class="button" href="${orders ? PORTAL_PATHS.checkout : PORTAL_PATHS.orders}">${orders ? "购买通行证" : "我的订单"}</a></header>`;
const footer = `<footer><span>巡影 Mediary</span><a href="${PORTAL_PATHS.deleteAccount}">注销账号</a></footer>`;

const legal = `<dialog id="terms" aria-labelledby="termsTitle">
  <h2 id="termsTitle">同步通行证服务条款</h2><small>版本 ${agreement.termsRev}</small>
  <p>一个已验证邮箱对应一座影院，最多 5 台设备，包含 1 台电脑或 NAS 主机。首次使用须在主机上启用同步并确认共享范围。网页不占设备席位。</p>
  <p>月卡 ¥${plans.month.priceCents / 100} / ${plans.month.days} 天，首发年卡 ¥${plans.year.priceCents / 100} / ${plans.year.days} 天，每天按连续 24 小时计算。Waffo Pancake 收款，一次付清，不自动续费。核实付款即开始计时，即使尚未连接主机。续费接在剩余时长之后。</p>
  <p>到期后主机仍可单机使用，手机与观影电脑暂停访问同步影院。退出或注销不会自动退款。全额退款收回该笔未用时长，其他订单的时长不变。交付故障、重复扣费及依法享有的退款救济可联系收款方处理。</p>
  <form method="dialog"><button class="wide">返回订单</button></form>
</dialog>
<dialog id="privacy" aria-labelledby="privacyTitle">
  <h2 id="privacyTitle">同步服务隐私政策</h2><small>版本 ${agreement.privacyRev}</small>
  <p>巡影通过邮箱验证码确认身份，使用 Cloudflare 服务处理邮件、登录、设备、订单和同步数据。收款方 Waffo Pancake 及所选支付渠道处理付款邮箱、商品、金额和交易信息。巡影不保存支付密码。</p>
  <p>服务端加密保存同步副本并托管影院密钥，可为已验证设备恢复片库、进度、偏好及获准共享的登录。原始 Cue 聊天和附件留在本机，不参与同步。</p>
  <p>通行证失效后，云端副本保留 180 天。主动清空或注销会提前清理。注销解除邮箱关联，依法保留对账、退款和法定留档所必需的去关联结算凭证。</p>
  <form method="dialog"><button class="wide">返回订单</button></form>
</dialog>`;

function option(plan: keyof typeof plans, name: string, description: string) {
  const { priceCents, days } = plans[plan];
  return `<label class="choice"><input type="radio" name="plan" value="${plan}" ${plan === "year" ? "checked" : ""}>
    <span><b>${name}</b><small>${days} 天 · ${description}</small></span><strong><sup>¥</sup>${priceCents / 100}</strong></label>`;
}

function checkout() {
  return `${header(false)}<main class="checkout">
    <section class="art">
      <div class="scene" aria-hidden="true">
        <img class="horizon" alt="" src="${eclipse}">
        <div class="ticket"><div><b>Mediary Sync</b><p>一座影院 · 最多 5 台设备</p>
          <div><span id="card">年卡</span><strong id="duration">365 天</strong></div></div>
          <aside><img alt="" src="${seal}"><i></i></aside></div>
      </div>
      <h2>合上电脑，手机接着看<i></i></h2>
      <p>同一个邮箱，片库、进度和 Cue 偏好跟着你走。<br>需配合电脑或 NAS 主机使用。单机永久免费。</p>
    </section>
    <section class="bill">
      <h1 id="heading">开通同步通行证</h1>${identity}${message}
      <div id="purchase">
        <fieldset aria-label="选择时长">
          ${option("year", "首发年卡", "一次付清")}
          ${option("month", "月卡", "与年卡权益相同")}
        </fieldset>
        <dl>
          <div><dt>可用设备</dt><dd>最多 5 台，含 1 台电脑或 NAS 主机</dd></div>
          <div><dt>生效时间</dt><dd id="start">核实付款后立即生效</dd></div>
          <div><dt>预计到期</dt><dd><time id="deadline">登录后显示</time> <small>北京时间</small></dd></div>
        </dl>
        <div class="legal"><input id="agree" type="checkbox" disabled><div><label for="agree">我已阅读并同意</label>
          <button type="button" class="link" id="readTerms">服务条款</button> 和
          <button type="button" class="link" id="readPrivacy">隐私政策</button></div></div>
        <button id="pay" type="button" class="wide primary" disabled>先验证邮箱</button>
        <p class="merchant">支持微信支付、支付宝 · Waffo Pancake 收款<br>一次付清，不自动续费</p>
      </div>
      <div id="return" hidden>
        <div id="current" aria-live="polite"></div>
        <div class="actions"><a class="primary button" id="resume" target="_blank" rel="noopener noreferrer" hidden>继续支付</a>
          <button type="button" id="check" hidden>重新核单</button>
          <a href="${PORTAL_PATHS.checkout}" class="link" id="another" hidden>返回购卡</a></div>
      </div>
    </section>
  </main>${footer}${legal}`;
}

const orders = `${header(true)}<main class="history">
  <h1>我的订单</h1>${identity}${message}
  <p id="balance" aria-live="polite"></p>
  <section id="orders" aria-label="订单记录"></section>
  <button id="more" type="button" hidden>查看更多订单</button>
</main>${footer}`;

const deletion = `<main class="deletion">
  <div class="brand">${wordmark}</div><h1>注销巡影 Mediary 同步账号</h1>
  <div id="deleteStart">${identity}
    <p>注销后将永久删除同步账号和邮箱关联，立即断开所有设备，剩余同步时长作废。云端片库副本、进度、偏好、共享登录和字幕将开始清理，无需等待 180 天。</p>
    <p><strong>网盘原片和电脑本地片库不受影响。</strong>注销不会自动退款。仅保留对账、退款和法定留档必需的去关联结算凭证。</p>
    <p>无需安装应用。请登录后重新验证当前邮箱，最后由你确认。受理后可在本页查看清理进度，完成后回执保留 7 天。</p>
    <div class="actions"><button id="sendDelete" type="button" disabled>登录并验证邮箱</button>
      <button id="cancel" class="link" type="button">保留账号</button></div>
  </div>
  <section id="final" hidden>
    <h2>确认永久注销？</h2>
    <p>将永久删除 <strong id="deleteEmail"></strong> 的同步账号和云端副本，断开所有设备，剩余时长作废。此操作无法撤销。</p>
    <p>网盘原片和本地片库不变。仅保留依法对账、退款和法定留档必需的去关联凭证。</p>
    <div class="actions"><button id="keep" type="button">保留账号</button>
      <button id="confirm" type="button" class="danger">确认永久注销</button></div>
  </section>
  <section id="receipt" aria-live="polite" hidden>
    <h2 id="receiptTitle"></h2><p id="progress"></p>
    <div class="actions"><button type="button" id="retryReceipt" hidden>继续查询</button>
      <button type="button" id="startOver" class="link" hidden>返回账号验证</button></div>
  </section>${message}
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
    const title = page === "checkout" ? "同步通行证" : page === "orders" ? "我的订单" : "注销账号";
    const content = page === "checkout" ? checkout() : page === "orders" ? orders : deletion;
    // Only fixed markup, local art and the random nonce are interpolated. All
    // identity, query-string and API data is handled as text by the client.
    return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
      <title>${title} · 巡影 Mediary</title><style nonce="${nonce}">${portalStyle}</style></head>
      <body>${content}${login}<noscript>请启用 JavaScript 以验证邮箱和查看账号状态。</noscript>
      <script nonce="${nonce}">${portalClient(page)}</script></body></html>`,
    { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
  } catch (error) {
    return new Response("此页面暂时不可用。", { status: error instanceof HttpError ? error.status : 503, headers });
  }
}
