import { agreement, plans } from "./orders.js";
import { POLL_SECONDS } from "./pass-ledger.js";

// No bundler or browser dependencies: the Worker emits one nonce-bearing
// script, containing only the shared login flow and the requested page.
const common = String.raw`
const $ = id => document.getElementById(id);
const email = $("email"), code = $("code");
let handoffTicket = null, broughtEmail = false, ready = false;
if (location.pathname === "/checkout" && location.hash) {
  const tickets = new URLSearchParams(location.hash.slice(1)).getAll("t");
  history.replaceState(null, "", location.pathname + location.search);
  if (tickets.length) handoffTicket = tickets.length === 1 ? tickets[0] : "";
}
const digits = Array.from(document.querySelectorAll(".code span"));
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+","-").replaceAll("/","_").replace(/=+$/, "");
const fmt = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "long",
  day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const date = value => fmt.format(new Date(value));
let keys, clientProof, session, challenge, purpose, verifying = false, sending = false, auto, countdown, viewSeq = 0;
let serverBase = Date.now() - performance.now();
const now = () => serverBase + performance.now();

// A read/write transaction elects one installation even across two first
// tabs. IndexedDB clones the CryptoKey, not an export of its private bytes.
async function installation() {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("mediary-sync-portal", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("installation");
    req.onsuccess = () => resolve(req.result);
    req.onerror = req.onblocked = () => reject(new Error());
  });
  try {
    const candidate = await crypto.subtle.generateKey({name:"ECDSA", namedCurve:"P-256"}, false, ["sign","verify"]);
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("installation", "readwrite");
      const store = tx.objectStore("installation"), req = store.get("p256");
      req.onsuccess = () => { if (!req.result) store.add(candidate, "p256"); };
      tx.oncomplete = () => resolve(req.result || candidate);
      tx.onabort = tx.onerror = () => reject(new Error());
    });
  } finally { db.close(); }
}

async function sign(...fields) {
  const text = JSON.stringify(["mediary-sync-v2", location.origin, ...fields]);
  return encode(await crypto.subtle.sign({name:"ECDSA", hash:"SHA-256"}, keys.privateKey, new TextEncoder().encode(text)));
}

async function api(path, method = "GET", data, extra = {}) {
  const headers = { "X-Mediary-Client-Proof": clientProof, ...extra };
  if (method !== "GET") {
    headers["X-Mediary-CSRF"] = data?.purpose === "login" || path === "checkout/handoff/redeem" ? "login" : session.csrfToken;
    if (data) headers["Content-Type"] = "application/json";
  } else if (session?.csrfToken && (path === "orders" || path.startsWith("orders?") || path.startsWith("orders/"))) {
    headers["X-Mediary-CSRF"] = session.csrfToken;
  }
  const res = await fetch("/v2/" + path, { method, headers, body: data && JSON.stringify(data),
    credentials:"same-origin", cache:"no-store", redirect:"error", signal:AbortSignal.timeout(18000) });
  const body = res.status === 204 ? null : await res.json();
  if (!res.ok) throw {status:res.status, reason:body.error, ref:body.ref, retry:Number(res.headers.get("Retry-After"))};
  if (body?.serverTime) serverBase = body.serverTime - performance.now();
  return body;
}

function report(error) {
  if (error.status === 401 && session && error.reason !== "invalid_code") {
    location.reload();
    return;
  }
  const message = error.reason === "invalid_code" ? "验证码不对，请核对最新邮件。" :
    error.status === 410 ? "验证已失效，请重新发送验证码。" :
    error.status === 429 ? "请在 " + (error.retry || 60) + " 秒后重试。" :
    error.status === 404 ? "当前账号没有这笔订单，请核对登录邮箱。" :
    error.status === 409 ? "账号状态已更新，请重新确认。" :
    error.status === 403 ? "当前身份无法执行此操作。" :
    error.status === 400 ? "请核对填写的信息，或刷新页面重试。" : "暂时无法连接服务，请稍后重试。";
  $(challenge || sending || verifying ? "authError" : "message").textContent = message;
}

async function fresh() {
  const latest = await api("me");
  if (latest.csrfToken !== session?.csrfToken) {
    location.reload();
    throw {status:409, reloaded:true};
  }
  session = latest;
}

async function action(...fields) {
  const token = session.actionChallenge;
  return {"X-Mediary-Challenge":token, "X-Mediary-Signature":await sign(...fields, token)};
}

function clearCode() {
  clearTimeout(auto);
  clearInterval(countdown);
  challenge = null;
  code.value = "";
  code.disabled = false;
  code.removeAttribute("aria-invalid");
  $("codeEmail").textContent = $("authError").textContent = "";
  paint();
}

function renderIdentity() {
  $("stageEmail").hidden = !!session || !!challenge;
  $("stageCode").hidden = !challenge;
  $("stageVerified").hidden = !session || !!challenge;
  $("verifiedEmail").textContent = session?.email || "";
  if ($("ticketNotice")) $("ticketNotice").hidden = !session || !broughtEmail;
  if ($("ticketEmail")) $("ticketEmail").textContent = session && broughtEmail ? session.email : "";
  if ($("emailBadge")) $("emailBadge").hidden = !session;
  $("send").disabled = email.readOnly = sending || verifying || !ready;
  $("swapEmail").disabled = sending || verifying;
  if ($("deleteActions")) $("deleteActions").hidden = !session || !!challenge;
  if ($("pay")) renderQuote();
}

function paint() {
  const cursor = Math.min(code.selectionStart ?? code.value.length, 5);
  digits.forEach((digit, i) => {
    digit.textContent = code.value[i] || "";
    digit.classList.toggle("point", i === cursor);
  });
  $("verify").disabled = sending || verifying || code.disabled;
}

function tick() {
  if (!challenge) return;
  const left = Math.ceil((challenge.resendAt - now()) / 1000);
  $("resend").disabled = left > 0 || sending || verifying;
  $("resend").textContent = left > 0 ? left + " 秒后可重发" : "重新发送";
  if (challenge.expiresAt <= now() && !code.disabled) {
    code.disabled = true;
    $("authError").textContent = "验证码已失效，请重新发送。";
    paint();
    if ($("pay")) renderQuote();
  }
}

async function send(nextPurpose) {
  if (!ready || sending || verifying) return;
  const login = nextPurpose === "login";
  const address = login ? email.value.trim() : session.email;
  if (login && (!email.validity.valid || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))) {
    $("authError").textContent = "请填写正确的邮箱地址，例如 name@example.com。";
    email.setAttribute("aria-invalid", "true");
    email.focus();
    return;
  }
  sending = true;
  clearTimeout(auto);
  $("resend").disabled = true;
  $("authError").textContent = $("message").textContent = "";
  renderIdentity();
  try {
    if (!login) await fresh();
    const data = {surface:"portal", purpose:nextPurpose, clientProof};
    if (login) {
      data.email = address;
      if (existingOnly) data.existingOnly = true;
    }
    const sent = await api("otp/send", "POST", data, login ? {} : await action("otp/send", nextPurpose));
    clearCode();
    challenge = sent;
    serverBase = sent.resendAt - 60000 - performance.now();
    purpose = nextPurpose;
    $("codeEmail").textContent = address;
    $("codeHint").textContent = login ? "验证码已发到这个邮箱，10 分钟内有效。请填写最新的 6 位数字。" :
      "请用最新收到的注销验证码重新验证邮箱。验证后仍需你最后确认。";
    $("swapEmail").textContent = login ? "换个邮箱" : "取消验证";
    renderIdentity();
    code.focus();
    countdown = setInterval(tick, 250);
  } catch (e) {
    report(e);
    if (e.status === 429) return e.retry;
  } finally {
    sending = false;
    renderIdentity();
    tick();
    paint();
  }
}

async function verify() {
  if (verifying || sending || !challenge || code.disabled) return;
  if (code.value.length !== 6) {
    $("authError").textContent = "请输入完整的 6 位数字。";
    code.focus();
    return;
  }
  verifying = code.readOnly = true;
  clearTimeout(auto);
  $("authError").textContent = "";
  renderIdentity();
  paint();
  tick();
  try {
    const {challengeId} = challenge;
    const value = code.value;
    const result = await api("otp/verify", "POST", {purpose, surface:"portal", clientProof, challengeId, code:value},
      {"X-Mediary-Signature":await sign("otp/verify", purpose, challengeId, value)});
    clearCode();
    if (result.accountState === "unknown") {
      renderIdentity();
      $("authError").textContent = "这个邮箱没有巡影同步账号，请换个邮箱登录。";
      email.focus();
      return;
    }
    verifying = code.readOnly = false;
    if (purpose === "login") {
      email.value = "";
      session = result;
      await display();
    } else {
      confirmDeletion(result);
    }
  } catch (e) {
    if (challenge) {
      code.value = "";
      code.setAttribute("aria-invalid","true");
      if (e.status === 410) code.disabled = true;
      code.focus();
    }
    report(e);
  } finally {
    verifying = code.readOnly = false;
    renderIdentity();
    tick();
    paint();
  }
}

function inputCode(raw) {
  clearTimeout(auto);
  const clean = raw.normalize("NFKC").replace(/[^0-9]/g,"").slice(0,6);
  if (clean !== code.value) code.value = clean;
  code.removeAttribute("aria-invalid");
  $("authError").textContent = "";
  paint();
  if (!$("pay") && clean.length === 6) auto = setTimeout(verify, 350);
}

code.oninput = () => inputCode(code.value);
code.onpaste = e => {
  e.preventDefault();
  const value = e.clipboardData.getData("text").normalize("NFKC").replace(/[\s-]/g,"");
  if (/^\d{6}$/.test(value)) inputCode(value);
  else $("authError").textContent = "请粘贴完整的 6 位验证码。";
};
code.onclick = e => {
  const rect = code.getBoundingClientRect();
  const index = Math.max(0, Math.min(code.value.length, Math.round(6 * (e.clientX - rect.left) / rect.width)));
  code.setSelectionRange(index, index);
  paint();
};
code.onselect = code.onkeyup = paint;
$("stageEmail").onsubmit = e => { e.preventDefault(); send("login"); };
$("stageCode").onsubmit = e => { e.preventDefault(); verify(); };
email.oninput = () => { email.removeAttribute("aria-invalid"); $("authError").textContent = ""; };
$("resend").onclick = () => send(purpose);
$("swapEmail").onclick = () => {
  if (verifying || sending) return;
  clearCode();
  renderIdentity();
  if (session) $("sendDelete").focus();
  else { email.focus(); email.select(); }
};

async function display() {
  viewSeq++;
  $("message").textContent = "";
  renderIdentity();
  await showPage();
}

async function changeEmail() {
  if (!session || sending || verifying || $("changeEmail").disabled) return;
  $("changeEmail").disabled = true;
  if ($("orderSwitch")) $("orderSwitch").disabled = true;
  const switching = ++viewSeq;
  let loggedOut = false;
  try {
    await fresh();
    await api("logout", "POST", undefined, await action("logout"));
    loggedOut = true;
    session = null;
    broughtEmail = false;
    if ($("agree")) { $("agree").checked = false; highlightAgreement(false); }
    clearCode();
    await display();
    email.focus();
  } catch (e) {
    if (!loggedOut && !e.reloaded && e.status !== 401 && switching === viewSeq) {
      try { await display(); } catch {}
    }
    report(e);
  } finally {
    $("changeEmail").disabled = false;
    if ($("orderSwitch")) $("orderSwitch").disabled = false;
  }
}
$("changeEmail").onclick = changeEmail;
for (const id of ["terms","privacy"]) {
  const dialog = $(id);
  if (!dialog) continue;
  const label = id === "terms" ? "Terms" : "Privacy";
  for (const trigger of [$("read" + label), $("foot" + label)]) {
    if (trigger) trigger.onclick = () => { dialog.showModal(); dialog.querySelector(".doc").scrollTop = 0; };
  }
  for (const close of dialog.querySelectorAll("[data-close]")) close.onclick = () => dialog.close();
  dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
}
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
`;

