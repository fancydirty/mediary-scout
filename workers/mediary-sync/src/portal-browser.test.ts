import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { chromium, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { accountId, address, attachCinema, origin } from "./billing-fixture.js";
import worker from "./index.js";
import { DAY, MINUTE } from "./store.js";
import { vaultId } from "./test-fixture.js";
import { buyer, checkoutBase, payment, paymentsFixture, type PaymentsFixture } from "./waffo-fixture.js";

const loopbackFetch = globalThis.fetch;
let browser: Awaited<ReturnType<typeof chromium.launch>>;
beforeAll(async () => {
  browser = await chromium.launch({
    // GitHub's Ubuntu runner includes Chrome but not the Playwright cache.
    ...(!existsSync(chromium.executablePath()) ? { channel: "chrome" } : {}),
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"],
  });
}, 30_000);
afterAll(async () => { await browser?.close(); });

// Chromium sees the real secure origin (including Origin, SameSite and
// __Host- cookie semantics). Every request is intercepted. The only network
// hop is to a loopback-only HTTP wrapper around the actual Worker fetch.
async function bridge(f: PaymentsFixture, context: BrowserContext, loseAcceptance = false,
  beforeFulfill?: (url: URL, method: string) => Promise<void> | undefined) {
  const calls: string[] = [];
  const errors: string[] = [];
  const server = createServer((req, res) => {
    async function handle() {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      const parts: Uint8Array[] = [];
      for await (const chunk of req) parts.push(chunk);
      const request = new Request(origin + req.url, { method: req.method!,
        headers, ...(parts.length ? { body: Buffer.concat(parts) } : {}) });
      const response = await worker.fetch(request, f.env, f.ctx);
      calls.push(req.method + " " + new URL(request.url).pathname + " " + response.status);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(new Uint8Array(await response.arrayBuffer()));
    }
    void handle().catch(() => { errors.push("loopback"); res.writeHead(500); res.end(); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback unavailable");
  context.on("page", page => {
    page.on("pageerror", e => errors.push(e.name));
    page.on("console", msg => {
      if (msg.type() === "error" && !msg.text().startsWith("Failed to load resource:")) errors.push("browser error");
    });
  });
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.href.startsWith(checkoutBase)) {
      const ref = url.pathname.split("/").at(-1)!;
      const session = f.create.mock.calls.find(([input]) => input.orderMerchantExternalId === ref);
      if (!session || session[0].successUrl !== origin + "/checkout?ref=" + ref) {
        errors.push("unknown checkout");
        return route.abort();
      }
      return route.fulfill({ contentType: "text/html", body: '<a id="back" href="' + session[0].successUrl + '">Return</a>' });
    }
    if (url.origin !== origin) { errors.push("unexpected origin"); return route.abort(); }
    const headers = await request.allHeaders();
    for (const key of ["host", "connection", "content-length", "accept-encoding"]) delete headers[key];
    const body = request.postData();
    const response = await loopbackFetch("http://127.0.0.1:" + address.port + url.pathname + url.search, {
      method: request.method(), headers, ...(body ? { body } : {}), redirect: "error",
    });
    if (loseAcceptance && request.method() === "DELETE" && response.status === 202) {
      await response.arrayBuffer();
      return route.abort("connectionreset");
    }
    const payload = Buffer.from(await response.arrayBuffer());
    const hold = beforeFulfill?.(url, request.method());
    if (hold) await hold;
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
      body: payload });
  });
  return { calls, errors, close: async () => {
    await context.close();
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  } };
}

async function layout(page: Page, width: number, stage: string) {
  if (process.env.MEDIARY_PORTAL_SHOTS) await page.screenshot({ path: process.env.MEDIARY_PORTAL_SHOTS + "/" + width + "-" + stage.replaceAll(" ", "-") + ".png", fullPage: true, animations: "disabled" });
  const result = await page.evaluate(() => {
    const root = document.documentElement;
    const elements = Array.from(document.querySelectorAll("main,header,footer,dialog[open],button,a,input,.plan,article,.code,.card,.pass,.faq,details,.delgrid,.whochip"));
    return { viewport: innerWidth, extra: root.scrollWidth - root.clientWidth, bad: elements.filter(el => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && (rect.left < -1 || rect.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 1);
    }).map(el => [el.id || el.className || el.tagName, el.clientWidth, el.scrollWidth,
      Array.from(el.querySelectorAll("*")).filter(child => child.scrollWidth > child.clientWidth + 1)
        .map(child => [child.id || child.className || child.tagName, child.clientWidth, child.scrollWidth])]) };
  });
  expect(result, stage).toEqual({ viewport: width, extra: 0, bad: [] });
}

