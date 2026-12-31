import { Fragment } from "react";
import { clockTime, mediaCaption, stamp } from "@/lib/format";
import { IconAlert, IconCheck } from "@/components/icons";
import { isLive } from "@/lib/whatsapp/cloud-api";
import { getDict, getLang } from "@/lib/i18n/server";
import { fmt } from "@/lib/i18n/dict";
import { demoTap } from "@/app/actions";
import { ChatMedia } from "./ChatMedia";
import { ThreadScroll } from "./ThreadScroll";
import { ReplyButton } from "./ReplyButton";
import { PendingSends } from "./PendingSends";
import { placeReactions } from "@/lib/whatsapp/reactions";
import { Linkified } from "@/components/Linkified";
import { ReportMenu } from "@/components/ReportMenu";

/**
 * Which day a message belongs to, in Malaysian time.
 *
 * The Worker's clock is UTC, so between 00:00 and 08:00 local the UTC calendar
 * day is still yesterday's — grouping on it would draw the "Today" separator in
 * the middle of last night's conversation. en-CA renders YYYY-MM-DD, which
 * compares as a plain string.
 */
const TZ = "Asia/Kuala_Lumpur";

function dayKey(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-CA", { timeZone: TZ });
}

function dayLabel(d: Date | string, today: string, yesterday: string, locale: string): string {
  const key = dayKey(d);
  const now = Date.now();
  if (key === dayKey(new Date(now))) return today;
  // Malaysia has no DST, so a day back is exactly 24 hours back.
  if (key === dayKey(new Date(now - 86_400_000))) return yesterday;
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString(locale, {
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: TZ,
  }).replace("Sept", "Sep");
}

function DaySeparator({ label }: { label: string }) {
  return (
    <div className="my-1 flex items-center gap-3">
      <span className="h-px flex-1 bg-[var(--color-border)]" />
      <span className="rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--color-muted)]">
        {label}
      </span>
      <span className="h-px flex-1 bg-[var(--color-border)]" />
    </div>
  );
}

/**
 * What Meta says happened to an outbound message — the tick every WhatsApp user
 * already reads without being taught. A FAILED send must never look like a
 * delivered one.
 */
function DeliveryState({ status }: { status: string }) {
  if (status === "FAILED") {
    return (
      <span title="WhatsApp refused this message — it never reached the customer." className="font-semibold text-[var(--color-danger)]">
        failed
      </span>
    );
  }
  if (status === "READ" || status === "DELIVERED") {
    return (
      <span
        title={status === "READ" ? "Read by the customer" : "Delivered to the customer's phone"}
        className={`flex ${status === "READ" ? "text-[var(--color-accent)]" : ""}`}
      >
        <IconCheck width={12} height={12} />
        <IconCheck width={12} height={12} className="-ml-[7px]" />
      </span>
    );
  }
  if (status === "QUEUED") {
    return <span title="Waiting to be sent">·</span>;
  }
  return (
    <span title="Sent to WhatsApp" className="flex">
      <IconCheck width={12} height={12} />
    </span>
  );
}

type Msg = {
  kind: "message";
  id: string;
  direction: string;
  type: string;
  body: string | null;
  isBot: boolean;
  status: string;
  interactivePayload: unknown;
  /** Meta's id — what a reply quotes. Null until Meta accepts the send. */
  waMessageId?: string | null;
  createdAt: Date | string;
  /** Who sent it, for outbound only — a member's name, or "Bot". */
  senderName?: string | null;
};

/** An internal note: written in the composer's "Private note" tab, never sent. */
type Note = {
  kind: "note";
  id: string;
  body: string;
  author: string | null;
  createdAt: Date | string;
};

/** A flow milestone from automation_run — see lib/automation/progress.ts. */
type FlowEvent = {
  kind: "event";
  id: string;
  event: "started" | "waiting_button" | "waiting_text" | "waiting_delay" | "completed" | "failed" | "paused" | "date_tap" | "stale_tap" | "sync_failed";
  name: string;
  /** date_tap / stale_tap: the button tapped and the date its message proposed. */
  button?: string;
  date?: string;
  /** sync_failed: the answer was for the ERP, not another system. */
  erp?: boolean;
  createdAt: Date | string;
};

export type ThreadItem = Msg | Note | FlowEvent;

type Buttons = { kind?: string; buttons?: { id: string; label: string }[]; replyTo?: string };

const MEDIA_TYPES = ["IMAGE", "DOCUMENT", "AUDIO", "VIDEO"];

/**
 * The fields of a WhatsApp Flow (form) submission, else null. The webhook stores
 * them as { kind: "flow_reply", fields } (api/webhooks/whatsapp/route.ts); the
 * message body is only the "[form submitted]" placeholder, so the bubble shows
 * these instead.
 */