const orderDetails = String.raw`
const labels = {creating:"正在创建", pending:"待支付", unknown:"正在核对", expired:"已过期", review:"待复核",
  paid:"已支付", refunded:"已退款"};
const waiting = order => ["creating","unknown","pending"].includes(order.state);
const price = order => "¥" + (order.priceCents / 100).toFixed(order.priceCents % 100 ? 2 : 0);
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
const planName = order => order.plan === "month" ? "月卡" : "首发年卡";
function summary(order) {
  const article = element("article", "", "order");
  const title = element("div", "", "row");
  const status = order.state === "paid" ? " live" : waiting(order) || order.state === "review" ? " warn" : "";
  title.append(element("b", planName(order) + " · " + order.days + " 天"), element("span", labels[order.state], "state-pill" + status));
  const dateLabel = order.settledAt ? "结算" : "下单";
  article.append(title, element("p", price(order) + " · " + dateLabel + "时间 " + date(order.settledAt || order.acceptedAt) + "（北京时间）"),
    element("code", "订单号 " + order.ref, "order-ref"));
  if (order.state === "review") article.append(element("p","正在复核付款或退款信息，请勿重复下单。"));
  if (order.checkoutUrl) article.append(element("p","请在北京时间 " + date(order.checkoutUntil) + " 前完成支付。"));
  return article;
}
function checkoutLink(link, order) {
  const valid = order.state === "pending" && order.checkoutUrl && order.checkoutUntil > now();
  link.removeAttribute("href");
  link.hidden = !valid;
  if (valid) {
    const url = new URL(order.checkoutUrl);
    if (url.protocol !== "https:" || url.origin !== "https://pancake.waffo.ai" || url.username || url.password) throw new Error();
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.onclick = e => {
      if (order.checkoutUntil <= now()) {
        e.preventDefault();
        link.hidden = true;
        $("message").textContent = "付款窗口已结束，请重新核单。";
      }
    };
  }
}
`;