async function waitText(page: Page, id: string, text: string) {
  await page.waitForFunction(([selector, value]) => document.getElementById(selector!)?.textContent?.includes(value!),
    [id, text], { timeout: 8000 });
}

async function enterCode(page: Page, f: PaymentsFixture, width: number, manual = false) {
  const input = page.getByLabel("6 位邮箱验证码");
  await input.waitFor();
  expect(await page.locator(".code span").count()).toBe(6);
  expect(await input.getAttribute("inputmode")).toBe("numeric");
  expect(await input.getAttribute("autocomplete")).toBe("one-time-code");
  expect(await page.locator("#resend").isDisabled()).toBe(true);
  await input.fill("001");
  expect(await input.inputValue() === "001").toBe(true);
  await layout(page, width, "OTP");
  const otp = /\b\d{6}\b/.exec(f.deliveries.at(-1)!.text)?.[0];
  if (!otp) throw new Error("Missing verification message");
  await input.evaluate((el, value) => {
    const data = new DataTransfer();
    data.setData("text", value.slice(0, 3) + " " + value.slice(3));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, otp);
  if (manual) await page.locator("#verify").click();
  await page.locator("#stageCode").waitFor({ state: "hidden" });
}

const screens = [{ width: 1440, height: 900, channel: "wechat_pay" }, { width: 390, height: 844, channel: "alipay" }];

it.each(screens)("real portal round trip, history, refund and deletion at $width × $height", async ({ width, height, channel }) => {
  const ctx = await browser.newContext({ viewport: { width, height }, isMobile: width === 390, hasTouch: width === 390,
    timezoneId: "America/New_York", serviceWorkers: "block" });
  ctx.setDefaultTimeout(6000);
  const f = paymentsFixture();
  const local = await bridge(f, ctx, width === 390);
  const page = await ctx.newPage();
  const count = (part: string) => local.calls.filter(call => call.includes(part)).length;
  let release = () => {};
  try {
    await page.goto(origin + "/checkout?plan=month");
    await page.waitForSelector("#pay:enabled");
    expect(await page.locator('input[value="month"]').isChecked()).toBe(true);
    await layout(page, width, "initial");
    expect(await page.locator("#auth").count()).toBe(0);
    expect(await page.locator("#pay").textContent()).toBe("验证邮箱并继续");
    expect(await page.locator("#agree").isEnabled()).toBe(true);
    await page.locator("#agree").check();
    await page.locator('input[value="year"]').check();
    await page.locator('input[value="month"]').check();
    expect(await page.locator("#agree").isChecked()).toBe(true);
    expect(await page.locator("#faq details").count()).toBe(8);
    await page.locator("#faq details").nth(4).locator("summary").click();
    expect(await page.locator("#faq details").nth(4).innerText()).toContain("无论在家还是出门在外都可直接播放");
    await page.locator("#pay").click();
    expect(await page.locator("#authError").innerText()).toContain("邮箱");
    await layout(page, width, "guest");
    await page.locator("#email").fill(address);
    await page.locator("#pay").click();
    await page.locator("#code:focus").waitFor();
    expect(await page.locator("#pay").textContent()).toBe("确认验证码");
    await enterCode(page, f, width, true);
    await page.waitForSelector("#pay:enabled");
    expect(await page.locator("#pay").textContent()).toBe("前往支付 ¥10");
    expect(await page.locator("#agree").isChecked()).toBe(true);
    expect(f.create).not.toHaveBeenCalled();
    expect(count("POST /v2/otp/verify 200")).toBe(1);
    expect(await page.locator("#verifiedEmail").textContent() === address).toBe(true);
    const cookies = await ctx.cookies(origin);
    expect(cookies.length).toBe(1);
    expect(cookies[0]?.name === "__Host-ms_session" && cookies[0].secure && cookies[0].httpOnly &&
      cookies[0].sameSite === "Lax").toBe(true);
    expect(await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>(resolve => {
        const req = indexedDB.open("mediary-sync-portal");
        req.onsuccess = () => resolve(req.result);
      });
      const key = await new Promise<CryptoKey>(resolve => {
        const req = db.transaction("installation").objectStore("installation").get("p256");
        req.onsuccess = () => resolve(req.result.privateKey);
      });
      db.close();
      return !key.extractable && (key.algorithm as EcKeyAlgorithm).namedCurve === "P-256" && localStorage.length === 0;
    })).toBe(true);
    const deadline = await page.locator("#deadline").textContent();
    const expected = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "long",
      day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(f.clock.now + 30 * DAY);
    expect(deadline).toBe(expected);
    await page.locator("#agree").check();
    await page.locator('input[value="year"]').check();
    expect(await page.locator("#agree").isChecked()).toBe(true);
    await page.locator("#agree").uncheck();
    await page.locator("#pay").click();
    expect(await page.locator("#agreeErr").isVisible()).toBe(true);
    expect(await page.locator("#agreeRow").getAttribute("class")).toContain("is-warn");
    expect(f.create).not.toHaveBeenCalled();
    for (const id of ["terms", "privacy"]) {
      await page.locator(id === "terms" ? "#readTerms" : "#readPrivacy").click();
      await layout(page, width, id);
      await page.locator("#" + id + " button.close").click();
      await page.locator("#" + id).waitFor({ state: "hidden" });
    }
    await layout(page, width, "signed in");
    let end = f.clock.now;
    for (const [plan, total, days] of [["year", "68.00", 365], ["month", "10.00", 30]] as const) {
      if (plan === "month") await page.goto(origin + "/checkout?plan=month");
      await page.locator("#agree").check();
      const cashier = ctx.waitForEvent("page");
      await page.locator("#pay").click();
      const popup = await cashier;
      await popup.locator("#back").waitFor();
      expect(await popup.evaluate(() => window.opener === null)).toBe(true);
      const ref = String(f.create.mock.calls.at(-1)![0].orderMerchantExternalId);
      expect(f.sql.prepare("SELECT state FROM pass_orders WHERE ref=?").pluck().get(ref)).toBe("pending");
      await page.reload();
      await page.waitForSelector("#resume[href]");
      await layout(page, width, "resume");
      await page.getByRole("link", { name: "权益与订单" }).click();
      await page.waitForSelector("article a[href]");
      await layout(page, width, "history");
      await page.locator("article button").first().click();
      await waitText(page, "message", "待支付");
      // Leaving the cashier, resuming an order and a return URL alone must
      // not issue a grant. The next automatic check sees the missed payment.
      await popup.close();
      const resumed = ctx.waitForEvent("page");
      await page.locator("article a[href]").first().click();
      const returned = await resumed;
      await returned.locator("#back").click();
      await waitText(returned, "heading", "等待付款确认");
      expect(f.sql.prepare("SELECT count(*) FROM pass_grants WHERE ref=?").pluck().get(ref)).toBe(0);
      const before = count("/check 200");
      f.payments.set(ref, [payment(ref, total, { paymentMethod: channel })]);
      await waitText(returned, "heading", "付款已核实");
      expect(count("/check 200")).toBeGreaterThan(before);
      end += days * DAY;
      expect(f.sql.prepare("SELECT expires_at FROM sync_accounts").pluck().get()).toBe(end);
      await layout(returned, width, "confirmed");
      expect(await returned.locator("#another").innerText()).toBe("查看权益与订单");
      expect(await returned.locator(".nextsteps li").count()).toBe(2);
      const paidUntil = await returned.locator("#current time").innerText();
      await returned.locator("#another").click();
      await waitText(returned, "balance", paidUntil);
      await waitText(returned, "passState", "有效");
      await waitText(returned, "passSub", "还剩");
      await layout(returned, width, "pass");
      await returned.close();
      await page.locator("article button").first().click();
      await waitText(page, "message", "已支付");
      expect(f.create.mock.calls.length).toBe(plan === "year" ? 1 : 2);
    }

    const last = String(f.create.mock.calls.at(-1)![0].orderMerchantExternalId);
    f.payments.set(last, [payment(last, "10.00", { isFullyRefunded: true, refundedAmount: null })]);
    await page.locator("article button").first().click();
    await waitText(page, "message", "已退款");
    expect(await page.locator("article").first().getByRole("button", { name: "重新核单" }).count()).toBe(0);
    expect(await page.locator("article").first().getByRole("button", { name: "复制订单号" }).isVisible()).toBe(true);
    expect(f.sql.prepare("SELECT expires_at FROM sync_accounts").pluck().get()).toBe(end - 30 * DAY);
    expect(f.sql.prepare("SELECT count(*) FROM device_slots").pluck().get()).toBe(0);
    expect(count("POST /v2/otp/verify 200")).toBe(1);

    // Keep the real erase worker in sweeping until after the page reload.
    const id = accountId(f.sql);
    attachCinema(f.sql, id);
    await f.bucket.put(vaultId + "/orphan", new ArrayBuffer(2));
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const list = f.bucket.list.bind(f.bucket);
    vi.spyOn(f.bucket, "list").mockImplementationOnce(async input => { await blocked; return list(input); });
    await page.getByRole("link", { name: "注销账号" }).click();
    await waitText(page, "sendDelete", "发送注销验证码");
    await layout(page, width, "deletion scope");
    for (let attempt = 0; attempt < 2; attempt++) {
      f.advance(MINUTE);
      await page.locator("#sendDelete").click();
      await enterCode(page, f, width);
      await page.locator("#keep:focus").waitFor();
      await layout(page, width, "safe confirmation");
      if (attempt === 0) {
        await page.keyboard.press("Enter");
        await page.waitForSelector("#deleteStart");
        expect(count("DELETE /v2/account")).toBe(0);
        expect(accountId(f.sql) === id).toBe(true);
      }
    }
    await page.locator("#confirm").click();
    await waitText(page, "receiptTitle", "注销请求已受理");
    expect(count("DELETE /v2/account 202")).toBe(1);
    expect(await page.evaluate(() => sessionStorage.length === 1 &&
      /^[a-f0-9]{64}$/.test(sessionStorage.getItem("mediary-deletion-receipt") || ""))).toBe(true);
    const receipts = count("GET /v2/account/deletion 200");
    const reads = count("GET /v2/me");
    await page.reload();
    await waitText(page, "receiptTitle", "注销请求已受理");
    expect(count("GET /v2/account/deletion 200")).toBeGreaterThan(receipts);
    expect(count("GET /v2/me")).toBe(reads);
    await layout(page, width, "receipt");
    release();
    await f.flush();
    await waitText(page, "receiptTitle", "账号已注销");
    await layout(page, width, "deleted");
    expect(await page.locator("#startOver").isVisible()).toBe(true);
    expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
    expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
    expect(f.bucket.objects.size).toBe(0);
    expect(local.errors).toEqual([]);
  } finally {
    release();
    await f.flush();
    await local.close();
    f.close();
  }
}, 60_000);

