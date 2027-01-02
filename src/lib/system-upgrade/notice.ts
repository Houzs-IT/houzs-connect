// What people read while Connect is closed. The cover over an open page
// (components/shell/SystemUpgrade.tsx) and the page served to somebody who opens Connect
// during maintenance use the same words and the same styles. English only, like the same notice in
// Houzs ERP and on the 2990 tablets; the words are the same there.

import { FRAME_ANCESTORS } from "../frame-ancestors";
import { LOGO } from "./logo";
import type { Dates } from "./state";

export const UPGRADE_HEADER = "x-system-upgrade";
export const UPGRADE_STATUS_PATH = "/api/system-upgrade";
export const TESTER_COOKIE = "hz_tester";
export const TESTER_HEADER = "x-tester-pass";

/** Said in every refusal, and as the message of a refused press. */
export const REFUSED_WORDS =
  "The system is under maintenance. This press was not accepted. If you already pressed Save before this message, check the list first.";

export const NOTICE = {
  system: "Houzs Connect",
  title: "Under maintenance",
  back: "Back around",
  late: "It is taking a little longer than expected.",
  text: "This page opens by itself when it is ready. No need to refresh.",
  typed: "What you typed is still here. Please keep this page open.",
  refused: "Your last press was not accepted. When the system opens, check the list before you press again.",
  planned: (when: string) => `Maintenance on ${when}.`,
  plannedText: "The system cannot be used then. Please finish your work before it starts.",
  cancelled: (day: string) => `Maintenance on ${day} is cancelled.`,
  cancelledText: "You can work as usual.",
  ok: "OK",
  soon: "Save your work now.",
  soonText: (time: string) => `Maintenance starts at ${time}.`,
  reopened: "The system is open again. Please save your work.",
  tester: "Tester",
  testerCode: "Tester code",
  testerGo: "Enter",
  testerWrong: "This code does not work for this maintenance.",
  testerNoAnswer: "No answer. Please try again.",
  testing: "Testing during maintenance. Changes are real.",
} as const;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Malaysia has one clock, 8 hours ahead all year. */
const malaysia = (at: number) => new Date(at + 8 * 3_600_000);

