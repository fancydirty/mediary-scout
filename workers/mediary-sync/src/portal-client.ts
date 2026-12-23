import { agreement, plans } from "./orders.js";
import { POLL_SECONDS } from "./pass-ledger.js";

// No bundler or browser dependencies: the Worker emits one nonce-bearing
// script, containing only the shared login flow and the requested page.
const common = String.raw`
const $ = id => document.getElementById(id);
const auth = $("auth"), code = $("code");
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
    headers["X-Mediary-CSRF"] = data?.purpose === "login" ? "login" : session.csrfToken;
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
  $(auth.open ? "authError" : "message").textContent = message;
}

async function fresh() {
  const latest = await api("me");
  if (latest.csrfToken !== session?.csrfToken) {
    location.reload();
    throw {status:409};
  }
  session = latest;
}

async function action(...fields) {
  const token = session.actionChallenge;
  return {"X-Mediary-Challenge":token, "X-Mediary-Signature":await sign(...fields, token)};
}

function emailForm() {
  clearTimeout(auto);
  clearInterval(countdown);
  challenge = null;
  code.value = "";
  $("authError").textContent = "";
  $("emailForm").hidden = false;
  $("codeForm").hidden = true;
  auth.setAttribute("aria-labelledby", "authTitle");
  if (!auth.open) auth.showModal();
  $("email").focus();
}

function paint() {
  const cursor = Math.min(code.selectionStart ?? code.value.length, 5);
  digits.forEach((digit, i) => {
    digit.textContent = code.value[i] || "";
    digit.classList.toggle("point", i === cursor);
  });
  $("verify").disabled = verifying || code.value.length !== 6 || code.disabled;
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
  }
}

async function send(nextPurpose) {
  if (sending || verifying) return;
  sending = true;
  clearTimeout(auto);
  $("send").disabled = $("resend").disabled = true;
  $("authError").textContent = $("message").textContent = "";
  try {
    const login = nextPurpose === "login";
    if (!login) await fresh();
    const address = login ? $("email").value.trim() : session.email;
    const data = {surface:"portal", purpose:nextPurpose, clientProof};
    if (login) {
      data.email = address;
      if (existingOnly) data.existingOnly = true;
    }
    const sent = await api("otp/send", "POST", data, login ? {} : await action("otp/send", nextPurpose));
    if (login && !auth.open) return;
    challenge = sent;
    serverBase = sent.resendAt - 60000 - performance.now();
    purpose = nextPurpose;
    $("emailForm").hidden = true;
    $("codeForm").hidden = false;
    $("sentTo").textContent = address;
    $("verify").textContent = login ? "确认登录" : "验证邮箱";
    $("swap").textContent = login ? "换个邮箱" : "取消验证";
    $("codeTitle").textContent = login ? "输入邮箱验证码" : "重新验证注销邮箱";
    auth.setAttribute("aria-labelledby", "codeTitle");
    code.disabled = false;
    code.value = "";
    code.removeAttribute("aria-invalid");
    if (!auth.open) auth.showModal();
    code.focus();
    paint();
    clearInterval(countdown);
    countdown = setInterval(tick, 250);
  } catch (e) {
    report(e);
    if (e.status === 429) return e.retry;
  }
  finally { sending = false; $("send").disabled = false; tick(); }
}

async function verify() {
  if (verifying || sending || !challenge || code.disabled || code.value.length !== 6) return;
  verifying = true;
  clearTimeout(auto);
  code.readOnly = true;
  $("authError").textContent = "";
  paint();
  tick();
  try {
    const {challengeId} = challenge;
    const value = code.value;
    const result = await api("otp/verify", "POST", {purpose, surface:"portal", clientProof, challengeId, code:value},
      {"X-Mediary-Signature":await sign("otp/verify", purpose, challengeId, value)});
    if (!auth.open) return;
    if (result.accountState === "unknown") {
      emailForm();
      $("authError").textContent = "这个邮箱没有巡影同步账号，请换个邮箱登录。";
      return;
    }
    closeAuth();
    verifying = false;
    code.readOnly = false;
    if (purpose === "login") {
      session = result;
      await display();
    } else {
      confirmDeletion(result);
    }
  } catch (e) {
    if (auth.open) {
      code.value = "";
      code.setAttribute("aria-invalid","true");
      if (e.status === 410) code.disabled = true;
      code.focus();
    }
    report(e);
  } finally {
    verifying = false;
    code.readOnly = false;
    tick();
    paint();
  }
}

function closeAuth() {
  clearTimeout(auto);
  clearInterval(countdown);
  challenge = null;
  code.value = $("email").value = "";
  paint();
  auth.close();
}

function inputCode(raw) {
  clearTimeout(auto);
  const clean = raw.normalize("NFKC").replace(/[^0-9]/g,"").slice(0,6);
  if (clean !== code.value) code.value = clean;
  code.removeAttribute("aria-invalid");
  $("authError").textContent = "";
  paint();
  if (clean.length === 6) auto = setTimeout(verify, 350);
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
$("emailForm").onsubmit = e => { e.preventDefault(); send("login"); };
$("codeForm").onsubmit = e => { e.preventDefault(); verify(); };
$("resend").onclick = () => send(purpose);
$("swap").onclick = () => { if (!verifying && !sending) purpose === "login" ? emailForm() : closeAuth(); };
$("close").onclick = () => { if (!verifying && !sending) closeAuth(); };
auth.oncancel = e => { e.preventDefault(); if (!verifying && !sending) closeAuth(); };

async function display() {
  viewSeq++;
  $("owner").textContent = session?.email || "请使用同步账号的邮箱登录";
  $("login").textContent = session ? "切换邮箱" : "登录";
  $("login").disabled = false;
  $("message").textContent = "";
  await showPage();
}
$("login").onclick = async () => {
  $("login").disabled = true;
  try {
    if (session) {
      await fresh();
      await api("logout", "POST", undefined, await action("logout"));
      session = null;
      await display();
    }
    emailForm();
  } catch (e) { report(e); }
  finally { $("login").disabled = false; }
};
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
function summary(order) {
  const article = element("article");
  const title = element("div", "", "row");
  const name = order.plan === "month" ? "月卡" : "首发年卡";
  title.append(element("b", name + " · " + order.days + " 天 · " + price(order)), element("span", labels[order.state], "state"));
  const dateLabel = order.settledAt ? "结算" : "下单";
  article.append(title, element("p", dateLabel + "时间 " + date(order.settledAt || order.acceptedAt) + "（北京时间）"),
    element("code", "订单号 " + order.ref));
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
function renderQuote() {
  const choice = plans[selected];
  const renew = session && session.passEnd > now();
  $("heading").textContent = renew ? "续费同步通行证" : "开通同步通行证";
  $("card").textContent = selected === "month" ? "月卡" : "年卡";
  $("duration").textContent = choice.days + " 天";
  $("start").textContent = renew ? "接续原到期时间" : "核实付款后立即生效";
  $("deadline").textContent = session ? date(Math.max(session.passEnd, now()) + choice.days * 86400000) : "登录后显示";
  pay.textContent = creating ? "正在创建订单…" : session ? "前往支付 " + price(choice) + " ↗" : "先验证邮箱";
  pay.disabled = creating || (!!session && (!agree.checked || session.accountState === "wiping"));
  agree.disabled = !session || creating || session.accountState === "wiping";
  options.forEach(input => { input.checked = input.value === selected; input.disabled = creating; });
}
for (const input of options) input.onchange = () => {
  selected = input.value;
  agree.checked = false;
  renderQuote();
};
agree.onchange = renderQuote;
$("readTerms").onclick = () => $("terms").showModal();
$("readPrivacy").onclick = () => $("privacy").showModal();

function returnView() {
  purchase.hidden = true;
  $("return").hidden = false;
  $("current").replaceChildren();
  $("resume").hidden = $("check").hidden = $("another").hidden = true;
  $("heading").textContent = "核对订单";
}
function showOrder(order) {
  returnView();
  $("card").textContent = order.plan === "month" ? "月卡" : "年卡";
  $("duration").textContent = order.days + " 天";
  $("heading").textContent = order.state === "paid" ? "付款已核实" : order.state === "pending" ? "等待付款确认" : labels[order.state];
  $("current").append(summary(order));
  if (order.passEnd) {
    const end = element("p","通行证到期时间（北京时间）");
    const time = element("time", date(order.passEnd));
    time.dateTime = new Date(order.passEnd).toISOString();
    end.append(time);
    $("current").append(end);
  }
  if (waiting(order)) $("current").append(element("p","已付款请勿重复支付，核实后将自动更新。"));
  $("check").hidden = order.state === "refunded" || order.state === "paid";
  $("another").hidden = waiting(order) || order.state === "review";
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
  if (!session) { emailForm(); return; }
  if (creating || !agree.checked) return;
  creating = $("login").disabled = true;
  renderQuote();
  $("message").textContent = "";
  try {
    await fresh();
    if (session.accountState === "wiping") throw {status:409};
    const plan = selected, requestId = crypto.randomUUID(), acceptedAt = session.serverTime;
    const { termsRev, privacyRev } = agreement;
    const signed = await action("orders/create", plan, requestId, termsRev, privacyRev, acceptedAt);
    const order = await api("orders", "POST", {plan, requestId, termsRev, privacyRev, acceptedAt}, signed);
    follow(order.ref);
    showOrder(order);
    // If a browser blocks the new tab, the same resumable link is visible.
    if (!$("resume").hidden) {
      window.open($("resume").href, "_blank", "noopener,noreferrer");
      if (waiting(order)) again(backoff);
    } else if (waiting(order)) await check();
  } catch (e) {
    if (e.ref) { follow(e.ref); await check(); }
    else {
      agree.checked = false;
      report(e);
      if (!e.status || e.status >= 500) {
        purchase.hidden = true;
        $("message").textContent = "暂时无法确认下单结果，请先在「我的订单」中核对。";
      }
    }
  } finally {
    creating = $("login").disabled = false;
    if (!purchase.hidden) renderQuote();
  }
};
async function showPage() {
  const expected = session, seq = ++viewSeq;
  clearTimeout(timer);
  checking = false;
  activeCheckSeq = 0;
  agree.checked = false;
  if (ref !== null) {
    returnView();
    if (!session) {
      $("current").textContent = "请登录下单时使用的邮箱，核实付款状态。";
    } else if (/^[\w-]{43}$/.test(ref)) {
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
    } else { $("message").textContent = "订单号无效，请前往「我的订单」核对。"; $("another").hidden = false; }
    return;
  }
  if (session) {
    let list;
    try { list = await api("orders"); }
    catch (e) {
      if (session !== expected || seq !== viewSeq) return;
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
    const open = list.orders.find(waiting);
    if (open) { follow(open.ref); showOrder({...open, passEnd:list.passEnd}); again(backoff); return; }
    session.passEnd = list.passEnd;
    if (list.orders.some(order => order.state === "review")) {
      $("message").textContent = "你有一笔订单正在复核中，请勿重复下单。";
    } else if (session.accountState === "wiping") {
      $("message").textContent = "云端副本正在清理，完成后再开通。旧副本无法恢复。";
    }
  }
  $("return").hidden = true;
  purchase.hidden = false;
  renderQuote();
}
`;