it("signs into deletion directly, enforces 60s resend and never reuses the login OTP for confirmation", async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  ctx.setDefaultTimeout(5000);
  const f = paymentsFixture();
  const local = await bridge(f, ctx);
  const page = await ctx.newPage();
  try {
    await buyer(f, "desktop");
    f.advance();
    await page.clock.install();
    await page.goto(origin + "/delete-account");
    await page.locator("#email").fill(address);
    await page.locator("#send").click();
    await page.locator("#code").waitFor();
    expect(await page.locator("#resend").isDisabled()).toBe(true);
    expect(f.deliveries).toHaveLength(2);
    f.advance();
    await page.clock.fastForward(61_000);
    await page.locator("#resend").click();
    await page.waitForSelector("#resend:disabled");
    await page.waitForFunction(() => document.getElementById("resend")?.textContent?.includes("秒后"));
    expect(f.deliveries).toHaveLength(3);
    await enterCode(page, f, 390, true);
    await waitText(page, "sendDelete", "发送注销验证码");
    await page.locator("#sendDelete").click();
    await waitText(page, "sendDelete", "秒后可发送");
    expect(f.sql.prepare("SELECT count(*) FROM deletion_intents").pluck().get()).toBe(0);
    f.advance();
    await page.clock.fastForward(61_000);
    await page.locator("#sendDelete").click();
    await enterCode(page, f, 390, true);
    await page.locator("#keep:focus").waitFor();
    await page.locator("#keep").click();
    expect(f.deliveries).toHaveLength(4);
    expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(1);
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    expect(local.errors).toEqual([]);
  } finally { await local.close(); f.close(); }
}, 30_000);