const checkout = String.raw`
const params = new URLSearchParams(location.search);
let existingOnly = params.has("ref");
const options = Array.from(document.querySelectorAll('input[name="plan"]'));
const agree = $("agree"), pay = $("pay"), purchase = $("purchase");
let ref = params.get("ref"), timer, checking = false, activeCheckSeq = 0, creating = false, retryIndex = 0;
let selected = params.get("plan") === "month" ? "month" : "year";
let loadingOrders = false;
$("orderSwitch").onclick = changeEmail;
function renderQuote() {
  if (purchase.hidden || existingOnly) return;
  const choice = plans[selected];
  const renew = session && session.passEnd > now();
  $("heading").textContent = renew ? "续费同步通行证" : "开通同步通行证";
  $("kicker").textContent = (renew ? "续费" : "开通") + " · MEDIARY SYNC";
  $("subhead").textContent = renew ? "一次性付款，续费时长接在当前到期之后。" : "一次付清，不自动续费。";
  $("card").textContent = selected === "month" ? "月卡" : "年卡";
  $("duration").textContent = choice.days + " 天";
  $("qPlan").textContent = planName({plan:selected}) + " · " + choice.days + " 天 · " + price(choice);
  $("qStart").textContent = renew ? "接续原到期时间（当前有效至 " + date(session.passEnd) + "）" : "核实付款后立即生效";
  const deadline = $("deadline");
  if (session) {
    const end = Math.max(session.passEnd, now()) + choice.days * 86400000;
    deadline.textContent = date(end);
    deadline.dateTime = new Date(end).toISOString();
  } else {
    deadline.textContent = "验证邮箱后显示";
    deadline.removeAttribute("datetime");
  }
  pay.textContent = creating ? "正在创建订单…" : session ? "前往支付 " + price(choice) :
    challenge ? "确认验证码" : "验证邮箱并继续";
  pay.disabled = !ready || creating || sending || verifying || loadingOrders || !!(challenge && code.disabled) || session?.accountState === "wiping";
  options.forEach(input => { input.checked = input.value === selected; input.disabled = creating; });
}
for (const input of options) input.onchange = () => { selected = input.value; renderQuote(); };
function highlightAgreement(show) {
  $("agreeErr").hidden = !show;
  $("agreeRow").classList.toggle("is-warn", show);
  agree.setAttribute("aria-invalid", String(show));
  if (show) agree.focus();
}
agree.onchange = () => { if (agree.checked) highlightAgreement(false); };

function returnView() {
  purchase.hidden = true;
  $("return").hidden = false;
  $("billnote").hidden = $("subhead").hidden = true;
  $("orderEmail").textContent = session?.email || "";
  $("current").replaceChildren();
  $("resume").hidden = $("check").hidden = $("another").hidden = true;
  $("heading").textContent = "核对订单";
  $("kicker").textContent = "订单 · MEDIARY SYNC";
}
function showOrder(order) {
  returnView();
  const paid = order.state === "paid", current = $("current");
  $("card").textContent = order.plan === "month" ? "月卡" : "年卡";
  $("duration").textContent = order.days + " 天";
  $("heading").textContent = paid ? "付款已核实" : waiting(order) ? "等待付款确认" : labels[order.state];
  $("kicker").textContent = (paid ? "完成" : "订单") + " · MEDIARY SYNC";
  $("orderIdentity").hidden = paid;
  if (paid) {
    const time = element("time", date(order.passEnd), "big");
    time.dateTime = new Date(order.passEnd).toISOString();
    const steps = element("ol", "", "nextsteps");
    steps.append(element("li", "回到巡影，在手机或另一台电脑上用同一个邮箱登录。"),
      element("li", "在主机「设置 → 设备与同步」里确认共享的网盘。"));
    current.append(element("div", "✓", "receipt-mark"), element("p", "通行证已绑定 " + session.email + "，有效至"),
      time, element("small", "北京时间 · 到期后不自动续费"), steps);
  } else {
    current.append(summary(order));
    if (waiting(order)) current.append(element("p","已付款请勿重复支付，核实后将自动更新。","notice"));
  }
  $("check").hidden = order.state === "refunded" || paid;
  const another = $("another");
  another.hidden = order.state === "review";
  another.href = paid ? "/orders" : "/checkout";
  another.className = paid ? "button primary" : "link quiet";
  another.textContent = paid ? "查看权益与订单" : "返回购卡";
  $("resume").textContent = "继续支付 " + price(order);
  checkoutLink($("resume"), order);
}
function again(delays) {
  if (retryIndex < delays.length) timer = setTimeout(check, delays[retryIndex++] * 1000);
}
async function check() {
  if (!session || !ref || (checking && activeCheckSeq === viewSeq)) return;
  const target = ref, expected = session, seq = viewSeq;
  clearTimeout(timer);
  checking = $("check").disabled = true;
  activeCheckSeq = seq;
  $("message").textContent = "";
  try {
    const order = await api("orders/" + encodeURIComponent(target) + "/check", "POST");
    if (seq !== viewSeq || ref !== target || session !== expected) return;
    showOrder(order);
    if (waiting(order)) again(order.retryAfterSeconds || backoff);
  } catch (e) {
    if (seq !== viewSeq || ref !== target || session !== expected) return;
    report(e);
    const keepCurrent = (e.status === 429 || e.status >= 500) && $("current").children.length > 0;
    if (!keepCurrent) {
      $("another").hidden = false;
      $("check").hidden = e.status === 404;
    } else {
      $("check").hidden = false;
    }
    if (!e.status || e.status >= 500) again(backoff);
  } finally {
    if (activeCheckSeq === seq && seq === viewSeq && session === expected && ref === target) {
      checking = $("check").disabled = false;
      activeCheckSeq = 0;
    }
  }
}
$("check").onclick = () => { retryIndex = 0; check(); };
function follow(target) {
  ref = target;
  existingOnly = true;
  history.replaceState(null, "", "/checkout?ref=" + encodeURIComponent(ref));
  retryIndex = 0;
  returnView();
}
pay.onclick = async () => {
  if (creating || loadingOrders || !ready || sending || verifying || ref !== null) return;
  if (!session) return challenge ? verify() : send("login");
  if (!agree.checked) return highlightAgreement(true);
  creating = $("changeEmail").disabled = true;
  renderQuote();
  $("message").textContent = "";
  try {
    await fresh();
    if (session.accountState === "wiping") throw {status:409};
    if (!agree.checked) return highlightAgreement(true);
    const plan = selected, requestId = crypto.randomUUID(), acceptedAt = session.serverTime;
    const { termsRev, privacyRev } = agreement;
    const signed = await action("orders/create", plan, requestId, termsRev, privacyRev, acceptedAt);
    if (!agree.checked) return highlightAgreement(true);
    const order = await api("orders", "POST", {plan, requestId, termsRev, privacyRev, acceptedAt}, signed);
    follow(order.ref);
    showOrder(order);
    if (!$("resume").hidden) {
      window.open($("resume").href, "_blank", "noopener,noreferrer");
      if (waiting(order)) again(backoff);
    } else if (waiting(order)) await check();
  } catch (e) {
    if (e.ref) { follow(e.ref); await check(); }
    else {
      report(e);
      if (!e.status || e.status >= 500) {
        purchase.hidden = true;
        $("message").textContent = "暂时无法确认下单结果，请先在「权益与订单」中核对。";
      }
    }
  } finally {
    creating = $("changeEmail").disabled = false;
    renderQuote();
  }
};
$("another").onclick = e => {
  if ($("another").pathname !== "/checkout") return;
  e.preventDefault();
  ref = null;
  existingOnly = false;
  history.replaceState(null, "", "/checkout?plan=" + selected);
  // Keep server-side conflict protection, but let the buyer revisit the quote.
  showPage(true).catch(report);
};
async function showPage(revisit = false) {
  const expected = session, seq = ++viewSeq;
  clearTimeout(timer);
  checking = false;
  activeCheckSeq = 0;
  loadingOrders = false;
  $("return").hidden = true;
  $("orderIdentity").hidden = false;
  $("current").replaceChildren();
  $("orderEmail").textContent = "";
  purchase.hidden = false;
  $("planStep").hidden = $("reviewStep").hidden = $("emailNumber").hidden = existingOnly;
  $("send").hidden = !existingOnly;
  $("billnote").hidden = $("subhead").hidden = existingOnly;
  if (ref !== null) {
    if (!session) {
      $("heading").textContent = "核对订单";
      $("kicker").textContent = "订单 · MEDIARY SYNC";
      $("emailHint").textContent = "请验证下单时使用的邮箱，核实付款状态。";
      return;
    }
    returnView();
    if (/^[\w-]{43}$/.test(ref)) {
      try {
        const order = await api("orders/" + encodeURIComponent(ref));
        if (session !== expected || seq !== viewSeq) return;
        showOrder(order);
        if (waiting(order)) await check();
      } catch (e) {
        if (session !== expected || seq !== viewSeq) return;
        if (e.status === 404 || e.status === 401) {
          report(e);
          $("another").hidden = false;
          $("check").hidden = true;
        } else {
          await check();
        }
      }
    } else { $("message").textContent = "订单号无效，请前往「权益与订单」核对。"; $("another").hidden = false; }
    return;
  }
  if (session) {
    loadingOrders = true;
    renderQuote();
    let list;
    try { list = await api("orders"); }
    catch (e) {
      if (session !== expected || seq !== viewSeq) return;
      loadingOrders = false;
      returnView();
      $("current").textContent = "暂时无法读取订单状态，请重试。";
      const retry = element("button", "重新加载");
      retry.type = "button";
      retry.onclick = () => showPage().catch(report);
      $("current").append(element("p", ""), retry);
      report(e);
      return;
    }
    if (session !== expected || seq !== viewSeq) return;
    loadingOrders = false;
    const open = list.orders.find(waiting);
    if (open && !revisit) { follow(open.ref); showOrder({...open, passEnd:list.passEnd}); again(backoff); return; }
    session.passEnd = list.passEnd;
    if (open) {
      $("message").textContent = "还有一笔订单待核实，可在「权益与订单」中继续支付。";
    } else if (list.orders.some(order => order.state === "review")) {
      $("message").textContent = "你有一笔订单正在复核中，请勿重复下单。";
    } else if (session.accountState === "wiping") {
      $("message").textContent = "云端副本正在清理，完成后再开通。旧副本无法恢复。";
    }
  }
  renderQuote();
}
`;

