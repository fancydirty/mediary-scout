import { sky, wordmark } from "./email-assets.js";

// Use a single immutable record per purpose for both MIME alternatives.
export const purposes = {
  login: {
    label: "登录", subject: "巡影 · 登录同步账号验证码", title: "登录巡影同步账号",
    preview: "仅用于本次邮箱登录。请回到发起登录的巡影页面输入，切勿转发。",
    intro: ["请回到刚才的巡影页面，", "输入下方验证码完成登录。"],
    detail: ["如果你没有发起登录，忽略这封邮件即可。"], tone: "normal"
  },
  switch_host: {
    label: "更换主机", subject: "巡影 · 更换影院主机验证码", title: "更换影院主机",
    preview: "请先核对新主机。提交验证码后，新主机将接手找片和追更。",
    intro: ["请核对新主机。提交验证码后，", "将由它接手找片和追更。", "旧主机未同步的变化不会随之转移。"],
    detail: ["若非本人操作，请勿输入此码。"], tone: "caution"
  },
  wipe_cinema: {
    label: "清空云端", subject: "巡影 · 清空云端影院验证码", title: "清空云端影院",
    preview: "清空后所有设备会断开，账号和剩余时长保留。验证后仍需在巡影确认。",
    intro: ["确认清空后，所有设备将断开，", "云端片库、进度、偏好和共享登录将被删除。"],
    detail: ["账号与剩余时长保留。","网盘原片和本地片库不受影响。"], tone: "danger",
    warning: "验证后还需确认，清空无法撤销。"
  },
  delete_account: {
    label: "注销账号", subject: "巡影 · 永久注销同步账号验证码", title: "永久注销同步账号",
    preview: "注销将删除账号和云端副本，剩余同步时长作废。验证后仍需在巡影确认。",
    intro: ["确认注销后，同步账号和云端片库副本", "将被永久删除，所有设备解绑，", "剩余同步时长作废。", "注销不会自动退款。"],
    detail: ["网盘原片和本地片库不受影响。"], tone: "danger",
    warning: "验证后还需确认，注销无法撤销。"
  }
} as const;
export type Purpose = keyof typeof purposes;

const font = "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',Arial,sans-serif";
const privacy = "请勿向任何人提供验证码，巡影客服也不会索取。";
const table = 'role="presentation" border="0" cellpadding="0" cellspacing="0"';
const tone = {
  normal: { ink:"#17663c", paper:"#edf6ef", darkInk:"#76e09e", darkPaper:"#182e22" },
  caution:{ ink:"rgb(128,80,6)", paper:"#fcf4e5", darkInk:"#ffcb76", darkPaper:"rgb(52,41,24)" },
  danger: { ink:"#a43227", paper:"#fdf0ed", darkInk:"#ff9a8c", darkPaper:"#351f1d" }
};
// Copy is static. Only validated ASCII codes, integer minutes and opaque CIDs vary.
function copyLine(parts: readonly string[]) {
  return parts.map(part => '<span style="display:inline-block;max-width:100%;vertical-align:top">' + part + '</span>').join("");
}