it("auto-polls pending orders from both pay click and checkout resume without navigating back", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  ctx.setDefaultTimeout(8000);
  const f = paymentsFixture();
  const local = await bridge(f, ctx);
  const page = await ctx.newPage();
  const count = (part: string) => local.calls.filter(call => call.includes(part)).length;
  try {
    await page.goto(origin + "/checkout?plan=month");
    await page.waitForSelector("#pay:enabled");
    await page.locator("#email").fill(address);
    await page.locator("#pay").click();
    await enterCode(page, f, 1280, true);
    await page.waitForSelector("#pay:enabled");

    // Path A: clicking #pay opens the cashier tab and starts background polling on the original page.
    await page.locator("#agree").check();
    const popupPromise = ctx.waitForEvent("page");
    await page.locator("#pay").click();
    const popup = await popupPromise;
    await popup.locator("#back").waitFor();
    const firstRef = String(f.create.mock.calls.at(-1)![0].orderMerchantExternalId);
    await waitText(page, "heading", "等待付款确认");
    const checksBeforeA = count("/check 200");
    f.payments.set(firstRef, [payment(firstRef, "10.00")]);
    await waitText(page, "heading", "付款已核实");
    expect(count("/check 200")).toBeGreaterThan(checksBeforeA);
    await popup.close();

    // Path B: reopening /checkout (without ?ref=) finds an existing open order and auto-polls it.
    f.advance(MINUTE);
    const apiBuyer = await buyer(f, "desktop");
    const second = await apiBuyer.buy("year");
    await page.goto(origin + "/checkout");
    await waitText(page, "heading", "等待付款确认");
    expect(page.url()).toContain("ref=" + second.ref);
    const checksBeforeB = count("/check 200");
    f.payments.set(second.ref, [payment(second.ref, "68.00")]);
    await waitText(page, "heading", "付款已核实");
    expect(count("/check 200")).toBeGreaterThan(checksBeforeB);
    expect(local.errors).toEqual([]);
  } finally { await local.close(); f.close(); }
}, 30_000);

