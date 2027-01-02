import type { AdminOverviewReport } from "./db.js";

function escapeHtmlJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

/**
 * Self-contained, zero-external-asset dark dashboard for Mediary Pulse.
 * - When `initialOverview` is null (unauthenticated browser open), renders ZERO business data
 *   and unlocks via `sessionStorage` Bearer token against `/v1/admin/overview?days=7|30`
 *   (token is NEVER placed in URL query parameters).
 * - When `initialOverview` is provided (authenticated SSR HTML request), pre-populates the
 *   initial report immediately while still allowing 7d / 30d switching.
 */
export function renderAdminPage(initialOverview: AdminOverviewReport | null = null): string {
  const initialJson = initialOverview ? escapeHtmlJson(initialOverview) : "null";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>Mediary Pulse · 匿名诊断与激活漏斗</title>
<style>
:root{
  --bg:#0b110f;--surface:#121b17;--surface-2:#17231e;--rule:#22342c;
  --ink:#e8f0ec;--ink-2:#a5b8af;--ink-3:#6e8379;
  --accent:#34c77b;--accent-soft:rgba(52,199,123,.16);--danger:#ef6461;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 system-ui,-apple-system,sans-serif}
main{max-width:1080px;margin:0 auto;padding:28px 20px 64px}
header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;padding-bottom:18px;border-bottom:1px solid var(--rule)}
h1{margin:0;font-size:20px;font-weight:650;letter-spacing:-.01em}
.sub{color:var(--ink-3);font-size:12.5px;margin-top:3px}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
input,button{font:inherit;color:var(--ink);background:var(--surface);border:1px solid var(--rule);border-radius:8px;padding:7px 12px}
input:focus,button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
button{cursor:pointer;transition:background .15s,border-color .15s}
button:hover{background:var(--surface-2)}
button[data-active="true"]{background:var(--accent-soft);border-color:var(--accent);color:#7ef0b2;font-weight:600}
.msg{font-size:13px;margin-left:4px}
.err{color:var(--danger)}.ok{color:var(--accent)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin-top:20px}
.panel{background:var(--surface);border:1px solid var(--rule);border-radius:12px;padding:16px 18px}
.kpi-label{color:var(--ink-3);font-size:12.5px}
.kpi-val{font-size:28px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:4px}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px;margin-top:16px}
h2{margin:0 0 12px;font-size:14.5px;font-weight:600;color:var(--ink-2)}
.bar-row{margin-bottom:10px}
.bar-head{display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px;font-variant-numeric:tabular-nums}
.bar-track{height:8px;background:var(--surface-2);border-radius:99px;overflow:hidden}
.bar-fill{height:100%;background:var(--accent);border-radius:99px}
table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--rule)}
th{color:var(--ink-3);font-weight:500}
tr:last-child td{border-bottom:none}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:#9de6bf}
.empty{color:var(--ink-3);padding:18px 0;text-align:center}
[hidden]{display:none!important}
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>Mediary Pulse</h1>
      <div class="sub">可选匿名诊断与激活漏斗 · 零客户端 IP / 零片名 / 零凭据</div>
    </div>
    <div class="toolbar">
      <input id="token" type="password" size="26" placeholder="PULSE_ADMIN_TOKEN" autocomplete="off" aria-label="PULSE_ADMIN_TOKEN">
      <button id="unlock" type="button">解锁 / 刷新</button>
      <button id="win-7" type="button" data-days="7" data-active="true">近 7 天</button>
      <button id="win-30" type="button" data-days="30" data-active="false">近 30 天</button>
      <span id="msg" class="msg" role="status"></span>
    </div>
  </header>

  <section id="dashboard" hidden>
    <div class="kpis">
      <div class="panel"><div class="kpi-label" id="lbl-active">活跃实例（窗口去重）</div><div class="kpi-val" id="val-active">0</div></div>
      <div class="panel"><div class="kpi-label">今日 DAU (UTC)</div><div class="kpi-val" id="val-today">0</div></div>
      <div class="panel"><div class="kpi-label">昨日 DAU (UTC)</div><div class="kpi-val" id="val-yesterday">0</div></div>
      <div class="panel"><div class="kpi-label">时间窗 (UTC)</div><div class="kpi-val" style="font-size:16px;margin-top:10px" id="val-range">-</div></div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <h2>7 步激活转化漏斗</h2>
        <div id="funnel"></div>
      </div>
      <div class="panel">
        <h2>每日活跃趋势 (DAU)</h2>
        <table>
          <thead><tr><th>UTC 日期</th><th>活跃实例</th></tr></thead>
          <tbody id="dau-body"></tbody>
        </table>
      </div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <h2>网盘品牌渗透率</h2>
        <table>
          <thead><tr><th>网盘</th><th>实例数</th><th>渗透率</th></tr></thead>
          <tbody id="drives-body"></tbody>
        </table>
      </div>
      <div class="panel">
        <h2>平台与版本分布</h2>
        <table>
          <thead><tr><th>平台 / 架构</th><th>实例数</th><th>占比</th></tr></thead>
          <tbody id="platforms-body"></tbody>
        </table>
        <h2 style="margin-top:16px">版本分布</h2>
        <table>
          <thead><tr><th>版本</th><th>实例数</th><th>占比</th></tr></thead>
          <tbody id="versions-body"></tbody>
        </table>
      </div>
    </div>

    <div class="panel" style="margin-top:16px">
      <h2>Top 脱敏错误码尖峰（按受影响实例数排序）</h2>
      <table>
        <thead><tr><th>子系统</th><th>错误码</th><th>受影响实例数</th><th>累计次数</th></tr></thead>
        <tbody id="errors-body"></tbody>
      </table>
    </div>
  </section>
