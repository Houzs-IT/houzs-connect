// What people read while Connect is closed. The cover over an open page
// (components/shell/SystemUpgrade.tsx) and the page served to somebody who opens Connect
// during maintenance use the same words and the same styles. Both languages, always: the
// sign-in page cannot know which one a person reads.

import { FRAME_ANCESTORS } from "../frame-ancestors";

export const UPGRADE_HEADER = "x-system-upgrade";
export const UPGRADE_STATUS_PATH = "/api/system-upgrade";
export const TESTER_COOKIE = "hz_tester";
export const TESTER_HEADER = "x-tester-pass";

/** Said in every refusal, and as the message of a refused press. */
export const REFUSED_WORDS =
  "The system is under maintenance. This press was not accepted. If you already pressed Save before this message, check the list first. 系统维护中，这次没有接受。如果之前已经按过保存，请先看清单里有没有。";

export const NOTICE = {
  title: "Under maintenance",
  titleZh: "系统维护中",
  text: "We are working on the system. It opens again by itself.",
  textZh: "我们正在维护系统，完成后会自动打开。",
  end: (time: string) => `Expected to open again around ${time}.`,
  endZh: (time: string) => `预计 ${time} 左右重新开放。`,
  late: "It is taking a little longer than expected.",
  lateZh: "比预计的时间久一点，请再等等。",
  typed: "What you typed is still here. Please do not close this page.",
  typedZh: "你打的内容还在，请不要关闭这个页面。",
  soon: (time: string) => `This system closes for maintenance at ${time}. Please save your work now.`,
  soonZh: (time: string) => `系统将在 ${time} 开始维护，请现在先保存。`,
  tester: "Tester",
  testerZh: "测试人员",
  testerCode: "Tester code 测试码",
  testerGo: "Enter 进入",
  testerWrong: "This code does not work for this maintenance. 这个测试码不能用。",
  testerNoAnswer: "No answer. Please try again. 没有回应，请再试一次。",
  testing: "Testing during maintenance. Changes are real.",
  testingZh: "维护测试中，改动是真实的。",
} as const;

/** 24-hour Malaysian time; the date too when it is another day. */
export function noticeTime(iso: string, now = Date.now()): string {
  const day = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Kuala_Lumpur" });
  const at = Date.parse(iso);
  const time = new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kuala_Lumpur" });
  return day(at) === day(now) ? time : `${day(at)}, ${time}`;
}

