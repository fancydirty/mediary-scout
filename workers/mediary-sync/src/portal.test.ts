import { readFileSync } from "node:fs";
import { wordmark } from "./portal-art.js";
import { agreement } from "./orders.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { address, billingFixture, device, origin, type BillingFixture, type Sent } from "./billing-fixture.js";
import worker from "./index.js";
import { paymentsFixture } from "./waffo-fixture.js";

let f: BillingFixture;
beforeEach(() => { f = paymentsFixture(); });
afterEach(() => f.close());
const get = (path: string, target = origin) => worker.fetch(new Request(target + path), f.env);

it.each(["/checkout", "/checkout?plan=month", "/checkout?plan=year", "/checkout?ref=" + "b".repeat(43),
  "/orders", "/delete-account"])("serves only nonce-authorized, private, self-contained HTML at %s", async path => {
  const res = await get(path);
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Type")).toContain("text/html");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.has("Access-Control-Allow-Origin")).toBe(false);
  const policy = res.headers.get("Content-Security-Policy")!;
  const nonce = policy?.match(/script-src 'nonce-([\w-]+)'/)?.[1];
  expect(nonce?.length).toBeGreaterThanOrEqual(32);
  for (const rule of ["default-src 'none'", "base-uri 'none'", "connect-src 'self'", "frame-ancestors 'none'",
    "form-action 'none'", "style-src 'nonce-" + nonce + "'"]) expect(policy).toContain(rule);
  expect(policy).not.toMatch(/unsafe-|https?:/);
  const html = await res.text();
  expect(html.includes('<script nonce="' + nonce + '">')).toBe(true);
  expect(html.includes('<style nonce="' + nonce + '">')).toBe(true);
  expect(/<script[^>]+src=|<img[^>]+src="https?:|on(click|submit)=/.test(html)).toBe(false);
  expect((await get(path)).headers.get("Content-Security-Policy")).not.toBe(policy);
  expect(html.includes('autocomplete="one-time-code"')).toBe(true);
  expect(html.includes('inputmode="numeric"')).toBe(true);
  expect(html.includes("indexedDB")).toBe(true);
  expect(html.includes("X-Mediary-CSRF")).toBe(true);
  expect(html.includes("localStorage")).toBe(false);
  expect(html.includes(address)).toBe(false);
  expect(html).not.toMatch(/Cloudflare|请使用同步账号的邮箱登录|先验证邮箱|网页与手机端不占设备席位|夸克、UC 仅|Waffo Pancake 收款|↗|height="auto"/);
  expect(html).not.toContain('id="auth"');
  expect(f.sql.prepare("SELECT count(*) FROM pass_orders").pluck().get()).toBe(0);
  expect(f.deliveries).toHaveLength(0);
});

it("keeps the deletion entry independent of the cashier and all marketing", async () => {
  delete f.env.WAFFO_PRIVATE_KEY;
  expect((await get("/checkout")).status).toBe(503);
  const res = await get("/delete-account");
  expect(res.status).toBe(200);
  const html = await res.text();
  for (const text of ["巡影 Mediary", "法定", "保留账号", "确认永久注销", "sessionStorage", "delete_account"]) {
    expect(html.includes(text)).toBe(true);
  }
  expect(/<nav|<header|href="\/(?:orders|checkout)|Waffo|微信支付|支付宝|年卡|月卡/.test(html)).toBe(false);
});

it("refuses another origin and never echoes return parameters or interpolates a recipient", async () => {
  expect((await get("/checkout", "https://unrelated.example.org")).status).toBe(403);
  const attack = "untrusted-input";
  const response = await get("/checkout?ref=" + encodeURIComponent("</script>" + attack) + "&plan=month");
  expect((await response.text()).includes(attack)).toBe(false);
  expect((await worker.fetch(new Request(origin + "/orders", { method: "POST" }), f.env)).status).toBe(405);
  const legacy = billingFixture();
  try {
    delete legacy.env.MEDIARY_SYNC_ENV;
    expect((await worker.fetch(new Request(origin + "/delete-account"), legacy.env)).status).toBe(404);
  } finally { legacy.close(); }
});

it("can verify an existing-only portal login without provisioning an unknown address or leaking the lookup before proof", async () => {
  const app = await device(f, "portal");
  const send = () => f.callV2("POST", "otp/send", {
    surface: "portal", purpose: "login", email: address, clientProof: app.clientProof, existingOnly: true,
  }, app.headers());
  async function verify() {
    const sent = await send();
    expect(sent.status).toBe(202);
    const detail = await sent.json();
    expect(Object.keys(detail).sort()).toEqual(["challengeId", "expiresAt", "resendAt"]);
    const code = /\b\d{6}\b/.exec(f.deliveries.at(-1)!.text)![0];
    return app.verify({ ...detail, code } as Sent);
  }
  const unknown = await verify();
  expect(unknown.status).toBe(200);
  expect((await unknown.json()).accountState).toBe("unknown");
  expect(unknown.headers.has("Set-Cookie")).toBe(false);
  expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
  f.advance();
  await app.login();
  f.advance();
  const known = await verify();
  expect(known.headers.has("Set-Cookie")).toBe(true);
  expect((await known.json()).accountState).toBe("inactive");
  expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(1);
});

it("keeps the hybrid brand vector identical to the application wordmark", () => {
  const source = readFileSync(new URL("../../../apps/web/components/mediary-brand.tsx", import.meta.url), "utf8").split("</svg>")[0]!;
  const paths = (s: string) => Array.from(s.matchAll(/\sd="([^"]+)"/g), match => match[1]);
  expect(paths(wordmark)).toHaveLength(9);
  expect(paths(wordmark)).toEqual(paths(source));
  expect(wordmark).toMatch(/width="\d+" height="\d+" viewBox="0 0 492 80"/);
  expect(wordmark).toContain('<circle cx="71.45"');
});

it("answers eight checkout questions, states the six-drive policy and versions the exact terms shown", async () => {
  const html = await (await get("/checkout")).text();
  const faq = html.match(/<details[^>]*>.*?<\/details>/gs)!;
  expect(faq).toHaveLength(8);
  expect(agreement).toEqual({ termsRev: "2026-12-24", privacyRev: "2026-12-24" });
  expect(html.match(/版本 2026-12-24/g)).toHaveLength(2);
  const docs = html.match(/<dialog[^>]*>.*?<\/dialog>/gs)!;
  expect(docs).toHaveLength(2);
  for (const part of [faq[4]!, ...docs]) expect(part).toContain("六大网盘（115 / 夸克 / UC / 光鸭 / 123 / 天翼）组内共用后，手机和电脑无论在家还是出门在外都可直接播放；播放直接走你的网盘，巡影不做公网中转。");
  for (const doc of docs) {
    for (const word of ["网页不占设备席位", "180 天", "Waffo Pancake", "不自动续费", "注销不会自动退款", "去关联"]) expect(doc).toContain(word);
  }
  for (const label of ["1 台主机（电脑或 NAS）＋ 最多 4 台观影设备", "权益与订单", "第三方收银服务", "第三方云服务",
    "验证邮箱并继续", "确认验证码", "不用提前注册", "最划算", "折合每月约 ¥5.7", "到期不扣款", "还没装巡影？"]) expect(html).toContain(label);
  expect(html).toContain('合上电脑，手机接着看<i aria-hidden="true"></i>');
  expect(html).not.toMatch(/id="agree"[^>]*disabled|agree\.disabled|[?&]t=/);
});