const historyPage = String.raw`
const existingOnly = true;
let next, toastTimer;
function balance(until) {
  const live = until > now(), empty = !until;
  const pass = $("passCard");
  pass.classList.toggle("is-empty", empty);
  pass.classList.toggle("is-expired", !empty && !live);
  $("passSide").hidden = empty;
  $("passState").textContent = "同步通行证 · " + (empty ? "未开通" : live ? "有效" : "已到期");
  $("balance").textContent = empty ? "还没开通多端同步" :
    (live ? "有效至 " : "同步已于 ") + date(until) + (live ? "" : " 暂停");
  $("renew").textContent = empty ? "了解并开通 · 首发年卡 " + price(plans.year) : "续费通行证";
  const sub = $("passSub");
  if (empty) sub.textContent = "用一个邮箱，让最多 5 台设备共用同一座影院。单机功能永久免费。";
  else if (live) sub.textContent = "还剩 " + Math.ceil((until - now()) / 86400000) + " 天 · 北京时间 · 到期不自动扣款，本机照常免费使用";
  else {
    const purge = until + 180 * 86400000;
    const retention = session.accountState === "wiping" ? "云端副本正在清理，无法恢复。" :
      purge <= now() ? "云端副本保留期已结束。" : "云端副本保留至 " + date(purge) + "（北京时间），期间续费即可恢复。";
    sub.textContent = "本机照常使用，手机和观影电脑暂停访问。" + retention;
  }
}
function entry(order) {
  const article = summary(order);
  const actions = element("div", "", "actions");
  const resume = element("a","继续支付","button primary");
  checkoutLink(resume, order);
  actions.append(resume);
  if (order.state !== "refunded") {
    const check = element("button","重新核单","link");
    check.type = "button";
    check.onclick = async () => {
      check.disabled = true;
      $("message").textContent = "";
      const seq = viewSeq;
      try {
        const latest = await api("orders/" + encodeURIComponent(order.ref) + "/check", "POST");
        if (!article.isConnected || seq !== viewSeq) return;
        balance(latest.passEnd);
        article.replaceWith(entry(latest));
        $("message").textContent = "核单完成 · " + labels[latest.state];
      } catch (e) { if (article.isConnected && seq === viewSeq) report(e); }
      finally { check.disabled = false; }
    };
    actions.append(check);
  }
  const copy = element("button","复制订单号","link quiet");
  copy.type = "button";
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(order.ref);
      $("toast").textContent = "订单号已复制";
      $("toast").classList.add("on");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => $("toast").classList.remove("on"), 2000);
    } catch { $("message").textContent = "无法写入剪贴板，请选中订单号手动复制。"; }
  };
  actions.append(copy);
  article.append(actions);
  return article;
}
async function load(recheck = false) {
  const expected = session, seq = viewSeq;
  $("more").disabled = $("refreshCheck").disabled = true;
  const first = !next || recheck;
  try {
    let list = await api("orders" + (first ? "" : "?before=" + encodeURIComponent(next)));
    if (session !== expected || seq !== viewSeq) return;
    if (recheck) {
      const checkedOrder = list.orders.find(waiting) || list.orders.find(order => order.state !== "refunded");
      if (checkedOrder) {
        const result = await api("orders/" + encodeURIComponent(checkedOrder.ref) + "/check", "POST");
        if (session !== expected || seq !== viewSeq) return;
        list = await api("orders");
        if (session !== expected || seq !== viewSeq) return;
        $("message").textContent = "核单完成 · " + labels[result.state];
      } else $("message").textContent = "已更新通行证状态。";
    }
    balance(list.passEnd);
    if (first) $("orders").replaceChildren();
    for (const order of list.orders) $("orders").append(entry(order));
    if (first && !list.orders.length) $("orders").append(element("p","这个账号还没有订单。开通通行证后，订单和核实状态会出现在这里。","empty-note"));
    next = list.next;
    const count = $("orders").querySelectorAll("article").length;
    $("orderCount").textContent = count ? (next ? "已显示 " : "") + count + " 笔订单" : "";
    $("more").hidden = !next;
  } catch (e) {
    if (session !== expected || seq !== viewSeq) return;
    if (first && !$("orders").children.length) {
      const retry = element("button", "重新加载");
      retry.type = "button";
      retry.onclick = () => load().catch(report);
      $("orders").append(element("p", "订单记录加载失败，请稍后重试。"), retry);
    }
    report(e);
  } finally {
    if (session === expected && seq === viewSeq) $("more").disabled = $("refreshCheck").disabled = false;
  }
}
$("refreshCheck").onclick = () => load(true).catch(report);
$("more").onclick = () => load().catch(report);
async function showPage() {
  next = null;
  $("orders").replaceChildren();
  $("more").hidden = true;
  $("balance").textContent = $("passSub").textContent = $("orderCount").textContent = "";
  $("historyBody").hidden = !session;
  if (session) {
    balance(session.passEnd);
    await load();
  }
}
`;

