// Turn a raw webhook payload into a sentence an operator can read.
//
// The log page dumped the whole JSON body, which is unreadable to anyone who is
// not debugging the integration — and the people who live in this screen are
// customer service, not engineers. The raw payload is still available behind a
// disclosure, because when something IS being debugged it is the only thing
// that helps.

import type { Lang } from "@/lib/i18n/dict";

type Say = (en: string, zh: string) => string;
const sayIn = (lang: Lang): Say => (en, zh) => (lang === "zh" ? zh : en);

export interface WebhookSummary {
  /** One sentence: who did what. */
  headline: string;
  /** Short supporting facts, shown as chips. */
  details: string[];
  /** Plain-language version of what we did with it. */
  outcome: string;
  /** Whether the outcome is good, worth noticing, or bad. */
  tone: "ok" | "warn" | "bad";
}

interface WaMessage {
  type?: string;
  text?: { body?: string };
  image?: { caption?: string };
  document?: { filename?: string };
  interactive?: {
    button_reply?: { title?: string };
    list_reply?: { title?: string };
  };
}

interface WaValue {
  contacts?: { profile?: { name?: string; username?: string }; wa_id?: string; user_id?: string }[];
  messages?: WaMessage[];
  statuses?: { status?: string; recipient_id?: string }[];
  metadata?: { display_phone_number?: string };
}

function describeMessage(m: WaMessage, say: Say): string {
  if (m.text?.body) return `“${m.text.body.slice(0, 120)}”`;
  const tapped = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
  if (tapped) return say(`tapped “${tapped}”`, `点了“${tapped}”`);
  if (m.type === "image") return m.image?.caption ? say(`sent a picture: “${m.image.caption}”`, `发了图片：“${m.image.caption}”`) : say("sent a picture", "发了图片");
  if (m.type === "document") return say("sent a file", "发了文件") + (m.document?.filename ? ` (${m.document.filename})` : "");
  if (m.type === "audio") return say("sent a voice note", "发了语音");
  if (m.type === "video") return say("sent a video", "发了视频");
  return say("sent a message", "发了消息");
}

/**
 * What a person has to look at: a WhatsApp delivery that broke off (lib/whatsapp/pick-up.ts) or was kept during
 * maintenance (lib/system-upgrade/put-back.ts), and a customer's answer the ERP did not take (lib/automation/answer-retry.ts).
 */
const FOR_PERSON: Record<string, string> = {
  "check:maybe-answered": "It stopped while the customer was being answered, so nothing was sent again. Open the chat and see whether they got an answer.",
  "check:not-answered": "It was saved late, so nothing was answered automatically. Open the chat and answer the customer.",
  "check:slip-not-read": "The message is in the chat, but the picture could not be put into Payments. If it is a payment slip, record it by hand.",
  "check:gave-up": "Connect tried several times and could not save it. Look for the customer in the inbox and write to them. Tell IT.",
  "check:too-old": "It broke off days ago and was never finished. Look for the customer in the inbox and check that they were answered.",
  "person:answered-again": "The customer answered again for some of these orders, so the older answer was not sent. Check every order in the ERP.",
  "person:asked-again": "The customer was asked about this order again before the ERP took the older answer, so it was not sent. Check in the chat and in the ERP which answer counts.",
  "person:no-answer": "The ERP could not be reached for a day. Enter the customer's answer in the ERP by hand.",
  "check:number-not-assigned": "Kept during maintenance, but this WhatsApp number does not belong to a company. Set it in Settings, Phone numbers, then write to the customer.",
  "check:call-maybe-done": "Kept during maintenance. It stopped in the middle, so nothing was sent again. Open the customer's chat and see whether the message is there.",
  "check:call-nothing-sent": "Kept during maintenance, but no message went out: this automation is not set up or not switched on. Send it by hand if the customer still needs it.",
  "check:call-too-late": "Kept during maintenance. A driver update that is no longer true was not sent to the customer. Call the customer if they still need to know.",
  "check:call-refused": "Kept during maintenance, but it could not be done. Look for the customer in the inbox and send the message by hand if they still need it.",
  "check:unreadable": "Kept during maintenance, but what WhatsApp sent could not be read. Tell IT.",
  "check:cannot-open": "Kept during maintenance, but it could not be opened again. Tell IT at once: a customer may be waiting.",
};