</main>
<script type="module">
const INITIAL = ${initialJson};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const tokenInput = $("token");
tokenInput.value = sessionStorage.getItem("pulseAdminToken") || "";
let currentDays = INITIAL && INITIAL.windowDays === 30 ? 30 : 7;

function setMsg(text, cls) {
  const el = $("msg");
  el.textContent = text;
  el.className = "msg" + (cls ? " " + cls : "");
}

function updateWindowButtons() {
  $("win-7").dataset.active = String(currentDays === 7);
  $("win-30").dataset.active = String(currentDays === 30);
}

function renderReport(data) {
  $("dashboard").hidden = false;
  $("lbl-active").textContent = "活跃实例（近 " + data.windowDays + " 天去重）";
  $("val-active").textContent = String(data.summary.activeInstalls);
  $("val-today").textContent = String(data.summary.dauToday);
  $("val-yesterday").textContent = String(data.summary.dauYesterday);
  $("val-range").textContent = data.sinceDay + " → " + data.todayDay;

  $("funnel").innerHTML = data.funnel.map((step) =>
    '<div class="bar-row">' +
      '<div class="bar-head"><span>' + esc(step.label) + '</span><span>' +
        esc(step.installs) + ' (' + esc(step.pctOfTotal) + '% · 上一步 ' + esc(step.pctOfPrevious) + '%)' +
      '</span></div>' +
      '<div class="bar-track"><div class="bar-fill" style="width:' + Math.max(0, Math.min(100, Number(step.pctOfTotal) || 0)) + '%"></div></div>' +
    '</div>'
  ).join("");

  $("dau-body").innerHTML = data.dauSeries.slice().reverse().map((r) =>
    "<tr><td><code>" + esc(r.day) + "</code></td><td>" + esc(r.dau) + "</td></tr>"
  ).join("");

  $("drives-body").innerHTML = data.drives.length === 0
    ? '<tr><td colspan="3" class="empty">暂无连接数据</td></tr>'
    : data.drives.map((d) =>
        "<tr><td><code>" + esc(d.provider) + "</code></td><td>" + esc(d.installs) + "</td><td>" + esc(d.pct) + "%</td></tr>"
      ).join("");

  $("platforms-body").innerHTML = data.platforms.length === 0
    ? '<tr><td colspan="3" class="empty">暂无平台数据</td></tr>'
    : data.platforms.map((p) =>
        "<tr><td><code>" + esc(p.platform + " / " + p.arch) + "</code></td><td>" + esc(p.installs) + "</td><td>" + esc(p.pct) + "%</td></tr>"
      ).join("");

  $("versions-body").innerHTML = data.versions.length === 0
    ? '<tr><td colspan="3" class="empty">暂无版本数据</td></tr>'
    : data.versions.map((v) =>
        "<tr><td><code>" + esc(v.appVersion) + "</code></td><td>" + esc(v.installs) + "</td><td>" + esc(v.pct) + "%</td></tr>"
      ).join("");

  $("errors-body").innerHTML = data.topErrors.length === 0
    ? '<tr><td colspan="4" class="empty">窗口内零错误尖峰</td></tr>'
    : data.topErrors.map((e) =>
        "<tr><td><code>" + esc(e.subsystem) + "</code></td><td><code>" + esc(e.code) + "</code></td><td>" +
        esc(e.affectedInstalls) + "</td><td>" + esc(e.totalCount) + "</td></tr>"
      ).join("");
}

async function loadOverview(days) {
  const token = tokenInput.value.trim();
  if (!token) {
    setMsg("请输入 PULSE_ADMIN_TOKEN", "err");
    return;
  }
  sessionStorage.setItem("pulseAdminToken", token);
  setMsg("加载中…", "");
  try {
    const res = await fetch("/v1/admin/overview?days=" + days, {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" }
    });
    if (!res.ok) {
      setMsg(res.status === 401 ? "Token 鉴权失败 (401)" : "请求失败 (" + res.status + ")", "err");
      return;
    }
    const data = await res.json();
    currentDays = days;
    updateWindowButtons();
    renderReport(data);
    setMsg("已更新", "ok");
  } catch {
    setMsg("网络请求失败", "err");
  }
}

$("unlock").onclick = () => loadOverview(currentDays);
$("win-7").onclick = () => loadOverview(7);
$("win-30").onclick = () => loadOverview(30);
tokenInput.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") loadOverview(currentDays);
});

updateWindowButtons();
if (INITIAL) {
  renderReport(INITIAL);
} else if (tokenInput.value.trim()) {
  loadOverview(currentDays);
}
</script>
</body>
</html>`;
}