const deletionPage = String.raw`
const existingOnly = true;
const receiptKey = "mediary-deletion-receipt";
let intent, receiptTimer, retryTimer, submitting = false;
const sendDelete = $("sendDelete");
function step(index) {
  document.querySelectorAll(".delsteps li").forEach((item, i) => {
    if (i === index) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });
}
function reset() {
  step(0);
  intent = null;
  $("final").hidden = $("receipt").hidden = true;
  $("deleteEmail").textContent = $("message").textContent = "";
  $("deleteStart").hidden = false;
  sendDelete.disabled = false;
  sendDelete.textContent = session ? "发送注销验证码" : "登录并验证邮箱";
}
function showPage() {
  clearInterval(retryTimer);
  reset();
}
$("cancel").onclick = () => {
  $("message").textContent = "已取消注销。";
  $("cancel").focus();
};
sendDelete.onclick = async () => {
  if (!session) return;
  sendDelete.disabled = $("changeEmail").disabled = true;
  const delay = await send("delete_account");
  $("changeEmail").disabled = false;
  if (!delay) { sendDelete.disabled = false; return; }
  const until = now() + delay * 1000;
  $("message").textContent = "为保护账号，发送下一封邮件前请稍候。";
  retryTimer = setInterval(() => {
    const remaining = Math.ceil((until - now()) / 1000);
    if (remaining > 0) sendDelete.textContent = remaining + " 秒后可发送";
    else { clearInterval(retryTimer); reset(); }
  }, 250);
};
function confirmDeletion(proof) {
  intent = proof;
  step(1);
  $("deleteEmail").textContent = session.email;
  $("deleteStart").hidden = true;
  $("final").hidden = false;
  $("keep").focus();
}
$("keep").onclick = () => {
  reset();
  sendDelete.focus();
};

async function lookup(receipt) {
  clearTimeout(receiptTimer);
  session = intent = null;
  $("deleteStart").hidden = $("final").hidden = true;
  $("verifiedEmail").textContent = $("deleteEmail").textContent = "";
  step(2);
  $("timeline").hidden = true;
  $("receipt").hidden = false;
  $("retryReceipt").hidden = $("startOver").hidden = true;
  $("receiptTitle").textContent = "正在查询注销回执";
  try {
    const res = await fetch("/v2/account/deletion", {
      headers: {Authorization:"Receipt " + receipt}, credentials:"omit", cache:"no-store", redirect:"error",
      signal:AbortSignal.timeout(10000)
    });
    if (res.status === 401) {
      $("receiptTitle").textContent = "暂未查到有效回执";
      $("progress").textContent = "请求可能未受理，或回执已过期。请先重新查询，再决定是否返回验证。";
      $("retryReceipt").hidden = $("startOver").hidden = false;
      return;
    }
    if (!res.ok) throw new Error();
    const result = await res.json();
    const done = result.state === "done";
    $("timeline").hidden = false;
    Array.from($("timeline").children).forEach((li, index) => li.classList.toggle("done", done || index < 2));
    $("receiptTitle").textContent = done ? "账号已注销" : "注销请求已受理";
    $("progress").textContent = done ? "清理完成 · " + date(result.doneAt) + "（北京时间）" :
      "正在清理 · " + date(result.acceptedAt) + "（北京时间）受理。可在本标签页刷新查看进度。";
    if (done) $("startOver").hidden = false;
    else receiptTimer = setTimeout(() => lookup(receipt), 3000);
  } catch {
    $("receiptTitle").textContent = "暂时无法查询";
    $("progress").textContent = "回执已保留，将自动重试。";
    $("retryReceipt").hidden = false;
    receiptTimer = setTimeout(() => lookup(receipt), 10000);
  }
}
$("retryReceipt").onclick = () => lookup(sessionStorage.getItem(receiptKey));
$("startOver").onclick = () => {
  sessionStorage.removeItem(receiptKey);
  location.reload();
};
$("confirm").onclick = async () => {
  if (submitting || !intent) return;
  const {deletionIntent, operationId, revision, receipt} = intent;
  submitting = $("confirm").disabled = $("keep").disabled = true;
  let saved = false;
  try {
    const signature = await sign("account/delete", deletionIntent, operationId, revision);
    // Save only the read capability, before the irreversible request leaves.
    // A lost 202 must be recoverable even after all login sessions are gone.
    sessionStorage.setItem(receiptKey, receipt);
    saved = true;
    await api("account", "DELETE", {confirm:true, revision}, {
      "X-Mediary-Deletion-Intent":deletionIntent, "Idempotency-Key":operationId, "X-Mediary-Signature":signature,
    });
    await lookup(receipt);
  } catch (e) {
    if (saved && (!e.status || e.status >= 500)) { await lookup(receipt); return; }
    if (saved) sessionStorage.removeItem(receiptKey);
    reset();
    if (!saved) $("message").textContent = "无法保存回执，未提交注销。请允许本站使用会话存储。";
    else report(e);
  } finally { submitting = $("confirm").disabled = $("keep").disabled = false; }
};
`;