const historyPage = String.raw`
const existingOnly = true;
let next;
function balance(until) {
  $("balance").textContent = until ? "通行证" + (until > now() ? "有效至 " : "已于 ") + date(until) +
    (until > now() ? "" : " 到期") + "（北京时间）" : "暂无通行证时长";
}
function entry(order) {
  const article = summary(order);
  const actions = element("div", "", "actions");
  const resume = element("a","继续支付","button primary");
  checkoutLink(resume, order);
  actions.append(resume);
  if (order.state !== "refunded") {
    const check = element("button","重新核单");
    check.type = "button";
    check.onclick = async () => {
      check.disabled = true;
      $("message").textContent = "";
      try {
        const latest = await api("orders/" + encodeURIComponent(order.ref) + "/check", "POST");
        if (!article.isConnected) return;
        balance(latest.passEnd);
        article.replaceWith(entry(latest));
        $("message").textContent = "核单完成 · " + labels[latest.state];
      } catch (e) { report(e); }
      finally { check.disabled = false; }
    };
    actions.append(check);
  }
  if (!resume.hidden || order.state !== "refunded") article.append(actions);
  return article;
}
async function load() {
  const expected = session, seq = viewSeq;
  $("more").disabled = true;
  try {
    const list = await api("orders" + (next ? "?before=" + encodeURIComponent(next) : ""));
    if (session !== expected || seq !== viewSeq) return;
    balance(list.passEnd);
    for (const order of list.orders) $("orders").append(entry(order));
    if (!next && !list.orders.length) $("orders").append(element("p","这个账号还没有订单。"));
    next = list.next;
    $("more").hidden = !next;
  } catch (e) {
    if (session !== expected || seq !== viewSeq) return;
    if (!next && !$("orders").children.length) {
      const retry = element("button", "重新加载");
      retry.type = "button";
      retry.onclick = () => load().catch(report);
      $("orders").append(element("p", "订单记录加载失败，请稍后重试。"), retry);
    }
    report(e);
  } finally {
    if (session === expected && seq === viewSeq) $("more").disabled = false;
  }
}
$("more").onclick = () => load().catch(report);
async function showPage() {
  const seq = ++viewSeq;
  next = null;
  $("orders").replaceChildren();
  $("more").hidden = true;
  $("balance").textContent = "";
  if (session && seq === viewSeq) await load();
}
`;


const deletionPage = String.raw`
const existingOnly = true;
const receiptKey = "mediary-deletion-receipt";
let intent, receiptTimer, retryTimer, submitting = false;
const sendDelete = $("sendDelete");
function reset() {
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
  if (!session) return emailForm();
  sendDelete.disabled = $("login").disabled = true;
  const delay = await send("delete_account");
  $("login").disabled = false;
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
  $("owner").textContent = $("deleteEmail").textContent = "";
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
  try { session = await api("me"); }
  catch (e) { if (e.status !== 401) throw e; }
  await display();
}
start().catch(report);
`;

export function portalClient(page: "checkout" | "orders" | "deletion") {
  const configuration = `const plans=${JSON.stringify(plans)}, agreement=${JSON.stringify(agreement)}, backoff=${JSON.stringify(POLL_SECONDS)};`;
  const view = page === "deletion" ? deletionPage : orderDetails + (page === "checkout" ? configuration + checkout : historyPage);
  return '(() => { "use strict";\n' + common + view + boot + "\n})();";
}