/** What our handler recorded it did — stored in eventType. */
function describeOutcome(eventType: string | null, processed: boolean, say: Say): Pick<WebhookSummary, "outcome" | "tone"> {
  // The signature verdict rides after "|sig:"; the outcome is what comes before.
  const t = (eventType ?? "").split("|sig:")[0];
  if (t === "rejected:signature-unconfigured") {
    return { outcome: say("Turned away: Connect cannot check that it came from Meta, so nothing was saved. Ask IT to set WHATSAPP_APP_SECRET.", "已拒收：系统无法核对它是否来自 Meta，所以什么都没保存。请叫 IT 设置 WHATSAPP_APP_SECRET。"), tone: "bad" };
  }
  if (t.startsWith("rejected:signature-")) {
    return {
      outcome: say("Turned away: it was not from WhatsApp. Nothing was saved.", "已拒收：这不是 WhatsApp 发来的。什么都没保存。"),
      tone: "bad",
    };
  }
  if (t.startsWith("handled:")) {
    if (t.includes("album-notice")) {
      return { outcome: say("Several photos were sent together. Each photo is saved as its own message.", "客户一次发了多张照片，每张照片会各自存成一条消息。"), tone: "ok" };
    }
    const n = t.match(/handled:(\d+)/)?.[1];
    if (t.includes("status-only")) {
      return { outcome: say("Message status updated.", "消息状态已更新。"), tone: "ok" };
    }
    return {
      outcome: n ? say(`Saved to the inbox (${n} message${n === "1" ? "" : "s"}).`, `已存进收件箱（${n} 条消息）。`) : say("Saved to the inbox.", "已存进收件箱。"),
      tone: "ok",
    };
  }
  if (t.startsWith("dropped:number-not-assigned")) {
    return {
      outcome:
        say("Not put in the inbox: this WhatsApp number does not belong to a company yet. Set it in Settings → Phone numbers. The message is kept here.", "没有进收件箱：这个 WhatsApp 号码还没有指定公司。请到 设置 → 电话号码 指定。消息保留在这里。"),
      tone: "bad",
    };
  }
  if (t === "failed:routing-table-unreadable") {
    return {
      outcome: say("Not put in the inbox: we could not find out which company owns the number, so WhatsApp was asked to send it again.", "没有进收件箱：暂时查不到号码属于哪家公司，已请 WhatsApp 再发一次。"),
      tone: "bad",
    };
  }
  if (t === "kept:done") return { outcome: "Kept during maintenance and done after the opening.", tone: "ok" };
  if (t === "kept:unknown-key") return { outcome: "Kept during maintenance, then thrown away: its API key is not valid.", tone: "warn" };
  const person = FOR_PERSON[t] ?? (t.startsWith("person:refused") ? "The ERP refused the customer's answer. Enter it in the ERP by hand." : null);
  if (person) return { outcome: processed ? `A colleague has dealt with it. ${person}` : person, tone: processed ? "ok" : "bad" };
  if (t.startsWith("numbers:")) {
    const ok = t.endsWith(":ok");
    return {
      outcome: ok ? say("Meta accepted it.", "Meta 已接受。") : say("Meta refused it. The reason is below.", "Meta 拒绝了，原因见下面。"),
      tone: ok ? "ok" : "bad",
    };
  }
  if (t === "dropped:no-channel-for-company") {
    return {
      outcome: say("Thrown away: this company has no WhatsApp number set up, so there was nowhere to put it.", "已丢弃：这家公司还没设置 WhatsApp 号码，没有地方可放。"),
      tone: "bad",
    };
  }
  if (t === "dropped:no-company") {
    return { outcome: say("Thrown away: no company is set up.", "已丢弃：还没有设置公司。"), tone: "bad" };
  }
  if (t === "ignored:no-entry") {
    return { outcome: say("Nothing to do: it held nothing we use.", "无需处理：里面没有要用的内容。"), tone: "warn" };
  }
  if (!processed) {
    return {
      outcome: say("Received, but it stopped before this was saved. Tell IT.", "已收到，但还没保存就中断了。请告诉 IT。"),
      tone: "bad",
    };
  }
  return { outcome: say("Done.", "已处理。"), tone: "ok" };
}