export function renderOtpEmail(purpose: Purpose, code: string, ttlMinutes: number, suffix: string) {
  if (!Object.hasOwn(purposes, purpose) || typeof code !== "string" || !/^[0-9]{6}$/.test(code) ||
      !Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 ||
      !/^[a-zA-Z0-9_-]{1,60}@[a-zA-Z0-9.-]{1,44}$/.test(suffix) || /[0-9]{6}/.test(suffix)) {
    throw new TypeError("Invalid OTP mail");
  }
  const msg = purposes[purpose];
  const t = tone[msg.tone];
  const warning = "warning" in msg ? msg.warning : undefined;
  const recovery = warning ? "若非本人操作，请勿输入此码。" : "";
  const validity = `自申请起 ${ttlMinutes} 分钟内有效，仅可使用一次。`;
  const text = [
    "巡影 Mediary", msg.title, "", msg.intro.join(""), warning, "", "验证码", code, validity, "",
    msg.detail.join(""), recovery || undefined, privacy,
  ].filter(line => line !== undefined).join("\r\n") + "\r\n";
  const attachments = [
    { filename: "mediary-wordmark-cid.png", type: "image/png", content: wordmark,
      contentId: "mediary-wordmark." + suffix, disposition: "inline" },
    { filename: "mediary-sky-cid.jpg", type: "image/jpeg", content: sky,
      contentId: "mediary-sky." + suffix, disposition: "inline" },
  ] as const;
  // No tracking, remote URLs, linked buttons, forms, scripts, web fonts, external CSS or background images.
  // Background and foreground are set in pairs. The light layout remains complete with all style blocks stripped.
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,address=no,email=no,date=no,url=no">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${msg.subject}</title>
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
table,td{mso-table-lspace:0pt;mso-table-rspace:0pt}
img{border:0;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic}
a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important;font:inherit!important}
@media screen and (min-width:521px){
 .outer{padding:32px 20px!important}.inside{padding:34px 38px 30px!important}.head{padding-left:38px!important}
 .pin{font-size:46px!important;line-height:56px!important;letter-spacing:8px!important;padding-left:8px!important}
}
@media screen and (max-width:520px){
 .outer{padding:12px 10px!important}.inside{padding:26px 22px 25px!important}
 .head{padding-left:22px!important}.lockup{width:155px!important;height:auto!important;font-size:16px!important}
 .sky{width:120px!important}.sky img{width:120px!important;height:auto!important}
 .title{font-size:23px!important;line-height:32px!important}
 .copy>span,.secondary{ text-wrap:balance }
 .pin{font-size:36px!important;letter-spacing:5px!important;line-height:46px!important;padding-left:5px!important}
 .number-box{padding:18px 7px!important}.fine{font-size:12px!important}
}
@media screen and (max-width:342px){
 .outer{padding:8px 5px!important}.inside{padding:22px 16px!important}.head{padding-left:16px!important}
 .lockup{width:136px!important}.sky,.sky img{width:90px!important}.pin{font-size:32px!important;letter-spacing:4px!important}
}
@media (prefers-color-scheme:dark){
 .sheet,.outer{background-color:#0a0d0c!important}.letter,.inside{background-color:#161b18!important}
 .title,.copy{color:#f3f5f4!important}.secondary,.fine{color:#c1cbc5!important}
 .ticket{background-color:${t.darkPaper}!important}.pin,.caption,.warn{color:${t.darkInk}!important}
 .rule{border-top-color:rgb(52,64,57)!important}
}
[data-ogsc] .letter,[data-ogsc] .inside{background-color:#161b18!important}
[data-ogsc] .title,[data-ogsc] .copy{color:#f3f5f4!important}
[data-ogsc] .secondary,[data-ogsc] .fine{color:#c1cbc5!important}
[data-ogsc] .ticket{background-color:${t.darkPaper}!important}
[data-ogsc] .pin,[data-ogsc] .caption,[data-ogsc] .warn{color:${t.darkInk}!important}
</style>
</head>
<body class="sheet" bgcolor="#eff2ef" style="margin:0;padding:0;background-color:#eff2ef;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;font-family:${font}">
<div aria-hidden="true" style="display:none;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:transparent;font-size:1px;line-height:1px">${msg.preview}</div>
<table ${table} width="100%" class="sheet" bgcolor="#eff2ef" style="width:100%;background-color:#eff2ef">
<tr><td class="outer" align="center" valign="top" style="padding:12px 8px">
<!--[if mso]><table role="presentation" width="548" border="0" cellspacing="0" cellpadding="0" align="center"><tr><td><![endif]-->
<table ${table} width="100%" class="letter" bgcolor="#ffffff" style="max-width:548px;width:100%;background-color:#ffffff;border-radius:16px;border-collapse:separate;border-spacing:0">
<tr><td bgcolor="#0b0d0c" style="background-color:#0b0d0c;border-radius:16px 16px 0 0">
<table ${table} width="100%">
<tr><td class="head" align="left" valign="middle" style="padding:12px 0 12px 16px;color:#ffffff">
<img class="lockup" src="cid:${attachments[0].contentId}" width="197" height="32" alt="巡影 Mediary" style="width:100%;max-width:197px;height:auto;display:block;border:0;color:#f3f5f4;font-size:18px;line-height:30px;font-weight:600;font-family:${font}">
</td><td class="sky" width="36%" align="right" valign="middle" style="width:36%;font-size:0;line-height:0"><img src="cid:${attachments[1].contentId}" alt="" width="198" height="110" style="width:100%;max-width:198px;height:auto;display:block;border:0;border-radius:0 16px 0 0"></td></tr>
</table>
</td></tr>
<tr><td class="inside" align="left" bgcolor="#ffffff" style="padding:24px 16px;border-radius:0 0 16px 16px;background-color:#ffffff;font-family:${font}">
<h1 class="title" style="margin:0 0 12px;font-family:${font};font-size:27px;line-height:36px;letter-spacing:-.5px;font-weight:700;color:rgb(18,33,25)">${msg.title}</h1>
<p class="copy" style="margin:0;color:#35443b;font-family:${font};font-size:15px;line-height:25px">${copyLine(msg.intro)}</p>${warning?`<p class="warn" style="margin:6px 0 0;color:${t.ink};font-family:${font};font-size:14px;font-weight:700;line-height:23px">${warning}</p>`:""}
<table ${table} width="100%"><tr><td height="22" style="font-size:1px;line-height:22px">&nbsp;</td></tr>
<tr><td class="ticket number-box" align="center" bgcolor="${t.paper}" style="padding:21px 10px;border-radius:12px;background-color:${t.paper}">
<p class="caption" style="margin:0;color:${t.ink};font-family:${font};font-size:13px;line-height:20px;font-weight:600">${msg.label}验证码</p>
<p class="pin" dir="ltr" style="margin:6px 0 5px;padding-left:4px;font-family:Consolas,'SFMono-Regular','Liberation Mono','Courier New',monospace;font-variant-numeric:tabular-nums;font-size:35px;font-weight:700;line-height:48px;letter-spacing:4px;text-align:center;white-space:nowrap;color:${t.ink};-webkit-user-select:all;user-select:all">${code}</p>
<p class="fine" style="margin:0;color:#47574e;font-family:${font};font-size:13px;line-height:21px">${validity}</p>
</td></tr>
<tr><td height="22" style="font-size:1px;line-height:22px">&nbsp;</td></tr></table>
<p class="copy" style="margin:0 0 21px;color:#35443b;font-family:${font};font-size:14px;line-height:24px">${copyLine(msg.detail)}</p>
<table ${table} width="100%"><tr><td class="rule" style="border-top:1px solid #e2e7e3;padding-top:17px;font-family:${font}">
<p class="secondary" style="margin:0;font-family:${font};font-size:13px;line-height:22px;color:#52635a">${recovery?recovery+"<br>":""}${privacy}</p>
</td></tr></table>
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body></html>`;
  return { subject: msg.subject, text, html, attachments };
}