it("drops late GET /v2/orders responses after logging out during account switch on both pages", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  ctx.setDefaultTimeout(8000);
  const f = paymentsFixture();
  let hold = false;
  let started!: () => void;
  let release!: () => void;
  const resetGate = () => {
    const waitStarted = new Promise<void>(r => { started = r; });
    const waitRelease = new Promise<void>(r => { release = r; });
    return { waitStarted, waitRelease };
  };
  let gate = resetGate();
  const local = await bridge(f, ctx, false, (url, method) => {
    if (hold && method === "GET" && url.pathname === "/v2/orders") {
      hold = false;
      started();
      return gate.waitRelease;
    }
    return undefined;
  });
  const page = await ctx.newPage();
  try {
    // Seed a pending order via a desktop buyer so /checkout would redirect to it if stale data leaked.
    const seedBuyer = await buyer(f, "desktop");
    const open = await seedBuyer.buy("month");

    // 1. /checkout race: start login, hold GET /v2/orders, logout, then release stale response.
    f.advance(MINUTE);
    await page.goto(origin + "/checkout");
    await page.waitForSelector("#pay:enabled");
    await page.locator("#email").fill(address);
    await page.locator("#pay").click();
    await page.locator("#code").waitFor();
    const otp1 = /\b\d{6}\b/.exec(f.deliveries.at(-1)!.text)![0];
    hold = true;
    await page.getByLabel("6 位邮箱验证码").fill(otp1);
    await page.locator("#verify").click();
    await gate.waitStarted;
    await page.locator("#changeEmail").click();
    await page.locator("#stageEmail").waitFor({ state: "visible" });
    release();
    await page.waitForTimeout(150);
    expect(page.url()).not.toContain("ref=" + open.ref);
    expect(await page.locator("#purchase").isVisible()).toBe(true);
    expect(await page.locator("#heading").textContent()).not.toBe("等待付款确认");

    // 2. /orders race: load with held GET /v2/orders, logout, then release stale response.
    gate = resetGate();
    f.advance(MINUTE);
    await page.goto(origin + "/orders");
    await page.locator("#email").fill(address);
    await page.locator("#send").click();
    await page.locator("#code").waitFor();
    const otp2 = /\b\d{6}\b/.exec(f.deliveries.at(-1)!.text)![0];
    hold = true;
    await page.getByLabel("6 位邮箱验证码").fill(otp2);
    await page.locator("#verify").click();
    await gate.waitStarted;
    await page.locator("#changeEmail").click();
    await page.locator("#stageEmail").waitFor({ state: "visible" });
    release();
    await page.waitForTimeout(150);
    expect(await page.locator("#orders article").count()).toBe(0);
    expect(await page.locator("#balance").textContent()).toBe("");
    expect(local.errors).toEqual([]);
  } finally {
    release();
    await local.close();
    f.close();
  }
}, 30_000);

