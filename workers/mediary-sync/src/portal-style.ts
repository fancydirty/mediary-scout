// Offline, nonce-authorized styles for the three portal routes.
export const portalStyle = `
:root {
  color-scheme: dark;
  --bg: #0a0d0c; --surface: #141816; --surface-2: #1d211f; --surface-3: #272d2a;
  --ink: #f3f5f4; --muted: #b2bab6; --faint: #969f9a;
  --line: #303733; --line-strong: #46514b; --line-subtle: #232a26;
  --green: #35d477; --green-hover: #59e08f; --green-ink: #042012; --green-soft: oklch(72.5% 0.172 150 / 0.13);
  --warn: oklch(79% 0.115 76); --danger: #ff8b81;
  --radius: 20px;
  font: 15px/1.6 "Geist Variable", "Geist", -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
  background: var(--bg); color: var(--ink);
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; background:
  radial-gradient(1100px 520px at 12% -8%, oklch(24% 0.06 152 / .34), transparent 62%),
  radial-gradient(900px 500px at 96% 8%, oklch(28% 0.07 60 / .16), transparent 60%), var(--bg); }
h1, h2, h3, p, dl, dd, fieldset, ul, ol { margin: 0; }
ul, ol { padding: 0; list-style: none; }
h1, h2, h3 { font-weight: 620; letter-spacing: -.03em; line-height: 1.3; text-wrap: pretty; }
h1 { font-size: clamp(25px, 2.9vw, 33px); }
h2 { font-size: 22px; }
p { color: var(--muted); line-height: 1.75; overflow-wrap: anywhere; }
small { font-size: 12.5px; color: var(--muted); }
strong, b { color: var(--ink); }
button, a, input, label, select { font: inherit; color: inherit; }
button { cursor: pointer; }
a { text-decoration: none; }
:focus-visible { outline: 2px solid var(--green); outline-offset: 3px; border-radius: 10px; }
button.link, a.link {
  background: none; border: 0; padding: 0; color: var(--green); font-size: 13.5px; min-height: 26px;
  text-underline-offset: 4px;
}
button.link:hover, a.link:hover { text-decoration: underline; }
button.link.quiet, a.link.quiet { color: var(--muted); }
button.link.strong { color: var(--ink); text-decoration: underline; }
button, .button {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px; border-radius: 999px;
  font-size: 14px; line-height: 1.3; font-weight: 560; padding: 0 20px; min-height: 44px;
  color: var(--ink); background: var(--surface-2); border: 1px solid var(--line);
  transition: background .16s, color .16s, border-color .16s, transform .16s;
}
button:not(.link):hover, .button:hover { background: var(--surface-3); }
.primary { background: var(--green); color: var(--green-ink); border-color: transparent; }
button.primary:hover, .button.primary:hover { background: var(--green-hover); }
button.ghost { background: transparent; }
button.danger { color: var(--danger); border-color: #a74b46; background: #301916; }
button.danger:hover { background: #51251e; }
.wide { width: 100%; min-height: 50px; font-size: 16px; margin-top: 18px; }
button:disabled { cursor: default; opacity: .55; }

/* ---------- header / footer ---------- */
header.top, footer, .brand, .row, .who-line, .whochip, .actions, .agree, .steplabel, .orders-head { display: flex; align-items: center; }
header.top, footer { width: min(1212px, 90%); margin-inline: auto; }
header.top { min-height: 88px; justify-content: space-between; gap: 14px; }
.brand { gap: 14px; min-width: 0; }
.brand svg { width: 148px; height: auto; display: block; }
.brand .brandsub { padding-left: 16px; border-left: 1px solid var(--line-strong); color: var(--muted); font-size: 14px; white-space: nowrap; }
.topnav { display: flex; align-items: center; gap: 10px; }
.topnav .button { min-height: 40px; padding: 0 18px; font-size: 13.5px; }
.topnav .navlink { min-height: 40px; padding: 0 4px; border: 0; background: none; color: var(--muted); font-size: 13.5px; }
.topnav .navlink:hover { color: var(--ink); }
footer { margin-top: auto; padding: 22px 0 max(22px, env(safe-area-inset-bottom)); border-top: 1px solid var(--line-subtle); font-size: 13px; color: var(--faint); gap: 16px; flex-wrap: wrap; justify-content: space-between; }
footer nav { display: flex; gap: 18px; flex-wrap: wrap; }
footer a { color: var(--faint); }
footer a:hover { color: var(--ink); }

main { margin: 0 auto; padding: 26px 0 40px; }

/* ---------- checkout layout ---------- */
.checkout {
  display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, .95fr);
  align-items: start; gap: clamp(36px, 6vw, 92px); width: min(1120px, 90%); margin: auto;
}
.showcase { padding-top: 14px; }
.eyebrow { font-size: 11px; font-weight: 620; letter-spacing: .16em; text-transform: uppercase; color: var(--muted); display: flex; align-items: center; gap: 8px; }
.eyebrow::before { content: ""; width: 18px; height: 1px; background: var(--green); }
.scene {
  position: relative; overflow: hidden; isolation: isolate; aspect-ratio: 1.28; border-radius: 24px; margin-bottom: 26px;
  background: #151715; border: 1px solid var(--line-subtle);
}
.horizon, .scene::after { position: absolute; inset: 0; z-index: -2; width: 120%; left: -19%; height: 90%; object-fit: cover; object-position: 74% center; }
.scene::after { content: ""; z-index: -1; height: 100%; background: linear-gradient(0deg, #0d1412 1%, #10141144 23%, transparent 75%), linear-gradient(90deg, #0a100f77, transparent 50%); }
.ticket {
  container-type: inline-size; display: grid; grid-template-columns: 70% 30%; position: absolute; width: 80%; left: 8%; bottom: 12%;
  background: linear-gradient(133deg, #d3ffe5, #9becce 56%, #99e9c4); color: #0a3024; border-radius: 17px; transform: rotate(-7deg);
  mask: radial-gradient(circle at 70% 0, transparent 0 7px, #000 8px) top/100% 51% no-repeat,
        radial-gradient(circle at 70% 100%, transparent 0 7px, #000 8px) bottom/100% 51% no-repeat;
  transition: transform .6s cubic-bezier(.22, 1, .36, 1);
}
.scene:hover .ticket { transform: rotate(-4deg) translateY(-5px); }
.ticket > div { padding: 6.2cqw; }
.ticket b, .ticket strong { color: inherit; }
.ticket b { display: block; font-size: 8cqw; line-height: 1; letter-spacing: -.048em; font-weight: 700; }
.ticket p { color: inherit; font-size: 3.5cqw; margin-top: 2cqw; font-weight: 515; }
.ticket .tk-row { display: flex; gap: 3cqw; align-items: center; font-size: 3.6cqw; margin-top: 8cqw; }
.ticket .tk-row span { padding: .6cqw 2cqw; border-radius: 1.4cqw; border: 1px solid; font-size: 3.1cqw; }
.ticket .tk-row strong { color: inherit; }
.ticket aside { display: grid; align-content: center; justify-items: center; gap: 3.3cqw; border-left: 1.6px dashed #25684875; margin: 3cqw 0; }
.ticket img { width: 23cqw; transform: rotate(-8deg); }
.ticket aside i { width: 19cqw; height: 4cqw; background: repeating-linear-gradient(90deg, #143c2a 0 1px, transparent 1px 3px, #143c2a 3px 5px, transparent 5px 6px, #143c2a 6px 7px, transparent 7px 10px, #143c2a 10px 13px, transparent 13px 15px); }

.showcase h2 { font-size: clamp(26px, 2.4vw, 35px); margin-top: 12px; }
.showcase h2 i { display: inline-block; vertical-align: .03em; width: .16em; height: .16em; margin-left: .1em; border-radius: 50%; background: var(--green); }
.lede { margin-top: 12px; max-width: 27em; font-size: 15.5px; }
.perks { margin-top: 22px; display: grid; gap: 13px; }
.perks li { display: flex; gap: 12px; align-items: flex-start; }
.perk-ic { flex: none; width: 34px; height: 34px; border-radius: 11px; display: grid; place-items: center; background: var(--green-soft); color: var(--green); margin-top: 1px; }
.perks strong { display: block; font-size: 14.5px; font-weight: 590; }
.perks p { margin-top: 2px; font-size: 13px; line-height: 1.65; max-width: 30em; }
.freeline { margin-top: 22px; padding-top: 16px; border-top: 1px solid var(--line-subtle); font-size: 13px; color: var(--faint); display: flex; align-items: center; gap: 9px; }
.freeline::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--green); }

/* ---------- bill card ---------- */
.bill { min-width: 0; }
.card {
  background: linear-gradient(180deg, #161b18, var(--surface) 44%); border: 1px solid var(--line); border-radius: 24px;
  padding: clamp(20px, 2.6vw, 28px); box-shadow: 0 30px 80px -40px #000a, 0 10px 30px -18px #0008;
}
.cardhead .kicker { font-size: 11px; font-weight: 620; letter-spacing: .14em; text-transform: uppercase; color: var(--green); }
.cardhead h1 { margin-top: 7px; }
.cardhead .sub { margin-top: 8px; font-size: 13.5px; }
.notice { margin-top: 14px; padding: 11px 13px; border-radius: 13px; background: var(--green-soft); border: 1px solid oklch(45% 0.1 152 / .4); font-size: 13px; color: var(--ink); display: flex; gap: 8px; align-items: flex-start; line-height: 1.6; }
.notice svg { flex: none; margin-top: 2px; color: var(--green); }
.step { margin-top: 20px; padding-top: 18px; border-top: 1px solid var(--line-subtle); }
.steplabel { gap: 9px; margin-bottom: 12px; }
.steplabel .num { flex: none; width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; background: var(--green-soft); color: var(--green); font-size: 11.5px; font-weight: 700; }
.steplabel h2 { font-size: 15px; font-weight: 610; letter-spacing: -.01em; }
.steplabel .badge { margin-left: auto; font-size: 11.5px; padding: 3px 9px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--line); color: var(--muted); }
.steplabel .badge.ok { background: var(--green-soft); border-color: oklch(45% 0.1 152 / .45); color: var(--green); }

.plans { display: grid; gap: 10px; border: 0; padding: 0; min-inline-size: 0; }
.plan { display: flex; align-items: center; gap: 13px; padding: 14px 16px; background: #101412; border: 1px solid var(--line); border-radius: 16px; cursor: pointer; transition: border-color .16s, background .16s; }
.plan:hover { border-color: #717f77; }
.plan:has(:checked) { border-color: var(--green); background: #0e1f15; box-shadow: inset 0 0 0 .4px var(--green); }
.plan input[type=radio] { flex: none; margin: 0; accent-color: var(--green); width: 18px; height: 18px; }
.plan-body { min-width: 0; }
.plan b { display: block; font-size: 15.5px; font-weight: 590; }
.plan small { display: block; margin-top: 2px; }
.plan em { font-style: normal; font-size: 11px; font-weight: 600; color: var(--green-ink); background: var(--green); padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.plan strong { margin-left: auto; font-size: 27px; font-weight: 620; letter-spacing: -.045em; white-space: nowrap; }
sup { font-size: 16px; margin-right: 2px; }

.lbl { display: block; font-size: 12.5px; color: var(--muted); margin-bottom: 7px; }
input[type=email] {
  width: 100%; height: 48px; border-radius: 13px; border: 1px solid var(--line-strong); background: var(--surface-2);
  padding: 0 13px; font-size: 16px; color: var(--ink);
}
input[type=email]:focus { outline: none; border-color: var(--green); box-shadow: 0 0 0 3px oklch(72.5% 0.172 150 / .24); }
input[type=email]::placeholder { color: var(--faint); }
.hint { margin-top: 9px; font-size: 12.5px; line-height: 1.65; color: var(--muted); }
.err { margin-top: 8px; font-size: 13px; color: #f5c989; }
.whochip { gap: 8px; padding: 8px 12px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--line); font-size: 13.5px; flex-wrap: wrap; }
.whochip.ok { background: #0e1f15; border-color: oklch(45% 0.1 152 / .45); }
.whochip svg { flex: none; color: var(--green); }
.whochip b, .who-line b, .notice span { overflow-wrap: anywhere; min-width: 0; }
.whochip b { font-weight: 560; overflow-wrap: anywhere; }
.whochip button { margin-left: auto; }
#stageEmail .hint { margin-top: 9px; }

.code { position: relative; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) 12px repeat(3, minmax(0, 1fr)); gap: 8px; align-items: center; margin-top: 14px; }
.code span { min-width: 0; display: grid; place-items: center; background: var(--surface-2); height: 56px; border: 1px solid var(--line-strong); border-radius: 12px; font-size: 25px; font-variant-numeric: tabular-nums; }
.code:focus-within span.point { border-color: var(--green); box-shadow: 0 0 0 3px #35d47724; }
.code i { height: 2px; background: #66736b; }
.code input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: .002; font-size: 18px; cursor: text; }
.coderow { display: flex; justify-content: space-between; gap: 12px; margin-top: 12px; }

.quote { display: grid; gap: 11px; padding: 0 0 15px; font-size: 13.5px; }
.quote div { display: flex; justify-content: space-between; gap: 18px; align-items: baseline; }
.quote dt { color: var(--muted); flex: none; }
.quote dd { text-align: right; font-weight: 500; color: var(--ink); max-width: 72%; }
.quote dd.time { font-weight: 600; }
.quote dd small { display: block; font-weight: 400; font-size: 11.5px; color: var(--faint); margin-top: 2px; }
.agree { align-items: flex-start; gap: 10px; font-size: 13.5px; color: var(--muted); line-height: 1.65; cursor: pointer; }
.agree input { flex: none; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--green); }
.agree button.link { font-size: 13.5px; color: var(--ink); text-decoration: underline; text-underline-offset: 4px; }
.agree.is-warn input { outline: 2px solid #f5c989; outline-offset: 2px; border-radius: 4px; }
.merchant { margin-top: 14px; text-align: center; font-size: 12.5px; line-height: 1.75; color: var(--muted); }
.merchant b { font-weight: 560; color: var(--ink); }
.billnote { margin-top: 14px; padding: 0 6px; font-size: 12.5px; line-height: 1.7; color: var(--faint); text-align: center; }
.billnote a { color: var(--muted); text-decoration: underline; text-underline-offset: 3px; }

/* waiting / receipt */
.state-pill { font-size: 11.5px; padding: 3px 10px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--line); color: var(--muted); }
.state-pill.live { color: var(--green); border-color: oklch(45% 0.1 152 / .5); background: var(--green-soft); }
.state-pill.warn { color: var(--warn); border-color: oklch(55% 0.1 76 / .5); background: oklch(79% 0.115 76 / .12); }
.order-ref { display: block; margin-top: 5px; user-select: all; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12px; color: var(--faint); overflow-wrap: anywhere; }
.actions { gap: 12px; flex-wrap: wrap; margin-top: 16px; }
.actions .link { align-self: center; }
.receipt-mark { width: 46px; height: 46px; border-radius: 50%; display: grid; place-items: center; background: var(--green-soft); color: var(--green); margin-bottom: 12px; }
.nextsteps { margin-top: 14px; display: grid; gap: 9px; counter-reset: n; }
.nextsteps li { display: flex; gap: 10px; align-items: flex-start; font-size: 13.5px; color: var(--muted); line-height: 1.65; counter-increment: n; }
.nextsteps li::before { content: counter(n); flex: none; width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; background: var(--surface-2); border: 1px solid var(--line); color: var(--ink); font-size: 11px; font-weight: 650; margin-top: 2px; }

/* ---------- orders page ---------- */
.history { width: min(760px, 90%); margin: 26px auto 0; }
.pagehead h1 { margin-top: 10px; }
.pagehead .lede { margin-top: 8px; font-size: 14.5px; }
.who-line { gap: 8px; margin-top: 16px; font-size: 13px; color: var(--muted); flex-wrap: wrap; }
.who-line b { font-weight: 560; }
.who-line button { margin-left: auto; }
.pass {
  position: relative; margin-top: 22px; border-radius: 22px; overflow: hidden; border: 1px solid oklch(40% 0.09 152 / .45);
  background: linear-gradient(120deg, #10251b 0%, #0f1d17 46%, #14211c 100%);
}
.pass::after { content: ""; position: absolute; inset: 0; background: radial-gradient(500px 200px at 86% -30%, oklch(62% 0.15 152 / .18), transparent 70%); pointer-events: none; }
.pass-body { display: grid; grid-template-columns: minmax(0, 1fr) 132px; gap: 18px; padding: 24px 26px; position: relative; z-index: 1; }
.pass-main { min-width: 0; }
.pass-kicker { font-size: 11px; font-weight: 620; letter-spacing: .14em; text-transform: uppercase; color: var(--green); }
.pass-title { text-wrap: balance; margin-top: 8px; font-size: clamp(19px, 2.4vw, 24px); font-weight: 610; letter-spacing: -.02em; line-height: 1.35; color: var(--ink); }
.pass-sub { margin-top: 7px; font-size: 13px; color: var(--muted); }
.pass-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 18px; }
.pass-actions .button, .pass-actions button { min-height: 40px; font-size: 13.5px; padding: 0 18px; }
.pass-side { display: grid; justify-items: center; align-content: center; gap: 7px; border-left: 1.5px dashed oklch(70% 0.1 152 / .25); padding-left: 16px; }
.pass-side img { width: 74px; height: 74px; transform: rotate(-8deg); filter: brightness(1.45) saturate(1.15) drop-shadow(0 0 16px oklch(70% 0.14 152 / .35)); }
.pass-side span { font-size: 11px; color: var(--muted); }
.pass-side .barcode { width: 74px; height: 14px; background: repeating-linear-gradient(90deg, #bff2d6 0 1px, transparent 1px 3px, #bff2d6 3px 5px, transparent 5px 6px, #bff2d6 6px 7px, transparent 7px 10px, #bff2d6 10px 12px, transparent 12px 14px); opacity: .7; }
.pass.is-empty { border-color: var(--line); background: linear-gradient(180deg, #141a17, #101412); }
.pass.is-empty .pass-body { grid-template-columns: minmax(0, 1fr); }
.pass.is-empty .pass-kicker { color: var(--muted); }
.pass.is-empty p.pass-sub { max-width: 32em; }
.pass.is-expired { border-color: oklch(52% 0.08 70 / .45); background: linear-gradient(120deg, #201b12, #14150f); }
.pass.is-expired .pass-kicker { color: var(--warn); }
.passnote { margin-top: 12px; padding: 0 4px; font-size: 12.5px; line-height: 1.7; color: var(--faint); }
.orders-sec { margin-top: 32px; }
.orders-head { justify-content: space-between; margin-bottom: 4px; }
.orders-head h2 { font-size: 16px; font-weight: 610; letter-spacing: -.01em; }
.orders-head .count { font-size: 12.5px; color: var(--faint); }
article.order { padding: 18px 0; border-top: 1px solid var(--line); }
article.order .row { justify-content: space-between; gap: 10px; flex-wrap: wrap; }
article.order .row b { font-size: 15.5px; font-weight: 590; }
article.order p { font-size: 13px; margin-top: 5px; }
article.order .actions { margin-top: 10px; }
.empty-note { padding: 26px 0; border-top: 1px solid var(--line); color: var(--muted); font-size: 13.5px; }

/* ---------- delete page ---------- */
.deletion { width: min(680px, 90%); margin: 28px auto 0; }
.deletion .brand { margin-bottom: 22px; }
.deletion .brand svg { width: 132px; }
.deletion h1 { margin-top: 10px; }
.deletion .lede { margin-top: 10px; font-size: 14.5px; }
.delgrid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 22px; }
.delcard { border-radius: 16px; border: 1px solid var(--line); background: var(--surface); padding: 16px 18px; }
.delcard.is-remove { border-color: oklch(48% 0.08 26 / .45); background: linear-gradient(180deg, #1b1412, #141816); }
.delcard.is-keep { border-color: oklch(40% 0.09 152 / .4); background: linear-gradient(180deg, #101c15, #141816); }
.delcard h2 { font-size: 13.5px; font-weight: 620; letter-spacing: 0; display: flex; align-items: center; gap: 7px; }
.delcard.is-remove h2 { color: #ffb4a9; }
.delcard.is-keep h2 { color: var(--green); }
.delcard ul { margin-top: 10px; display: grid; gap: 7px; }
.delcard li { font-size: 13px; color: var(--muted); line-height: 1.65; display: flex; gap: 8px; }
.delcard li::before { content: "·"; color: var(--faint); }
.delnote { margin-top: 14px; font-size: 12.5px; line-height: 1.75; color: var(--faint); }
.delbody { margin-top: 26px; padding-top: 22px; border-top: 1px solid var(--line); }
.delsteps { display: flex; gap: 8px 18px; flex-wrap: wrap; margin: 16px 0 18px; font-size: 13px; color: var(--muted); counter-reset: d; }
.delsteps li { display: flex; align-items: center; gap: 8px; counter-increment: d; }
.delsteps li::before { content: counter(d); width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; background: var(--surface-2); border: 1px solid var(--line); color: var(--ink); font-size: 11px; font-weight: 650; }
.delbody h2 { font-size: 19px; }
.delbody p { margin-top: 10px; font-size: 14px; }
.timeline { display: grid; gap: 10px; margin-top: 16px; }
.timeline li { display: flex; align-items: center; gap: 10px; font-size: 13.5px; color: var(--muted); }
.timeline li::before { content: ""; flex: none; width: 16px; height: 16px; border-radius: 50%; border: 1px solid var(--line-strong); }
.timeline li.done { color: var(--ink); }
.timeline li.done::before { background: var(--green-soft); border-color: var(--green); }

/* ---------- FAQ ---------- */
.faq { width: min(1120px, 90%); margin: 64px auto 0; padding-top: 40px; border-top: 1px solid var(--line-subtle); display: grid; grid-template-columns: minmax(0, .7fr) minmax(0, 1.3fr); gap: clamp(24px, 5vw, 72px); }
.faq h2 { font-size: 24px; margin-top: 10px; }
.faq .faq-lede { margin-top: 10px; font-size: 13.5px; color: var(--faint); }
.faq details { border-top: 1px solid var(--line); }
.faq details:first-of-type { border-top: 0; }
.faq summary { list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 17px 0; font-size: 15px; font-weight: 560; cursor: pointer; }
.faq summary::-webkit-details-marker { display: none; }
.faq summary::after { content: "+"; flex: none; display: grid; place-items: center; width: 1em; height: 1em; line-height: 1; margin-right: 5px; color: var(--muted); font-size: 19px; font-weight: 400; transition: transform .2s; }
.faq details[open] summary::after { transform: rotate(45deg); }
.faq details p { padding: 0 0 18px; font-size: 13.5px; line-height: 1.8; max-width: 44em; }
.faq details p + p { padding-top: 0; }

/* ---------- dialogs ---------- */
dialog { width: min(560px, calc(100% - 28px)); max-height: 88dvh; border: 1px solid var(--line-strong); border-radius: 24px; background: var(--surface); color: var(--ink); padding: 0; }
dialog::backdrop { background: #020403cc; backdrop-filter: blur(3px); }
.doc { max-height: 88dvh; overflow-y: auto; padding: 30px 30px 26px; }
.doc h2 { padding-right: 36px; }
.doc .ver { display: block; margin-top: 6px; font-size: 12px; color: var(--faint); }
.doc h3 { font-size: 14.5px; font-weight: 620; margin-top: 22px; color: var(--ink); }
.doc p, .doc li { font-size: 13.5px; line-height: 1.8; color: var(--muted); }
.doc p { margin-top: 8px; }
.doc ul { margin-top: 8px; display: grid; gap: 6px; }
.doc li { padding-left: 14px; position: relative; }
.doc li::before { content: "·"; position: absolute; left: 2px; color: var(--faint); }
.doc .lead { margin-top: 12px; color: var(--muted); }
.doc .docfoot { margin-top: 22px; display: flex; justify-content: flex-end; }
dialog .close { position: absolute; right: 16px; top: 16px; width: 36px; height: 36px; border-radius: 50%; border: 0; background: none; color: var(--muted); font-size: 20px; min-height: 0; padding: 0; }
dialog .close:hover { background: var(--surface-2); color: var(--ink); }
dialog { position: fixed; inset: 0; margin: auto; }
@media (max-width: 600px) { dialog { margin: auto auto 0; width: 100%; max-width: 100%; border-radius: 24px 24px 0 0; } .doc { padding: 26px 22px max(22px, env(safe-area-inset-bottom)); } }

.err:empty { display: none; }
#message, #authError, .agree { scroll-margin-block: 20px; }
#message { margin-top: 12px; }
#current { margin-top: 22px; }
#current .big { display: block; font-size: clamp(19px, 2.1vw, 24px); line-height: 1.4; font-weight: 600; letter-spacing: -.02em; color: var(--ink); margin-top: 6px; }
#current .state-pill { flex: none; }
#current .order { display: grid; gap: 12px; }
#current .row { gap: 10px; justify-content: space-between; flex-wrap: wrap; }
#orderIdentity { overflow-wrap: anywhere; min-width: 0; }
.history .auth-fields { margin-top: 22px; max-width: 460px; }
.auth-fields input[type=email] { min-width: 0; }
.code:focus-within .point:empty::before { content: ""; width: 2px; height: 24px; background: var(--green); }
.delsteps li[aria-current=step] { color: var(--ink); }
.delsteps li[aria-current=step]::before { background: var(--green-soft); border-color: var(--green); color: var(--green); }
.delbody .who-line { margin-bottom: 16px; }
.timeline li.done::before { content: "✓"; display: grid; place-items: center; color: var(--green); font-size: 11px; }
#receiptTitle, #final h2 { margin-bottom: 12px; }
#receipt, #final, .pass { scroll-margin-block: 20px; }
.history .who-line span, .delbody .who-line span { min-width: 0; overflow-wrap: anywhere; }
.history #more { margin-block: 14px; }
#agree { cursor: pointer; }
#readTerms, #readPrivacy { min-height: 0; display: inline; }
.doc { overscroll-behavior: contain; }
.doc h2 { margin-right: 8px; }
.doc .close { background: var(--surface); }
dialog:has(.doc) { overflow: hidden; }
.topnav .navlink { display: inline-flex; align-items: center; }
footer button.link.quiet { font-size: inherit; min-height: 0; font-weight: inherit; color: inherit; }
footer nav { align-items: center; }
@media (max-width: 360px) {
  .plan { flex-wrap: wrap; }
  .plan em { order: 4; margin-left: 28px; }
  .whochip { border-radius: 14px; }
  .agree { font-size: 13px; }
  .quote div { gap: 10px; }
  .showcase h2 { font-size: 21px; }
}

/* ---------- toast ---------- */
.toast { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%) translateY(8px); opacity: 0; pointer-events: none; background: #1d2420; border: 1px solid var(--line-strong); border-radius: 999px; padding: 9px 16px; font-size: 13px; color: var(--ink); max-width: 90vw; width: max-content; text-align: center; transition: opacity .2s, transform .2s; z-index: 700; box-shadow: 0 12px 40px -12px #000; }
.toast.on { opacity: 1; transform: translateX(-50%); }

/* ---------- responsive ---------- */
@media (max-width: 1024px) {
  .checkout { gap: 5vw; }
  .horizon { width: 127%; left: -27%; }
  .pass-body { grid-template-columns: minmax(0, 1fr) 110px; }
}
@media (max-width: 900px) {
  .checkout { grid-template-columns: minmax(0, 1fr); width: min(92%, 560px); gap: 22px; padding-top: 6px; }
  .showcase .scene { aspect-ratio: 2.5; margin-bottom: 0; }
  .showcase .lede, .showcase .perks, .showcase .freeline { display: none; }
  .showcase h2 { font-size: 24px; margin-top: 10px; }
  .showcase .eyebrow { margin-top: 2px; }
  .faq { grid-template-columns: minmax(0, 1fr); gap: 14px; margin-top: 42px; }
  .faq h2 { font-size: 21px; }
  .billnote { margin-top: 12px; }
}
@media (max-width: 720px) {
  header.top { min-height: 68px; }
  .brand svg { width: 118px; }
  .brand .brandsub { display: none; }
  .deletion { width: min(92%, 560px); }
  .delgrid { grid-template-columns: minmax(0, 1fr); }
  .history { width: min(92%, 560px); }
  .pass-body { grid-template-columns: minmax(0, 1fr); }
  .pass-side { display: flex; align-items: center; justify-content: flex-start; gap: 12px; border-left: 0; border-top: 1.5px dashed oklch(70% 0.1 152 / .25); padding: 14px 0 0; }
  .pass-side img { width: 40px; height: 40px; }
  footer { font-size: 12px; }
  .plan strong { font-size: 23px; }
  .quote dd { max-width: 68%; }
  .showcase .scene { aspect-ratio: 2.2; }
  .ticket { width: 56%; left: 6%; bottom: 14%; border-radius: 11px; }
}
@media (max-width: 400px) {
  .brand svg { width: 104px; }
  .topnav .button { padding: 0 13px; }
  .code { gap: 6px; }
  .code span { height: 48px; font-size: 22px; }
  .card { padding: 18px 15px; }
  .plan { padding: 12px 12px; gap: 10px; }
  .plan em { font-size: 10px; padding-inline: 5px; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
  html { scroll-behavior: auto; }
}
`;