/** "Sat 9 Jan" */
export function noticeDay(at: number): string {
  const d = malaysia(at);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
/** "10:00 pm" */
export function noticeClock(at: number): string {
  const d = malaysia(at);
  return `${d.getUTCHours() % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${d.getUTCHours() < 12 ? "am" : "pm"}`;
}
/** The time, with the day in front of it when that is not today. */
export const noticeTime = (at: number, now: number): string => (noticeDay(at) === noticeDay(now) ? noticeClock(at) : `${noticeDay(at)}, ${noticeClock(at)}`);
/** "Sat 9 Jan, 10:00 pm to 1:00 am"; the day of the end too when it is not the same night. */
export function noticeSpan({ startsAt, expectedEndAt }: Dates): string {
  const from = Date.parse(startsAt);
  const to = expectedEndAt ? Date.parse(expectedEndAt) : NaN;
  if (!(to > from)) return `${noticeDay(from)}, from ${noticeClock(from)}`;
  const start = `${noticeDay(from)}, ${noticeClock(from)}`;
  return `${start} to ${to - from < 86_400_000 ? noticeClock(to) : `${noticeDay(to)}, ${noticeClock(to)}`}`;
}

/** The big line of the cover: when Connect should be back, or that it takes longer. */
export function backAround(expectedEndAt: string | null, now: number): { day: string | null; clock: string } | "late" | null {
  const at = expectedEndAt ? Date.parse(expectedEndAt) : NaN;
  if (Number.isNaN(at)) return null;
  if (at < now) return "late";
  return { day: noticeDay(at) === noticeDay(now) ? null : noticeDay(at), clock: noticeClock(at) };
}

// One look by day and by night, the same in every system.
export const NOTICE_CSS = `
.hzu{box-sizing:border-box;position:fixed;inset:0;z-index:2147483647;width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:32px;background:#13201c;color:#e7eae4;color-scheme:dark;
padding:calc(env(safe-area-inset-top) + 28px) calc(env(safe-area-inset-right) + 24px) calc(env(safe-area-inset-bottom) + 20px) calc(env(safe-area-inset-left) + 24px);
font-family:var(--font-sans,"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif);font-size:18px;line-height:1.55;text-align:left}
.hzu::backdrop{background:#13201c}
.hzu *{box-sizing:border-box}
.hzu-name{display:flex;align-items:center;gap:12px;font-size:17px;font-weight:600}
.hzu-name img{flex:none;width:44px;height:44px;border-radius:10px}
.hzu-main{width:100%;max-width:620px;margin:auto;display:flex;flex-direction:column;gap:26px;overflow-wrap:anywhere}
.hzu h1{margin:0;font-size:clamp(28px,8vw,40px);line-height:1.2;font-weight:700;color:#fff;outline:none}
.hzu p{margin:0}
.hzu-back{border:solid #40504a;border-width:1px 0;padding:18px 0;font-size:17px;color:#c4ccc1}
.hzu-back b{display:block;font-size:22px;line-height:1.35;font-weight:600;color:#d8a85a}
.hzu-back strong{display:block;font-size:52px;line-height:1.15;font-weight:600;color:#d8a85a}
.hzu-strong{color:#fff;font-weight:600}
.hzu-refused{border-left:4px solid #e39a6a;padding-left:14px;color:#fff;font-weight:600}
.hzu-note{white-space:pre-line}
.hzu button{font:inherit;cursor:pointer}
.hzu-link{display:block;min-height:44px;padding:0;border:0;background:none;color:#b4bdb2;font-size:16px!important;text-decoration:underline;text-underline-offset:3px}
.hzu form{max-width:360px;margin:8px 0 0}
.hzu label{display:block;font-size:15px;color:#c4ccc1}
.hzu input{display:block;width:100%;height:44px;margin-top:4px;padding:0 12px;border:1px solid #6d7c75;border-radius:8px;background:#0d1714;color:#fff;font:inherit;font-size:16px}
.hzu form button{width:100%;height:44px;margin-top:10px;border:0;border-radius:8px;background:#e7eae4;color:#13201c;font-size:16px;font-weight:600}
.hzu form button:disabled{opacity:.6}
.hzu-wrong{color:#f3b08a;font-size:15px;margin:8px 0 0!important}
.hzu :focus-visible{outline:2px solid #d8a85a;outline-offset:3px}
.hzu h1:focus-visible{outline:none}
`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The whole page for somebody who opens Connect while it is closed. It reloads itself when Connect opens. */
export function noticePage(opts: { expectedEndAt: string | null; note: string }): string {
  const back = backAround(opts.expectedEndAt, Date.now());
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#13201c"><title>${NOTICE.title}</title><link rel="icon" href="/favicon.svg"><style>body{margin:0;background:#13201c}${NOTICE_CSS}</style></head>
<body><div class="hzu"><div class="hzu-name"><img src="${LOGO}" alt="">${NOTICE.system}</div><main class="hzu-main"><h1>${NOTICE.title}</h1>
${back === "late" ? `<p class="hzu-back">${NOTICE.late}</p>` : back ? `<div class="hzu-back">${NOTICE.back}${back.day ? `<b>${back.day}</b>` : ""}<strong>${back.clock}</strong></div>` : ""}
${opts.note ? `<p class="hzu-note">${esc(opts.note)}</p>` : ""}
<p>${NOTICE.text}</p>
</main><div><button class="hzu-link" id="t" type="button" aria-expanded="false" aria-controls="f">${NOTICE.tester}</button>
<form id="f" hidden><label>${NOTICE.testerCode}<input id="c" type="password" autocomplete="off" autocapitalize="none" spellcheck="false"></label><p class="hzu-wrong" id="w" role="alert" hidden></p><button>${NOTICE.testerGo}</button></form>
</div></div>
<script>(function(){
var $=function(i){return document.getElementById(i)},path=${JSON.stringify(UPGRADE_STATUS_PATH)},end=${JSON.stringify(opts.expectedEndAt)},late=${back === "late"};
function ask(pass){return fetch(path,{cache:"no-store",headers:pass?{${JSON.stringify(TESTER_HEADER)}:pass}:{}}).then(function(r){if(!r.ok)throw 0;return r.json()})}
function look(){if(!document.hidden)ask().then(function(s){if(s.state!=="closed"||s.tester||($("f").hidden&&(s.expectedEndAt!==end||(!late&&end&&Date.parse(s.now)>Date.parse(end)))))location.replace(location.href)}).catch(function(){})}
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