// Colours are the theme's own (globals.css), with the same values as a fallback for the page
// that is served without it.
export const NOTICE_CSS = `
.hzu{--hzu-bg:var(--color-canvas,#eef1f4);--hzu-card:var(--color-surface,#fff);--hzu-ink:var(--color-ink,#111722);--hzu-muted:var(--color-muted,#3f4757);--hzu-line:var(--color-border,#d7dce3);--hzu-accent:var(--color-accent,#1e6f80);--hzu-bad:var(--color-danger,#b23a3a);
box-sizing:border-box;position:fixed;inset:0;z-index:2147483647;width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;overflow-y:auto;overscroll-behavior:contain;display:flex;background:var(--hzu-bg);color:var(--hzu-ink);
padding:calc(env(safe-area-inset-top) + 16px) calc(env(safe-area-inset-right) + 16px) calc(env(safe-area-inset-bottom) + 16px) calc(env(safe-area-inset-left) + 16px);
font-family:var(--font-sans,"IBM Plex Sans","Noto Sans SC",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif);font-size:15px;line-height:1.55;text-align:center}
.hzu::backdrop{background:var(--hzu-bg)}
html[data-theme=dark] .hzu{--hzu-bg:var(--color-canvas,#0e1320);--hzu-card:var(--color-surface,#161d2b);--hzu-ink:var(--color-ink,#e8ecf3);--hzu-muted:var(--color-muted,#a7b1c2);--hzu-line:var(--color-border,#2a3344);--hzu-accent:var(--color-accent,#2b93a8);--hzu-bad:#f0a3a3;color-scheme:dark}
.hzu *{box-sizing:border-box}
.hzu-card{margin:auto;width:100%;max-width:440px;background:var(--hzu-card);border:1px solid var(--hzu-line);border-radius:16px;padding:28px 20px 12px;overflow-wrap:anywhere}
.hzu-card img{display:block;width:44px;height:44px;margin:0 auto 14px}
.hzu h1{margin:0;font-size:21px;line-height:1.35;font-weight:700;outline:none}
.hzu h1 span{display:block}
.hzu p{margin:14px 0 0}
.hzu p span{display:block;color:var(--hzu-muted)}
.hzu-strong{border-top:1px solid var(--hzu-line);padding-top:14px;font-weight:600}
.hzu-strong span{font-weight:400}
.hzu-note{white-space:pre-line}
.hzu button{font:inherit;cursor:pointer}
.hzu-link{display:block;margin:12px auto 0;min-height:44px;padding:0 16px;border:0;background:none;color:var(--hzu-muted);font-size:13px!important;text-decoration:underline;text-underline-offset:3px}
.hzu form{margin:14px 0 12px;text-align:left}
.hzu label{display:block;font-size:13px;color:var(--hzu-muted)}
.hzu input{display:block;width:100%;height:44px;margin-top:4px;padding:0 12px;border:1px solid var(--hzu-line);border-radius:10px;background:var(--hzu-bg);color:var(--hzu-ink);font:inherit;font-size:16px}
.hzu form button{width:100%;height:44px;margin-top:10px;border:0;border-radius:10px;background:var(--hzu-accent);color:#fff;font-weight:600}
.hzu form button:disabled{opacity:.6}
.hzu-wrong{color:var(--hzu-bad);font-size:13px;margin:8px 0 0!important}
.hzu :focus-visible{outline:2px solid var(--hzu-accent);outline-offset:2px}
.hzu h1:focus-visible{outline:none}
`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The whole page for somebody who opens Connect while it is closed. It reloads itself when Connect opens. */
export function noticePage(opts: { dark: boolean; expectedEndAt: string | null; note: { en: string; zh: string } | null }): string {
  const { expectedEndAt, note } = opts;
  const two = (en: string, zh: string) => `${esc(en)}<span lang="zh">${esc(zh)}</span>`;
  const time = expectedEndAt ? noticeTime(expectedEndAt) : null;
  const late = expectedEndAt !== null && Date.parse(expectedEndAt) < Date.now();
  const said = [note?.en, note?.zh].filter(Boolean).join("\n");
  return `<!doctype html>
<html lang="en"${opts.dark ? ' data-theme="dark"' : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><title>${NOTICE.title} ${NOTICE.titleZh}</title><link rel="icon" href="/favicon.svg"><style>body{margin:0}${NOTICE_CSS}</style></head>
<body><main class="hzu"><div class="hzu-card"><img src="/favicon.svg" alt="Houzs Connect"><h1>${two(NOTICE.title, NOTICE.titleZh)}</h1>
<p>${two(NOTICE.text, NOTICE.textZh)}</p>
<p id="end"${time ? "" : " hidden"}>${time ? (late ? two(NOTICE.late, NOTICE.lateZh) : two(NOTICE.end(time), NOTICE.endZh(time))) : ""}</p>
${said ? `<p class="hzu-note">${esc(said)}</p>` : ""}
<button class="hzu-link" id="t" type="button" aria-expanded="false" aria-controls="f">${NOTICE.tester} <span lang="zh">${NOTICE.testerZh}</span></button>
<form id="f" hidden><label>${NOTICE.testerCode}<input id="c" type="password" autocomplete="off" autocapitalize="none" spellcheck="false"></label><p class="hzu-wrong" id="w" role="alert" hidden></p><button>${NOTICE.testerGo}</button></form>
</div></main>
<script>(function(){
var $=function(i){return document.getElementById(i)},path=${JSON.stringify(UPGRADE_STATUS_PATH)};
function ask(pass){return fetch(path,{cache:"no-store",headers:pass?{${JSON.stringify(TESTER_HEADER)}:pass}:{}}).then(function(r){if(!r.ok)throw 0;return r.json()})}
function look(){if(!document.hidden)ask().then(function(s){if(s.state!=="closed"||s.tester)location.replace(location.href)}).catch(function(){})}
setInterval(look,30000);document.addEventListener("visibilitychange",look);window.addEventListener("online",look);
$("t").onclick=function(){$("f").hidden=!$("f").hidden;this.setAttribute("aria-expanded",String(!$("f").hidden));if(!$("f").hidden)$("c").focus()};
$("f").onsubmit=function(e){e.preventDefault();var pass=$("c").value.trim();if(!/^[\\x21-\\x7e]+$/.test(pass)){if(pass){$("w").textContent=${JSON.stringify(NOTICE.testerWrong)};$("w").hidden=false}return}
ask(pass).then(function(s){if(s.tester){document.cookie="${TESTER_COOKIE}="+encodeURIComponent(pass)+"; path=/; samesite=lax"+(location.protocol==="https:"?"; secure":"");location.replace(location.href)}else{$("w").textContent=${JSON.stringify(NOTICE.testerWrong)};$("w").hidden=false}}).catch(function(){$("w").textContent=${JSON.stringify(NOTICE.testerNoAnswer)};$("w").hidden=false})};
})()</script></body></html>`;
}

export const NOTICE_PAGE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": `${FRAME_ANCESTORS}; base-uri 'self'`,
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=31536000",
};