it.each(screens)("redeems the fragment before any portal lookup and falls back on replay at $width", async ({ width, height }) => {
  const ctx = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
  ctx.setDefaultTimeout(7000);
  const f = paymentsFixture();
  const local = await bridge(f, ctx);
  const page = await ctx.newPage();
  try {
    const native = await buyer(f, "desktop");
    const actionChallenge = native.session.actionChallenge;
    const issued = await f.callV2("POST", "checkout/handoff", {}, { ...native.headers(native.session),
      "X-Mediary-Challenge": actionChallenge, "X-Mediary-Signature": await native.sign("checkout/handoff", actionChallenge) });
    expect(issued.status).toBe(200);
    const { ticket } = await issued.json();
    const target = origin + "/checkout?plan=year";
    const sent = new Array<boolean>();
    page.on("request", req => {
      const url = new URL(req.url());
      sent.push(!url.search.includes(ticket) && !url.searchParams.has("t") && !req.headers().referer?.includes(ticket));
    });
    await page.goto(target + "#t=" + ticket);
    await page.waitForSelector("#stageVerified");
    await page.waitForSelector("#pay:enabled");
    expect(page.url() === target).toBe(true);
    expect(await page.locator("#verifiedEmail").textContent()).toBe(address);
    expect(await page.locator("#ticketNotice").innerText()).toContain("已带上你在巡影里验证过的邮箱");
    expect(await page.locator("#email").isVisible()).toBe(false);
    expect(await page.locator("#pay").innerText()).toBe("前往支付 ¥68");
    expect(local.calls.filter(x => x.includes("/v2/"))[0]).toBe("POST /v2/checkout/handoff/redeem 200");
    expect(f.create).not.toHaveBeenCalled();
    expect(f.deliveries).toHaveLength(1);
    await layout(page, width, "signed handoff");
    await page.goto(origin + "/orders");
    await waitText(page, "balance", "还没开通");
    await layout(page, width, "no pass");
    await page.goto(origin + "/delete-account");
    await page.locator("#send:enabled").waitFor();
    expect(await page.locator("#sendDelete").isVisible()).toBe(false);
    await page.goto(target + "#t=" + ticket);
    await waitText(page, "authError", "验证链接已过期，再填一次邮箱就好");
    expect(page.url() === target).toBe(true);
    expect(await page.locator("#email").inputValue()).toBe("");
    expect(await page.locator("#stageVerified").isVisible()).toBe(false);
    expect(await page.locator("#pay").innerText()).toBe("验证邮箱并继续");
    expect(sent.length).toBeGreaterThan(4);
    expect(sent.every(Boolean)).toBe(true);
    expect(f.sql.prepare("SELECT count(*) FROM device_slots").pluck().get()).toBe(0);
    expect(local.errors).toEqual([]);
  } finally { await local.close(); f.close(); }
}, 30_000);