export function summarise(
  source: string,
  eventType: string | null,
  processed: boolean,
  payload: unknown,
  lang: Lang = "en"
): WebhookSummary {
  const say = sayIn(lang);
  let { outcome, tone } = describeOutcome(eventType, processed, say);

  if (source === "numbers") {
    // What an owner or admin did to a number on Settings → Phone numbers, and
    // what Meta answered. Kept so "I pressed Register and nothing happened" has
    // an answer that does not depend on a screenshot.
    const snap = (payload as { numbers?: { display?: string; name?: string | null; connection?: string | null }[] } | null)?.numbers;
    if (Array.isArray(snap)) {
      return {
        headline: say("Phone number status, as Meta reported it when the Phone numbers page was opened", "打开电话号码页面时，Meta 回报的号码状态"),
        details: snap.map((n) => `${n.display ?? "?"}${n.name ? ` ${n.name}` : ""}: ${n.connection ?? say("unknown", "未知")}`),
        outcome: say("Read from Meta.", "从 Meta 读取。"),
        tone: "ok",
      };
    }
    const p = (payload ?? {}) as {
      action?: string;
      number?: string;
      error?: string;
      statusAfter?: string;
      company?: string;
      /** Where a profile attempt ended: "read", "connect" (stopped before Meta) or "meta". */
      stage?: string;
      fields?: string[];
    };
    const ok = (eventType ?? "").endsWith(":ok");
    // A business-profile save stopped by Connect never reached Meta, and saying
    // "Meta refused it" there would send someone looking in the wrong place.
    const stopped =
      p.stage === "connect"
        ? ok
          ? { outcome: say("Nothing sent to Meta: no field had changed.", "没有发给 Meta：内容没有改动。"), tone: "ok" as const }
          : { outcome: say("Not sent to Meta: Connect stopped it. The reason is below.", "没有发给 Meta：系统拦下了，原因见下面。"), tone: "bad" as const }
        : p.stage === "read" && !ok
          ? { outcome: say("Meta did not return the current profile, so nothing was sent.", "Meta 没有返回目前的资料，所以什么都没发。"), tone: "bad" as const }
          : null;
    return {
      headline: say(`Phone number ${p.number ?? "unknown"}: ${(p.action ?? "change").replace(/[-_]/g, " ")}`, `电话号码 ${p.number ?? "未知"}：${(p.action ?? "改动").replace(/[-_]/g, " ")}`),
      details: [
        p.statusAfter ? say(`Meta now reports ${p.statusAfter}`, `Meta 现在回报 ${p.statusAfter}`) : "",
        p.company ? say(`company: ${p.company}`, `公司：${p.company}`) : "",
        Array.isArray(p.fields) && p.fields.length ? say(`fields: ${p.fields.join(", ")}`, `项目：${p.fields.join(", ")}`) : "",
        p.error ? `${p.stage === "connect" ? say("Reason", "原因") : say("Meta said", "Meta 说")}: ${p.error}` : "",
      ].filter(Boolean),
      outcome: stopped?.outcome ?? outcome,
      tone: stopped?.tone ?? tone,
    };
  }

  if (source === "screen") {
    // lib/screen-errors-store.ts: a count per hour, page and kind of error.
    const p = (payload ?? {}) as { kind?: string; path?: string; name?: string; n?: number };
    return {
      headline:
        p.kind === "server"
          ? say(`A page or request failed on the server: ${p.path ?? "?"}`, `服务器处理页面或请求时出错：${p.path ?? "?"}`)
          : say(`A staff screen showed an error: ${p.path ?? "?"}`, `员工的画面出错：${p.path ?? "?"}`),
      details: [p.name ?? "", say(`${p.n ?? 1} times in one hour`, `一小时内 ${p.n ?? 1} 次`)].filter(Boolean),
      outcome: say("Counted for IT.", "已记下给 IT。"),
      tone: "warn",
    };
  }

  if (source === "erp-answer") {
    // lib/automation/answer-retry.ts
    const p = (payload ?? {}) as { about?: { question?: string; refs?: string[] }; tries?: number; closedBy?: string };
    const t = eventType ?? "";
    const own: Pick<WebhookSummary, "outcome" | "tone"> | null =
      t === "waiting"
        ? { outcome: "The ERP has not taken it yet. Connect keeps trying.", tone: "warn" }
        : t === "sent"
          ? { outcome: "The ERP has it now.", tone: "ok" }
          : t === "superseded"
            ? { outcome: "Not needed any more: the customer answered again since.", tone: "ok" }
            : null;
    return {
      headline: `A customer's answer for order ${p.about?.refs?.join(", ") || "?"}`,
      details: [`tried ${p.tries ?? 1} times`, p.closedBy ? `closed by ${p.closedBy}` : ""].filter(Boolean),
      ...(own ?? { outcome, tone }),
    };
  }

  if (source === "erp-org" || source === "erp-directory") {
    // The daily copies of the staff lists (lib/sync/erp-org-run.ts, other-erp-run.ts).
    const result = (eventType ?? "").split(":")[1];
    return {
      headline: source === "erp-org" ? "Staff list copied from the Houzs ERP" : "Staff lists copied from Hookka and The Conts",
      details: [],
      ...(result === "blocked"
        ? { outcome: "Stopped for safety: too many people would have been switched off. Check the ERP's list.", tone: "bad" as const }
        : result === "error"
          ? { outcome: "It did not work. Connect tries again by itself.", tone: "bad" as const }
          : { outcome, tone }),
    };
  }

  const fromSystem = !!payload && typeof payload === "object" && "phone" in payload;
  if (fromSystem || (source !== "whatsapp" && source !== "whatsapp-check" && source !== "whatsapp-held")) {
    // ERP / driver webhooks carry a flat payload with a phone and attributes.
    const p = (payload ?? {}) as { phone?: string; name?: string; automation?: string; event?: string; template?: string };
    const who = p.name ? `${p.name} (${p.phone ?? say("no number", "没有号码")})` : (p.phone ?? say("a customer", "某位顾客"));
    const from = source === "driver" ? say("The driver app", "司机应用") : source.startsWith("whatsapp-") || source === "maintenance" ? say("Another system", "另一个系统") : source.toUpperCase();
    return {
      headline: p.event
        ? say(`Driver update for ${who}: ${p.event.toLowerCase().replace(/_/g, " ")}`, `${who} 的送货更新：${p.event.toLowerCase().replace(/_/g, " ")}`)
        : p.template
          ? `${from} asked to send the template ${p.template} to ${who}`
          : say(`${from} sent an order update for ${who}`, `${from} 发来 ${who} 的订单更新`),
      details: [p.automation ? say(`automation: ${p.automation}`, `自动化：${p.automation}`) : ""].filter(Boolean),
      outcome,
      tone,
    };
  }

  if (source === "whatsapp" && !processed && /^(message|status)?$|^failed:/.test((eventType ?? "").split("|sig:")[0]) && eventType !== "failed:routing-table-unreadable") {
    outcome = "Received, but not finished yet. Connect tries again by itself. Still here after 10 minutes: tell IT.";
    tone = "warn";
  }

  const value = (
    (payload as { entry?: { changes?: { value?: WaValue }[] }[] } | null)?.entry?.[0]?.changes?.[0]
      ?.value ?? {}
  ) as WaValue;

  const sigState = (eventType ?? "").split("|sig:")[1];
  const sigChip = !sigState ? "" : sigState === "valid" ? say("checked as from WhatsApp", "已核对来自 WhatsApp") : say("not checked as from WhatsApp", "未能核对来源");

  const person =
    value.contacts?.[0]?.profile?.name ??
    value.contacts?.[0]?.profile?.username ??
    value.contacts?.[0]?.wa_id ??
    say("A customer", "顾客");

  if (value.statuses?.length) {
    const s = value.statuses[0];
    return {
      headline: say(`WhatsApp says a message was ${s.status ?? "updated"}`, `WhatsApp 回报：消息${({ sent: "已发出", delivered: "已送到", read: "已读", failed: "发送失败" } as Record<string, string>)[s.status ?? ""] ?? "状态已更新"}`),
      details: [s.recipient_id ? say(`to ${s.recipient_id}`, `发给 ${s.recipient_id}`) : "", sigChip].filter(Boolean),
      outcome,
      tone,
    };
  }

  if (value.messages?.length) {
    const first = value.messages[0];
    const extra = value.messages.length > 1 ? say(` (+${value.messages.length - 1} more)`, `（还有 ${value.messages.length - 1} 条）`) : "";
    return {
      headline: `${person} ${describeMessage(first, say)}${extra}`,
      details: [
        value.metadata?.display_phone_number ? say(`to +${value.metadata.display_phone_number}`, `发到 +${value.metadata.display_phone_number}`) : "",
        value.contacts?.[0]?.wa_id ? say(`from +${value.contacts[0].wa_id}`, `来自 +${value.contacts[0].wa_id}`) : "",
        sigChip,
      ].filter(Boolean),
      outcome,
      tone,
    };
  }

  return { headline: say("WhatsApp sent an update", "WhatsApp 发来更新"), details: [], outcome, tone };
}
