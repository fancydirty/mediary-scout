// Mediary 2.0 dark palette and the v3 pass artwork, sized for a standalone
// document. Native radios, buttons and dialogs keep their keyboard semantics.
export const portalStyle = `
:root {
  color-scheme: dark;
  --ink: #f3f5f4;
  --muted: #b2bab6;
  --faint: #969f9a;
  --line: #303733;
  --surface: #141816;
  --button: #1d211f;
  --green: #35d477;
  --danger: #ff8b81;
  background: #0a0d0c;
  color: var(--ink);
  font: 15px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; }
h1, h2, p, dl, dd, fieldset { margin: 0; }
h1, h2 { font-weight: 620; letter-spacing: -.035em; line-height: 1.3; text-wrap: pretty; }
h1 { font-size: clamp(25px, 3vw, 32px); }
h2 { font-size: 24px; }
p { margin-top: 12px; color: var(--muted); line-height: 1.75; overflow-wrap: anywhere; }
small { font-size: 13px; color: var(--muted); }
strong { color: var(--ink); }
button, a, input, label { font: inherit; color: inherit; }
a, button, label, input[type=radio], input[type=checkbox] { cursor: pointer; }
button, .button {
  display: inline-flex; align-items: center; justify-content: center; border-radius: 999px;
  font-size: 14px; line-height: 1.3; font-weight: 550; padding: 0 20px; min-height: 44px;
  color: var(--ink); background: var(--button); border: 1px solid var(--line);
  transition: background .16s, color .16s, border-color .16s; text-decoration: none;
}
button:not(.link):hover, .button:hover { background: #272d2a; }
a { text-underline-offset: 4px; }
:focus-visible { outline: 2px solid var(--green); outline-offset: 4px; }
button.link, a.link { background: none; border: 0; padding: 0; color: var(--green); font-size: 14px; }
.link:hover, footer a:hover { text-decoration: underline; text-underline-offset: 4px; }
.wide { width: 100%; min-height: 50px; margin-top: 20px; font-size: 16px; }
.primary { background: var(--green); color: #042012; border-color: transparent; }
button.primary:hover, a.primary:hover { background: #59e08f; }
button.danger { color: var(--danger); border-color: #a74b46; background: #301916; }
button.danger:hover { background: #51251e; }
button:disabled, button:disabled:hover { color: var(--muted); cursor: default; background: #272d2a; }
button.link:disabled { color: var(--faint); background: none; text-decoration: none; }
header, footer, .brand, .row, .identity, .actions, dl div, .choice, .legal { display: flex; align-items: center; gap: 12px; }
header, footer, .row, dl div { justify-content: space-between; }
header, footer { width: min(1212px, 90%); margin-inline: auto; }
header { min-height: 94px; }
.brand span { margin-left: 6px; padding-left: 18px; color: var(--muted); border-left: 1px solid #46514b; }
footer { padding: 20px 0 max(20px,env(safe-area-inset-bottom)); border-top: 1px solid #232a26; font-size: 13px; color: var(--faint); }
footer a { text-decoration: none; }
main { margin: auto; padding: 30px 0 48px; }
.checkout {
  display: grid; grid-template-columns: minmax(0,1.2fr) minmax(0,1fr); align-items: center;
  gap: clamp(40px,7.7vw,115px); width: min(1120px,90%);
}
.art h2 { font-size: clamp(24px,2.2vw,32px); }
.art h2 i { display: inline-block; width: .16em; height: .16em; margin-left: .1em; border-radius: 50%; background: var(--green); }
.scene { position: relative; overflow: hidden; isolation: isolate; aspect-ratio: 1.32; border-radius: 24px; margin-bottom: 32px; background: #151715; }
.horizon, .scene:after { position: absolute; inset: 0; z-index: -2; width: 120%; left: -19%; height: 90%; object-fit: cover; object-position: 74% center; }
.scene:after { content: ""; z-index: -1; height: 100%; background: linear-gradient(0deg,#0d1412 1%,#10141144 23%,transparent 75%),linear-gradient(90deg,#0a100f77,transparent 50%); }
.ticket {
  container-type: inline-size; display: grid; grid-template-columns: 70% 30%; position: absolute; width: 80%; left: 8%; bottom: 12%;
  background: linear-gradient(133deg,#d3ffe5,#9becce 56%,#99e9c4); color: #0a3024; border-radius: 17px; transform: rotate(-7deg);
  mask: radial-gradient(circle at 70% 0,transparent 0 7px,#000 8px) top/100% 51% no-repeat,
    radial-gradient(circle at 70% 100%,transparent 0 7px,#000 8px) bottom/100% 51% no-repeat;
  transition: transform .6s cubic-bezier(.22,1,.36,1);
}
.scene:hover .ticket { transform: rotate(-4deg) translateY(-5px); }
.ticket > div { padding: 6.2cqw; }
.ticket b { display: block; font-size: 8cqw; line-height: 1; letter-spacing: -.048em; }
.ticket p { color: inherit; font-size: 3.5cqw; margin-top: 2cqw; font-weight: 515; }
.ticket div div { display: flex; gap: 3cqw; align-items: center; font-size: 3.6cqw; margin-top: 8cqw; }
.ticket span { padding: .6cqw 2cqw; border-radius: 1.4cqw; border: 1px solid; font-size: 3.1cqw; }
.ticket strong { color: inherit; }
.ticket aside { display: grid; align-content: center; justify-items: center; gap: 3.3cqw; border-left: 1.6px dashed #25684875; margin: 3cqw 0; }
.ticket img { width: 23cqw; transform: rotate(-8deg); }
.ticket aside i { width: 19cqw; height: 4cqw; background: repeating-linear-gradient(90deg,#143c2a 0 1px,transparent 1px 3px,#143c2a 3px 5px,transparent 5px 6px,#143c2a 6px 7px,transparent 7px 10px,#143c2a 10px 13px,transparent 13px 15px); }
.identity { margin-top: 8px; color: var(--muted); font-size: 14px; gap: 9px; }
.identity svg, .identity button { flex-shrink: 0; }
.identity button { margin-left: auto; }
#owner, code { overflow-wrap: anywhere; }
fieldset { display: grid; gap: 12px; padding: 0; border: 0; min-inline-size: 0; margin-top: 17px; }
.choice { padding: 15px 20px; gap: 15px; background: var(--surface); border: 1px solid var(--line); border-radius: 16px; }
.choice:hover { border-color: #717f77; }
.choice:has(:checked) { border-color: var(--green); background: #0e1f15; box-shadow: inset 0 0 0 .4px var(--green); }
input[type=checkbox], input[type=radio] { flex-shrink: 0; margin: 0; accent-color: var(--green); width: 18px; height: 18px; }
.choice b { font-weight: 590; font-size: 16px; }
.choice small { display: block; margin-top: 2px; }
.choice strong { margin-left: auto; font-size: 29px; font-weight: 600; letter-spacing: -.045em; }
sup { font-size: 17px; margin-right: 3px; }
dl { display: grid; gap: 12px; padding: 24px 0; margin-bottom: 18px; border-bottom: 1px solid #232a26; font-size: 14px; }
dt { color: var(--muted); flex-shrink: 0; }
dd { text-align: right; font-weight: 500; }
dd small { white-space: nowrap; font-size: 12px; }
.legal, .merchant { color: var(--muted); font-size: 13px; }
.legal button.link { font-size: inherit; min-height: 26px; color: var(--ink); text-decoration: underline; text-underline-offset: 4px; }
.merchant { text-align: center; }
.history { width: min(710px,90%); margin-top: 44px; }
.deletion { width: min(560px,90%); }
.deletion .brand { margin-bottom: 32px; }
.deletion h2 { margin-top: 28px; }
.deletion p { margin: 20px 0; line-height: 1.85; }
.actions { margin-top: 24px; flex-wrap: wrap; gap: 12px 18px; }
#balance { margin: 14px 0 28px; }
article { padding: 24px 0; border-top: 1px solid var(--line); }
article .row { flex-wrap: wrap; }
article b { font-size: 17px; }
article p, article code { font-size: 14px; color: var(--muted); }
article code { display: block; font-family: inherit; font-size: 13px; color: var(--faint); }
article .actions { margin-top: 14px; }
.state { color: var(--green); }
#current article { margin-top: 12px; padding-bottom: 0; }
#current p { overflow-wrap: anywhere; }
#current time { display: block; font-size: 21px; font-weight: 580; color: var(--ink); }
#message:empty, #authError:empty { display: none; }
#message, #authError { font-size: 14px; color: #f5c989; }
dialog { width: min(460px,calc(100% - 32px)); max-height: 92dvh; padding: 32px; border: 1px solid var(--line); border-radius: 24px; background: var(--surface); color: var(--ink); }
dialog::backdrop { background: #020403cb; }
dialog .close { position: absolute; right: 12px; top: 12px; font-size: 24px; border: 0; background: none; width: 44px; padding: 0; color: var(--muted); }
.field { display: block; margin: 22px 0 8px; }
input[type=email] { border: 1px solid #46514b; background: var(--button); font-size: 16px; width: 100%; height: 48px; border-radius: 12px; padding: 0 12px; }
#codeForm { text-align: center; }
.letter { position: relative; width: 60px; height: 40px; margin: 18px auto 24px; background: #427861; border-radius: 7px; transform: rotate(-6deg); }
.letter:before, .letter:after { position: absolute; content: ""; border-radius: 6px; }
.letter:before { inset: -12px 8px 7px; transform: rotate(10deg); background: #e3f9ee; }
.letter:after { inset: 0; background: linear-gradient(35deg,#70bd9f 0 48%,#96daba 49%); clip-path: polygon(0 0,50% 54%,100% 0,100% 100%,0 100%); }
.code { position: relative; display: grid; grid-template-columns: repeat(3,minmax(0,1fr)) 12px repeat(3,minmax(0,1fr)); gap: 8px; align-items: center; margin-top: 26px; }
.code span { min-width: 0; display: grid; place-items: center; background: var(--button); height: 60px; border: 1px solid #46514b; border-radius: 12px; font-size: 27px; }
.code i { height: 2px; background: #66736b; }
.code input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: .002; font-size: 18px; cursor: text; }
.code:focus-within .point { border-color: var(--green); box-shadow: 0 0 0 3px #35d47724; }
.code:focus-within .point:empty:before { content: ""; width: 2px; height: 25px; background: var(--green); }
#codeForm .row { margin-top: 12px; }
@media(max-width: 1024px) {
  .checkout { gap: 5vw; }
  .horizon { width: 127%; left: -27%; }
}
@media(max-width: 820px) {
  header { min-height: 70px; }
  .brand span { display: none; }
  .checkout { display: flex; flex-direction: column; align-items: stretch; width: min(90%,490px); gap: 24px; padding-top: 14px; }
  .scene { aspect-ratio: 2.8; margin-bottom: 0; }
  .art > h2, .art > p { display: none; }
  .ticket { width: 53%; left: 6%; bottom: 16%; border-radius: 10px; }
  .choice { padding: 13px 14px; gap: 12px; }
  .choice small, .merchant { font-size: 12px; }
  dl { font-size: 13px; }
  .history { margin-top: 4px; }
}
@media(max-width: 600px) {
  header svg { width: 100px; }
  header .button { padding-inline: 14px; }
  dialog { margin: auto auto 0; width: 100%; max-width: 100%; border-radius: 24px 24px 0 0; padding: 28px 22px max(25px,env(safe-area-inset-bottom)); }
  .code { gap: 6px; }
  .code span { height: clamp(47px,14vw,59px); font-size: 24px; }
  .deletion .brand { margin-bottom: 24px; }
}
@media(prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;