function flowReplyFields(payload: unknown): Record<string, string> | null {
  const p = payload as { kind?: string; fields?: Record<string, string> } | null;
  return p && p.kind === "flow_reply" && p.fields && Object.keys(p.fields).length > 0 ? p.fields : null;
}

/** A form field key as a label: "amended_delivery_date" -> "Amended delivery date". */
function prettyFieldKey(key: string): string {
  const spaced = key.replace(/[_-]+/g, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : key;
}

export async function Thread({
  items: all,
  conversationId,
  contactName,
}: {
  items: ThreadItem[];
  conversationId: string;
  /** Who an inbound quote is from — the header of a quoted customer message. */
  contactName: string;
}) {
  // Server component, so this reads the Worker's env directly — no prop drilling
  // and no way for the client to disagree with it.
  const live = isLive();
  const t = await getDict();
  const s = t.service;
  const locale = (await getLang()) === "zh" ? "zh-CN" : "en-GB";

  const { items, on: reactions } = placeReactions(all);

  // ThreadScroll pins the box to the newest item: it changes when a message,
  // note or flow event is added, so a 5 s LiveRefresh with nothing new leaves
  // the scroll alone.
  const last = items[items.length - 1];
  const latestKey = `${items.length}:${last ? `${last.kind}-${last.id}` : ""}`;

  const byWaId = new Map<string, Msg>();
  for (const it of items) if (it.kind === "message" && it.waMessageId) byWaId.set(it.waMessageId, it);
  // One line of what a message says, for the quote and the composer's reply bar.
  const preview = (q: Msg) =>
    (MEDIA_TYPES.includes(q.type) ? mediaCaption(q.body) : q.body)?.trim() ||
    (q.type === "IMAGE" || q.type === "VIDEO" ? s.mediaPhoto : s.mediaFile);

  return (
    <ThreadScroll
      conversationId={conversationId}
      latestKey={latestKey}
      className="scroll-thin flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-5 md:px-6"
    >
      {items.map((m, i) => {
        const prev = i > 0 ? items[i - 1] : null;
        const newDay = !prev || dayKey(prev.createdAt) !== dayKey(m.createdAt);
        const sep = newDay && <DaySeparator label={dayLabel(m.createdAt, s.today, s.yesterday, locale)} />;

        if (m.kind === "event") {
          const text = {
            started: fmt(s.evStarted, { name: m.name }),
            waiting_button: s.evWaitButton,
            waiting_text: s.evWaitText,
            waiting_delay: s.evWaitDelay,
            completed: fmt(s.evCompleted, { name: m.name }),
            failed: fmt(s.evFailed, { name: m.name }),
            paused: fmt(s.evPaused, { name: m.name }),
            date_tap: fmt(s.evDateTap, { button: m.button ?? "", date: m.date ?? "" }),
            stale_tap: m.date
              ? fmt(s.evStaleTapDate, { button: m.button ?? "", date: m.date })
              : fmt(s.evStaleTap, { button: m.button ?? "" }),
            sync_failed: fmt(m.erp ? s.evSyncFailedErp : s.evSyncFailed, { name: m.name }),
          }[m.event];
          // Not a milestone but a problem somebody must put right: red, and the
          // whole sentence on as many lines as it needs, never cut short.
          if (m.event === "sync_failed") {
            return (
              <Fragment key={`e-${m.id}`}>
                {sep}
                <div className="flex justify-center">
                  <span className="flex max-w-full items-start gap-1.5 rounded-[12px] bg-[var(--color-danger-soft)] px-3 py-1 text-[11px] text-[var(--color-danger)]">
                    <IconAlert width={12} height={12} aria-hidden className="mt-[2px] shrink-0" />
                    <span className="min-w-0">{text}</span>
                    <span className="shrink-0" title={stamp(m.createdAt)}>
                      {clockTime(m.createdAt)}
                    </span>
                  </span>
                </div>
              </Fragment>
            );
          }
          return (
            <Fragment key={`e-${m.id}`}>
              {sep}
              <div className="flex justify-center">
                <span className="flex max-w-full items-center gap-1.5 rounded-full bg-[var(--color-surface-dim)] px-3 py-1 text-[11px] text-[var(--color-muted)]">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--color-accent)" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
                    <rect x="3" y="4" width="6" height="5" rx="1.5" />
                    <rect x="15" y="15" width="6" height="5" rx="1.5" />
                    <rect x="15" y="4" width="6" height="5" rx="1.5" />
                    <path d="M6 9v3a2 2 0 0 0 2 2h7M18 9v6" />
                  </svg>
                  <span className="truncate" title={text}>{text}</span>
                  <span className="shrink-0 text-[var(--color-faint)]" title={stamp(m.createdAt)}>
                    {clockTime(m.createdAt)}
                  </span>
                </span>
              </div>
            </Fragment>
          );
        }

        if (m.kind === "note") {
          return (
            <Fragment key={`n-${m.id}`}>
              {sep}
              <div className="flex justify-center">
                <div className="w-full max-w-[72%] rounded-[12px] border border-[rgba(110,77,18,0.3)] bg-[var(--color-warning-soft)] px-3.5 py-2.5 text-[13px] leading-[1.55] text-[var(--color-ink)]">
                  <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--color-warning)]">
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="11" width="18" height="11" rx="2" />
                      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                    </svg>
                    {s.noteBadge}
                    {m.author && <span className="font-medium normal-case tracking-normal">· {m.author}</span>}
                    <span className="ml-auto font-normal normal-case tracking-normal text-[var(--color-faint)]" title={stamp(m.createdAt)}>
                      {clockTime(m.createdAt)}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap break-words"><Linkified text={m.body} /></p>
                </div>
              </div>
            </Fragment>
          );
        }

        const out = m.direction === "OUT";
        const payload = (m.interactivePayload as Buttons | null) ?? null;
        const buttons = payload?.buttons ?? [];
        // A customer's tap on a date opener: which date it was about, and whether
        // it was on a message a newer one had replaced (engine.ts stampTapDate).
        const tapRaw = !out ? (m.interactivePayload as { proposedDate?: unknown; stale?: unknown } | null) : null;
        const tapMark =
          tapRaw && (typeof tapRaw.proposedDate === "string" || tapRaw.stale === true)
            ? { proposedDate: typeof tapRaw.proposedDate === "string" ? tapRaw.proposedDate : null, stale: tapRaw.stale === true }
            : null;
        // A WhatsApp Flow submission: show what the customer actually filled in
        // rather than the "[form submitted]" placeholder the body carries.
        const flowFields = flowReplyFields(m.interactivePayload);
        // A picture or file: the inbound webhook stores { mediaId, mimeType },
        // an attachment we sent stores { kind: "media", mediaId, fileName }.
        const media = (m.type === "IMAGE" || m.type === "DOCUMENT" || m.type === "AUDIO" || m.type === "VIDEO") && typeof (payload as { mediaId?: unknown } | null)?.mediaId === "string"
          ? {
              kind: m.type as "IMAGE" | "DOCUMENT" | "AUDIO" | "VIDEO",
              fileName: ((payload as { fileName?: unknown }).fileName as string | undefined) ?? null,
            }
          : null;
        // The body of a media message is its caption plus a placeholder
        // ("[attachment]" in, "[image] name.jpg" out) — show the caption only.
        // A form submission renders its fields below instead of the placeholder.
        const text = flowFields ? null : media ? mediaCaption(m.body) : m.body;
        // A quote the page did not load (older than the thread window) still
        // says it is a reply, just without the text.
        const quotedId = payload?.replyTo;
        const quoted = quotedId ? byWaId.get(quotedId) : undefined;
        const reaction = m.waMessageId ? reactions.get(m.waMessageId) : undefined;
        const replyable = !!m.waMessageId && m.status !== "FAILED";
        return (
          <Fragment key={m.id}>
            {sep}
            <div id={`msg-${m.id}`} className={`group flex items-start gap-1 ${out ? "justify-end" : "justify-start"}`}>
              <div className={`flex max-w-[78%] flex-col md:max-w-[64%] ${out ? "items-end" : "items-start"}`}>
                <div
                  className={`px-[13px] pt-[9px] ${reaction ? "pb-4" : "pb-[9px]"} text-[13.5px] leading-[1.55] ${
                    out
                      ? "rounded-[14px_14px_4px_14px] bg-[var(--color-out)] text-[var(--color-accent-ink)] shadow-[0_0_0_1px_rgba(30,111,128,0.25),0_1px_2px_rgba(0,0,0,0.05)]"
                      : "rounded-[14px_14px_14px_4px] bg-[var(--color-in)] text-[var(--color-ink)] shadow-[0_0_0_1px_var(--color-border),0_1px_2px_rgba(0,0,0,0.05)]"
                  }`}
                >
                  {quotedId && (
                    <a
                      href={quoted ? `#msg-${quoted.id}` : undefined}
                      className={`mb-1.5 block min-w-[160px] rounded-[8px] border-l-[3px] border-[var(--color-accent)] px-2.5 py-1.5 text-[12px] leading-[1.45] ${
                        out ? "bg-[color-mix(in_srgb,var(--color-surface)_60%,transparent)]" : "bg-[var(--color-surface-dim)]"
                      }`}
                    >
                      <span className="block font-semibold text-[var(--color-accent-ink)]">
                        {quoted ? (quoted.direction === "OUT" ? s.you : contactName) : s.quoteMissing}
                      </span>
                      {quoted && <span className="line-clamp-2 whitespace-pre-wrap text-[var(--color-muted)]">{preview(quoted)}</span>}
                    </a>
                  )}
                  {media && (
                    <div className={text ? "mb-1.5" : ""}>
                      <ChatMedia
                        src={`/inbox/${conversationId}/media/${m.id}`}
                        kind={media.kind}
                        fileName={media.fileName}
                        labels={{ gone: s.mediaGone, open: s.mediaOpen, download: s.mediaDownload, noPreview: s.mediaNoPreview, close: s.mediaClose }}
                      />
                    </div>
                  )}
                  {flowFields && (
                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--color-accent-ink)]">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                          <path d="M14 2v6h6M9 13h6M9 17h3" />
                        </svg>
                        {s.formSubmitted}
                      </div>
                      <dl className="flex flex-col gap-1.5 rounded-[8px] bg-[color-mix(in_srgb,var(--color-surface-2)_75%,transparent)] px-2.5 py-2">
                        {Object.entries(flowFields).map(([k, v]) => (
                          <div key={k} className="flex flex-col gap-px">
                            <dt className="text-[10.5px] text-[var(--color-faint)]">{prettyFieldKey(k)}</dt>
                            <dd className="whitespace-pre-wrap text-[12.5px] font-medium text-[var(--color-ink)]">{v}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                  {text && <p className="whitespace-pre-wrap break-words"><Linkified text={text} /></p>}
                  {tapMark && (
                    <p className="mt-0.5 text-[11.5px] font-medium text-[var(--color-muted)]">
                      {tapMark.stale
                        ? tapMark.proposedDate
                          ? fmt(s.tapStaleDate, { date: tapMark.proposedDate })
                          : s.tapStale
                        : `📅 ${tapMark.proposedDate}`}
                    </p>
                  )}
                </div>

                {reaction && (
                  <span
                    role="img"
                    aria-label={`${contactName}: ${reaction.emoji}`}
                    title={`${contactName} · ${stamp(reaction.at)}`}
                    className="relative z-[1] -mt-3 mx-2 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] px-1.5 py-0.5 text-[18px] leading-none shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                  >
                    {reaction.emoji}
                  </span>
                )}

                {/* Quick-reply buttons. On DEMO these are tappable so one person
                    can drive both sides of a flow. On LIVE they belong to the
                    customer's phone — rendering them as buttons for the operator
                    invites a tap that fabricates a customer reply into a real
                    thread, so they become a flat preview of what was sent. */}
                {out && buttons.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
                    {buttons.map((b) =>
                      live ? (
                        <span
                          key={b.id}
                          title="The customer taps this on their phone."
                          className="rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--color-muted)]"
                        >
                          {b.label}
                        </span>
                      ) : (
                        <form key={b.id} action={demoTap}>
                          <input type="hidden" name="conversationId" value={conversationId} />
                          <input type="hidden" name="buttonId" value={b.id} />
                          <input type="hidden" name="buttonLabel" value={b.label} />
                          <button
                            type="submit"
                            className="rounded-[8px] border border-[rgba(30,111,128,0.4)] bg-[var(--color-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--color-accent-ink)] transition-colors hover:bg-[var(--color-accent-soft)]"
                          >
                            {b.label}
                          </button>
                        </form>
                      )
                    )}
                  </div>
                )}

                <div className="mt-1 flex items-center gap-[5px] px-1 text-[10.5px] text-[var(--color-faint)]">
                  {m.isBot ? (
                    <span className="flex items-center gap-[3px] font-semibold text-[var(--color-accent-ink)]">
                      <span className="h-[5px] w-[5px] rounded-full bg-[var(--color-accent)]" />
                      {s.bot}
                    </span>
                  ) : (
                    out && m.senderName && <span className="font-medium text-[var(--color-muted)]">{m.senderName}</span>
                  )}
                  <span title={stamp(m.createdAt)}>{clockTime(m.createdAt)}</span>
                  {out && <DeliveryState status={m.status} />}
                  {(m.interactivePayload as { ai?: unknown } | null)?.ai === true && (
                    <ReportMenu subject={{ kind: "ai", conversationId, messageId: m.id }} className="-my-2" />
                  )}
                </div>
              </div>
              {replyable && (
                <ReplyButton
                  label={s.reply}
                  out={out}
                  target={{ conversationId, waMessageId: m.waMessageId!, name: out ? s.you : contactName, text: preview(m) }}
                />
              )}
            </div>
          </Fragment>
        );
      })}
      {/* What the composer is sending right now (PendingSends.tsx). */}
      <PendingSends labels={{ sending: s.sending, note: s.noteBadge }} />
    </ThreadScroll>
  );
}