it.each(screens)("renders an expired pass, copies its reference and refreshes a new payment at $width", async ({ width, height }) => {
  const ctx = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block",
    permissions: ["clipboard-read", "clipboard-write"] });
  ctx.setDefaultTimeout(6500);
  const f = paymentsFixture();
  const local = await bridge(f, ctx);
  const page = await ctx.newPage();
  try {
    const first = await buyer(f, "desktop");
    const { ref } = await first.buy("month");
    f.payments.set(ref, [payment(ref)]);
    expect((await first.check(ref)).status).toBe(200);
    attachCinema(f.sql, accountId(f.sql));
    f.advance(31 * DAY);
    const next = await buyer(f, "desktop");
    f.advance();
    await page.goto(origin + "/orders");
    await page.locator("#email").fill(address);
    await page.locator("#send").click();
    await enterCode(page, f, width);
    await waitText(page, "passState", "已到期");
    await waitText(page, "passSub", "云端副本保留至");
    await layout(page, width, "expired");
    await page.getByRole("button", { name: "复制订单号" }).click();
    await waitText(page, "toast", "订单号已复制");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ref);
    const renewal = await next.buy("year");
    f.payments.set(renewal.ref, [payment(renewal.ref, "68.00")]);
    await page.locator("#refreshCheck").click();
    await waitText(page, "passState", "有效");
    await waitText(page, "passSub", "还剩 365 天");
    await waitText(page, "orderCount", "2 笔订单");
    await page.locator("#renew").click();
    await waitText(page, "heading", "续费同步通行证");
    await waitText(page, "qStart", "接续原到期时间");
    await layout(page, width, "renew");
    expect(local.errors).toEqual([]);
  } finally { await local.close(); f.close(); }
}, 30_000);

it("fits narrow screens and both sides of the checkout breakpoint, including inline verification and legal text", async () => {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const f = paymentsFixture();
  const local = await bridge(f, context);
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  try {
    await page.goto(origin + "/checkout");
    await page.locator("#email").fill(address);
    await page.locator("#pay").click();
    await page.locator("#code:focus").waitFor();
    for (const width of [320, 360, 430, 720, 768, 900, 901, 1024]) {
      await page.setViewportSize({ width, height: 780 });
      await layout(page, width, "code-and-faq");
      await page.locator("#readTerms").click();
      await layout(page, width, "legal");
      await page.keyboard.press("Escape");
    }
    await page.locator("#swapEmail").click();
    await page.locator("#email:focus").waitFor();
    expect(await page.locator("#pay").textContent()).toBe("验证邮箱并继续");
    expect(f.create).not.toHaveBeenCalled();
    expect(local.errors).toEqual([]);
  } finally { await local.close(); f.close(); }
}, 30_000);

it("clears handoff notice and verified badge after switching email from a pending order", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  ctx.setDefaultTimeout(8000);
  const f = paymentsFixture();
  const local = await bridge(f, ctx);
  const page = await ctx.newPage();
  try {
    const native = await buyer(f, "desktop");
    await native.buy("month");
    const actionChallenge = native.session.actionChallenge;
    const issued = await f.callV2("POST", "checkout/handoff", {}, { ...native.headers(native.session),
      "X-Mediary-Challenge": actionChallenge, "X-Mediary-Signature": await native.sign("checkout/handoff", actionChallenge) });
    const { ticket } = await issued.json();
    await page.goto(origin + "/checkout?plan=year#t=" + ticket);
    await waitText(page, "heading", "等待付款确认");
    await page.locator("#orderSwitch").click();
    await page.locator("#stageEmail").waitFor({ state: "visible" });
    expect(await page.locator("#ticketNotice").isVisible()).toBe(false);
    expect(await page.locator("#ticketEmail").textContent()).toBe("");
    expect(await page.locator("#emailBadge").isVisible()).toBe(false);
    expect(local.errors).toEqual([]);
  } finally { await local.close(); f.close(); }
}, 30_000);