const boot = String.raw`
async function start() {
  if (typeof receiptKey !== "undefined") {
    const receipt = sessionStorage.getItem(receiptKey);
    if (receipt) return lookup(receipt);
  }
  try {
    keys = await installation();
    if (keys.privateKey.extractable) throw new Error();
    clientProof = encode(await crypto.subtle.exportKey("raw", keys.publicKey));
  } catch {
    $("message").textContent = "无法使用浏览器安全存储。请允许本站使用 IndexedDB 后刷新。";
    return;
  }
  if (handoffTicket !== null) {
    try {
      const result = await api("checkout/handoff/redeem", "POST", {ticket:handoffTicket});
      if (result.ok) {
        session = result;
        broughtEmail = true;
      }
    } catch { /* Email verification remains available if the handoff fails. */ }
    finally { handoffTicket = null; }
    ready = true;
    await display();
    if (!session) $("authError").textContent = "验证链接已过期，再填一次邮箱就好";
    return;
  }
  try {
    session = await api("me");
    if (typeof receiptKey !== "undefined" && !session.rights.mayRequestOwnDeletion) session = null;
  } catch (e) { if (e.status !== 401) throw e; }
  ready = true;
  await display();
}
start().catch(report);
`;

export function portalClient(page: "checkout" | "orders" | "deletion") {
  const configuration = `const plans=${JSON.stringify(plans)}, agreement=${JSON.stringify(agreement)}, backoff=${JSON.stringify(POLL_SECONDS)};`;
  const view = page === "deletion" ? deletionPage : orderDetails + configuration + (page === "checkout" ? checkout : historyPage);
  return '(() => { "use strict";\n' + common + view + boot + "\n})();";
}