it("restores order and checkout controls when logout fails during an in-flight orders load", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  ctx.setDefaultTimeout(8000);
  const f = paymentsFixture();
  let hold = false;
  let started!: () => void;
  let release!: () => void;
  let gate = (() => {
    const waitStarted = new Promise<void>(r => { started = r; });
    const waitRelease = new Promise<void>(r => { release = r; });
    return { waitStarted, waitRelease };
  })();
  const local = await bridge(f, ctx, false, (url, method) => {
    if (hold && method === "GET" && url.pathname === "/v2/orders") {
      hold = false;
      started();
      return gate.waitRelease;
    }
    return undefined;
  });
  const page = await ctx.newPage();
  let failLogout = false;
  await page.route(origin + "/v2/logout", route => failLogout
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "server_error" }) })
    : route.continue());
  try {
    const seedBuyer = await buyer(f, "desktop");
    await seedBuyer.buy("month");

    // /checkout: logout failure restores the view and clears loadingOrders.
    f.advance(MINUTE);
    await page.goto(origin + "/checkout");
    await page.waitForSelector("#pay:enabled");
    await page.locator("#email").fill(address);
    await page.locator("#pay").click();
    await page.locator("#code").waitFor();
    const otp1 = /\b\d{6}\b/.exec(f.deliveries.at(-1)!.text)![0];
    hold = true;
    failLogout = true;
    await page.getByLabel("6 位邮箱验证码").fill(otp1);
    await page.locator("#verify").click();
    await gate.waitStarted;
    await page.locator("#changeEmail").click();
    release();
    await waitText(page, "heading", "等待付款确认");
    await waitText(page, "message", "暂时无法连接服务");
    expect(await page.locator("#orderSwitch").isEnabled()).toBe(true);

    // /orders: the session is still logged in after logout failed; hold the initial orders load on navigation.
    gate = (() => {
      const waitStarted = new Promise<void>(r => { started = r; });
      const waitRelease = new Promise<void>(r => { release = r; });
      return { waitStarted, waitRelease };
    })();
    hold = true;
    await page.goto(origin + "/orders");
    await gate.waitStarted;
    await page.locator("#changeEmail").click();
    release();
    await page.locator("#refreshCheck:enabled").waitFor();
    await waitText(page, "message", "暂时无法连接服务");
    expect(await page.locator("#orders article").count()).toBe(1);
    expect(local.errors).toEqual([]);
  } finally {
    release();
    await local.close();
    f.close();
  }
}, 30_000);

it("disables the checkout primary button when the OTP expires or returns 410", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
  ctx.setDefaultTimeout(8000);
  const f = paymentsFixture();
  const local = await bridge(f, ctx);
  const page = await ctx.newPage();
  let return410 = false;
  await page.route(origin + "/v2/otp/verify", route => return410
    ? route.fulfill({ status: 410, contentType: "application/json", body: JSON.stringify({ error: "otp_expired" }) })
    : route.continue());
  try {
    await page.goto(origin + "/checkout");
    await page.waitForSelector("#pay:enabled");
    await page.locator("#email").fill(address);
    await page.locator("#pay").click();
    await page.locator("#code:focus").waitFor();
    expect(await page.locator("#pay").isEnabled()).toBe(true);
    return410 = true;
    await page.getByLabel("6 位邮箱验证码").fill("123456");
    await page.locator("#pay").click();
    await waitText(page, "authError", "验证已失效");
    expect(await page.locator("#pay").isDisabled()).toBe(true);
    expect(await page.locator("#verify").isDisabled()).toBe(true);

    // Also verify timer expiry disables #pay via tick().
    return410 = false;
    await page.clock.install();
    f.advance(MINUTE);
    await page.goto(origin + "/checkout");
    await page.waitForSelector("#pay:enabled");
    await page.locator("#email").fill(address);
    await page.locator("#pay").click();
    await page.locator("#code:focus").waitFor();
    expect(await page.locator("#pay").isEnabled()).toBe(true);
    await page.clock.fastForward(11 * MINUTE);
    await waitText(page, "authError", "验证码已失效");
    expect(await page.locator("#pay").isDisabled()).toBe(true);
    expect(local.errors).toEqual([]);
  } finally { await local.close(); f.close(); }
}, 30_000);
