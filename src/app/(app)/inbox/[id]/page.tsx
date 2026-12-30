import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { and, asc, desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { contactField, conversation, department, dripCampaign, member, note, payment, tag } from "@/db/schema";
import { MarkRead } from "@/components/inbox/MarkRead";
import { EscToClose } from "@/components/inbox/EscToClose";
import { Thread, type ThreadItem } from "@/components/inbox/Thread";
import { Composer } from "@/components/inbox/Composer";
import { PendingSendsProvider } from "@/components/inbox/PendingSends";
import { AiDrafts, type AiDraftView } from "@/components/inbox/AiDrafts";
import { approvalFileView, editable as draftEditable, listDrafts, mayApprove } from "@/lib/ai-drafts";
import { ContactPanel, type FirstReply } from "@/components/inbox/ContactPanel";
import { ChatActionsSheet } from "@/components/inbox/ChatActionsSheet";
import { ConversationMenu } from "@/components/inbox/ConversationMenu";
import { AssignButton, RemindButton, ResolveButton } from "@/components/inbox/HeaderActions";
import { myChatReminder } from "@/lib/chat-reminder";
import { MenuWithoutPanel, PanelGate, PanelToggle } from "@/components/inbox/PanelToggle";
import { ContactNameToggle, FactsButton } from "@/components/inbox/ContactNameToggle";
import { DemoReplyBar } from "@/components/inbox/DemoReplyBar";
import { WindowTimer } from "@/components/inbox/WindowTimer";
import { getCurrentMember } from "@/lib/current-member";
import { isReviewCompany, isReviewEmail, shownPerson, reviewMaySee } from "@/lib/store-review";
import { shownAttrs } from "@/lib/review-standins";
import { chatIsOfCompany } from "@/lib/file-access";
import { mayReadChat } from "@/lib/chat-read";
import { can } from "@/lib/permissions";
import { viewerReadOnly } from "@/lib/inbox-guard";
import { photoSrcs } from "@/lib/member-photo";
import { PersonAvatar } from "@/components/PersonAvatar";
import { ensureConversationMemberTable } from "@/db/ensure-conversation-member";
import { ensureDripTables } from "@/db/ensure-drip";
import { isLive } from "@/lib/whatsapp/cloud-api";
import { displayName, formatPhone, initials, stamp, tint, waIdentifier } from "@/lib/format";
import { getInboxScopes, scopeChannels, scopeLabel } from "@/lib/inbox-group";
import { bypassReadCache } from "@/db/fresh";
import { getDict } from "@/lib/i18n/server";
import { SLA_MINUTES } from "@/lib/sla";
import { getAutomationEvents, getAutomationProgress } from "@/lib/automation/progress";
import { DELIVERY_DATE_HISTORY_KEY, parseDeliveryDateHistory } from "@/lib/automation/delivery-history";
import { BUILT_IN_FIELDS, interpolate } from "@/lib/automation/vars";
import { tagCompanyId } from "@/lib/tag-scope";
import { isAutoReply } from "@/lib/waiting";
import { reviewDrafts } from "@/lib/review-examples";

/**
 * How much of the thread is rendered. WhatsApp threads with a customer run for
 * months; loading every message meant the page got slower for exactly the
 * customers the team talks to most. The tail is what operators read, so take
 * the newest N and put them back in reading order.
 */
const THREAD_LIMIT = 200;

export default async function ConversationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const me = await getCurrentMember();
  if (!me) notFound();
  const db = getDb();

  // The watchers are read as part of the conversation's own query below, so on a
  // deploy that lands before `pnpm db:migrate` a missing conversation_member
  // table would 500 the whole thread, not just its panel section. Swallowing the
  // error is deliberate: if the table already exists, a transient DDL failure
  // must not take the page down, and if it genuinely does not exist the query
  // right after this fails with Postgres's own message.
  await ensureConversationMemberTable(db).catch(() => {});

  const convo = await db.query.conversation.findFirst({
    // Fresh (db/fresh.ts): this page re-renders every few seconds to show a
    // customer's new message; a cached thread would hide it for a minute.
    where: and(eq(conversation.id, id), bypassReadCache()),
    with: {
      contact: true,
      // The number the customer wrote to — shown in the header so an agent in a
      // unified inbox knows which line (and which brand) they are answering on.
      channel: { columns: { phone: true, companyId: true } },
      assignedAgent: true,
      assignedDepartment: true,
      tagLinks: { with: { tag: true } },
      memberLinks: true,
      messages: {
        orderBy: (m, { desc }) => desc(m.createdAt),
        limit: THREAD_LIMIT,
      },
    },
  });
  // A conversation id is guessable and the list page's visibility filter does
  // not protect this route — without the company check any signed-in member
  // could read another tenant's thread, phone number and order attributes.
  if (!convo) notFound();
  const scopes = await getInboxScopes();
  if (!reviewMaySee(me, convo.assignedAgentId)) convo.assignedAgent = null;
  if (!chatIsOfCompany(me, convo.contact.companyId)) {
    // Another company of this person's unified inbox (a bookmarked link, or the
    // rail of the company they just left): switch into it, then come back here.
    // Anything else is another tenant's thread and stays a 404.
    if (scopes.some((sc) => sc.companyId === convo.contact.companyId)) redirect(`/inbox/open/${convo.id}`);
    notFound();
  }
  // The same people who see it in Service, plus those it was shared with (lib/chat-read.ts).
  if (!(await mayReadChat(db, me, convo.id))) {
    const words = (await getDict()).service;
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center" data-testid="chat-not-yours">
        <p className="max-w-[360px] text-[13px] text-[var(--color-muted)]">{words.notYourChat}</p>
        <Link href="/inbox" className="text-[13px] font-semibold underline">
          {words.back}
        </Link>
      </div>
    );
  }
  // "HOUZS · 011-6155 6133" when the inbox spans companies; just the number when
  // the company alone has several (8822 delivery, 6133 after-sales service); nothing when
  // there is only one number and the chip would say nothing new.
  // The Roles page's switches decide which controls show; the server actions
  // refuse the write anyway (lib/inbox-guard.ts).
  const [canReply, canAssign] = await Promise.all([can(me, "reply"), can(me, "assign")]);
  const readOnly = viewerReadOnly(me.role, { reply: canReply, assign: canAssign });
  // The store review demo chats are kept open for years, so a countdown there
  // would read as tens of thousands of hours: none is shown.
  const showWindow = !(await isReviewCompany(db, convo.channel.companyId));
  const ownScope = scopes.find((sc) => sc.companyId === convo.channel.companyId);
  const lineCount = (await scopeChannels(db, scopes)).length;
  const origin =
    scopes.length > 1 && ownScope
      ? `${scopeLabel(ownScope)} · ${formatPhone(convo.channel.phone)}`
      : lineCount > 1
        ? formatPhone(convo.channel.phone)
        : null;

  // Live drips the agent can enrol this contact into, for the conversation menu.
  await ensureDripTables(db).catch(() => {});
  const liveDrips = await db.query.dripCampaign
    .findMany({
      where: and(eq(dripCampaign.companyId, me.companyId), eq(dripCampaign.status, "live")),
      columns: { id: true, name: true },
      orderBy: asc(dripCampaign.name),
    })
    .catch(() => [] as { id: string; name: string }[]);

  // Replies the AI connector drafted for this chat: shown until a person decides
  // (owner rule: an AI reply is sent only after approval here). A failure to read
  // them must not take the thread down: the thread says it could not check.
  // The store review account: an invented one, and the connector's table is not read.
  const demo = isReviewEmail(me.email);
  const [drafts, canDecideDrafts] = await Promise.all([
    demo ? [] : listDrafts(db, convo.id).catch(() => null),
    demo || mayApprove(db, me, convo.id).catch(() => false),
  ]);
  const draftViews: AiDraftView[] | null = demo ? reviewDrafts(me, convo.id) : drafts && drafts.filter((d) => reviewMaySee(me, d.draftedById)).map((d) => ({
    id: d.id,
    status: d.status,
    text: d.sentText ?? d.preview,
    draftedBy: d.draftedByName,
    viaApp: d.viaApp,
    createdAt: d.createdAt.toISOString(),
    expiresAt: d.expiresAt.toISOString(),
    editable: draftEditable(d.actionId),
    decidedBy: d.decidedByName,
    note: d.note,
    file: approvalFileView(d),
  }));

  // My own "Remind me" on this chat; a failure to read it must not take the thread down.
  const remindAt = await myChatReminder(db, me.id, convo.id).catch(() => null);

  // Newest-first off the index, oldest-first on screen.
  const messages = convo.messages.slice().reverse();

  const [fields, members, departments, tags, notes, payments] = await Promise.all([
    db.query.contactField.findMany({
      where: eq(contactField.companyId, convo.contact.companyId),
      orderBy: asc(contactField.createdAt),
    }),
    // Assignment pickers must not offer another company's staff.
    // Only id and name are read below (memberNames, the pickers); the other
    // columns were fetched on every re-render of this page.
    db.query.member.findMany({
      columns: { id: true, name: true },
      where: and(eq(member.companyId, me.companyId), shownPerson(member, me.companyId)),
      orderBy: asc(member.name),
    }),
    db.query.department.findMany({
      where: eq(department.companyId, me.companyId),
      orderBy: asc(department.name),
    }),
    tagCompanyId(db, convo.contact.companyId).then((tagCo) => db.query.tag.findMany({ where: eq(tag.companyId, tagCo) })),
    // Private notes written in the composer. They were stored and never shown;
    // the thread now interleaves them with the messages.
    db.query.note.findMany({
      where: eq(note.conversationId, convo.id),
      orderBy: desc(note.createdAt),
      limit: THREAD_LIMIT,
    }),
    // Payment slips this customer sent in chat (any conversation), newest first.
    db.query.payment.findMany({
      where: eq(payment.contactId, convo.contact.id),
      orderBy: desc(payment.createdAt),
      limit: 10,
    }),
  ]);

  const name = displayName(convo.contact.name, convo.contact.phone);
  const contactAttrs = (await shownAttrs())(convo.contact.attributes);

  // Every delivery/service date proposed in this conversation, for the panel.
  // Prefer the durable record on the contact (delivery_date_history, written by
  // the ERP webhook + the engine's setContactAttr); fall back to deriving it from
  // the ERP's current date + the form-submission messages for conversations that
  // predate the record.
  const storedDates = parseDeliveryDateHistory(
    (convo.contact.attributes as Record<string, unknown> | null)?.[DELIVERY_DATE_HISTORY_KEY]
  );
  let proposedDates: { date: string; at: string; source: "erp" | "customer" }[];
  if (storedDates.length > 0) {
    proposedDates = storedDates.map((e) => ({
      date: e.date,
      at: e.at ? stamp(new Date(e.at)) : "",
      source: e.source === "erp" ? "erp" : "customer",
    }));
  } else {
    proposedDates = [];
    if (contactAttrs.delivery_date_1) {
      proposedDates.push({ date: contactAttrs.delivery_date_1, at: "", source: "erp" });
    }
    for (const m of messages) {
      const p = m.interactivePayload as { kind?: string; fields?: Record<string, string> } | null;
      if (p?.kind === "flow_reply" && p.fields) {
        const d = p.fields.amended_delivery_date ?? p.fields.delivery_date;
        if (d) proposedDates.push({ date: d, at: stamp(m.createdAt), source: "customer" });
      }
    }
  }

  // Variables the composer offers when sending a template manually: the built-ins
  // plus this contact's populated fields, each resolved to this contact's value —
  // so the operator picks a variable (as in the template editor) and the live
  // preview shows what the customer will read. interpolate() returns "{key}" for
  // an empty field, so those are dropped and only variables that resolve are kept.
  const varCtx = {
    full_name: name,
    phone: convo.contact.phone,
    email: convo.contact.email,
    source: convo.contact.source,
    sourceId: convo.contact.sourceId,
    sourceUrl: convo.contact.sourceUrl,
    attributes: contactAttrs,
  };
  const templateVars = [...BUILT_IN_FIELDS, ...fields.map((f) => ({ key: f.key, name: f.name }))]
    .map((f) => ({ key: f.key, label: f.name, value: interpolate(`{${f.key}}`, varCtx) }))
    .filter((tv) => tv.value.trim() !== "" && !tv.value.startsWith("{"));

  // Who sent each outbound message. `members` is already the company's full
  // roster for the assignment picker, so attribution costs no extra query — and
  // it still resolves staff who have since been deactivated, because the org
  // sync marks them inactive rather than deleting the row.
  const memberNames = new Map(members.map((m) => [m.id, m.name]));

  // Same roster, resolved the same way — the chat members are ids on the
  // conversation, and naming them costs nothing extra. A member row is never
  // hard-deleted (the org sync deactivates instead), so the fallback should
  // never show; it is there so one stale id cannot blank the panel.
  const chatMembers = convo.memberLinks
    .map((l) => ({
      id: l.memberId,
      name: memberNames.get(l.memberId) ?? "Unknown member",
      addedBy: l.addedByMemberId ? (memberNames.get(l.addedByMemberId) ?? null) : null,
      // stamp() is Date.now()-free, so this stays a pure render.
      addedAt: stamp(l.createdAt),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Flow milestones since the oldest message on screen, and the customer's
  // current flow for the panel — both read from automation_run.
  // The whole history is on screen when it fits, so flow starts before the
  // first message (the trigger) still show.
  const since = convo.messages.length < THREAD_LIMIT ? new Date(0) : (messages[0]?.createdAt ?? convo.createdAt);
  const [automationEvents, automation, memberPhotos] = await Promise.all([
    getAutomationEvents(convo.contact.id, since),
    getAutomationProgress(convo.contact.id),
    // Only the three faces the header shows.
    photoSrcs(chatMembers.slice(0, 3).map((m) => m.id)),
  ]);

  // A tap whose bubble already carries its date (engine.ts stampTapDate) needs
  // no separate line; taps from before bubbles were stamped keep theirs.
  const stampedTaps = messages.flatMap((m) => {
    const p = m.direction === "IN" ? (m.interactivePayload as { proposedDate?: unknown; stale?: unknown } | null) : null;
    return p && (typeof p.proposedDate === "string" || p.stale === true)
      ? [{ at: m.createdAt.getTime(), stale: p.stale === true }]
      : [];
  });
  const onBubble = (e: (typeof automationEvents)[number]) =>
    (e.kind === "date_tap" || e.kind === "stale_tap") &&
    stampedTaps.some((t) => t.stale === (e.kind === "stale_tap") && Math.abs(e.at.getTime() - t.at) < 120_000);

  const items: ThreadItem[] = [
    ...messages.map((m) => ({
      ...m,
      kind: "message" as const,
      senderName: m.isBot
        ? "Bot"
        : m.sentByMemberId
          ? (memberNames.get(m.sentByMemberId) ?? null)
          : null,
    })),
    ...notes.map((n) => ({
      kind: "note" as const,
      id: n.id,
      body: n.body,
      author: memberNames.get(n.memberId) ?? null,
      createdAt: n.createdAt,
    })),
    ...automationEvents.filter((e) => !onBubble(e)).map((e) => ({
      kind: "event" as const,
      id: e.id,
      event: e.kind,
      name: e.name,
      button: e.button,
      date: e.date,
      erp: e.erp,
      createdAt: e.at,
    })),
  ].sort((x, y) => new Date(x.createdAt).getTime() - new Date(y.createdAt).getTime());

  // First reply: from the customer's first message in the loaded thread to the first
  // answer after it, a flow's or a person's. An automatic welcome is not one
  // (lib/waiting.ts): it would say "3s, On time" beside a chat that is Overdue.
  const firstIn = messages.find((m) => m.direction === "IN");
  const firstOut = firstIn
    ? messages.find((m) => m.direction === "OUT" && m.createdAt > firstIn.createdAt && !isAutoReply(m.interactivePayload))
    : undefined;
  const firstReply: FirstReply =
    firstIn && firstOut
      ? (() => {
          const seconds = Math.round((firstOut.createdAt.getTime() - firstIn.createdAt.getTime()) / 1000);
          return { seconds, onTime: seconds <= SLA_MINUTES * 60 };
        })()
      : null;

  const t = await getDict();
  const s = t.service;
  const ident = waIdentifier(convo.contact.phone);
  const orderRef = contactAttrs.ref_1;
  const statusTone: Record<string, string> = {
    OPEN: "bg-[var(--color-success-soft)] text-[var(--color-success)]",
    PENDING: "bg-[var(--color-warning-soft)] text-[var(--color-warning)]",
    QUEUE: "bg-[var(--color-accent-soft)] text-[var(--color-accent-ink)]",
    CLOSED: "bg-[var(--color-surface-2)] text-[var(--color-muted)]",
  };

  return (
    <div className="flex min-w-0 flex-1">
      {/* Opening a conversation clears its unread badge. */}
      <MarkRead conversationId={convo.id} />
      {/* Esc returns to the list — the keyboard twin of the header's back arrow. */}
      <EscToClose />
      {/* Center: thread */}
      <div className="flex min-w-0 flex-1 flex-col bg-[var(--color-canvas)]">
        <div className="@container/head flex min-h-[60px] shrink-0 flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-2 md:gap-x-3 md:px-4">
          {/* The buttons take a second line when they would cover the name. */}
          {/* Back to the conversation list. On a phone the rail and the thread
              never share the screen, so this is the only way back to it; above
              md the rail is always visible and the control is hidden. */}
          <Link
            href="/inbox"
            aria-label={s.back}
            className="grid h-11 w-9 shrink-0 place-items-center rounded-[8px] text-[var(--color-muted)] transition-colors hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)] md:hidden"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </Link>
          {/* The whole customer block — avatar, name, number, order — is one
              control: clicking anywhere in it puts the panel away or brings it
              back (wide screens), in step with the header's PanelToggle. The
              name's hover tint follows the group so the block reads as tappable. */}
          <ContactNameToggle className="group flex min-w-0 flex-1 basis-[180px] items-center gap-2.5 text-left md:gap-3 xl:cursor-pointer">
            <span
              className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-full text-[12px] font-semibold text-white md:h-9 md:w-9"
              style={{ background: tint(name) }}
            >
              {initials(name).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1 md:flex-initial">
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 truncate text-[14.5px] font-semibold text-[var(--color-ink)] transition-colors group-hover:text-[var(--color-accent-ink)]">
                  {name}
                </span>
                <span className={`hidden whitespace-nowrap rounded-full px-[7px] py-px text-[10px] font-semibold uppercase tracking-[0.06em] @2xl/head:inline ${statusTone[convo.status] ?? statusTone.CLOSED}`}>
                  {s.statusLabel[convo.status] ?? convo.status}
                </span>
                {origin && (
                  <span className="shrink-0 whitespace-nowrap rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-1.5 py-px text-[10px] font-semibold tabular-nums text-[var(--color-muted)]">
                    {origin}
                  </span>
                )}
              </div>
              {/* Narrow (a phone, or the customer panel open on a laptop): the window as a line of text, so the name keeps its room. Wide: number · order. */}
              <div className="@2xl/head:hidden">
                {showWindow && <WindowTimer expiresAt={convo.windowExpiresAt?.toISOString() ?? null} plain />}
              </div>
              <div className="hidden truncate text-[11.5px] tabular-nums text-[var(--color-muted)] @2xl/head:block" title={ident.label}>
                {ident.text}
                {orderRef && (
                  <>
                    {" · "}
                    <span className="font-medium text-[var(--color-brand)]">{orderRef}</span>
                  </>
                )}
              </div>
            </div>
          </ContactNameToggle>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            {/* Who else is in the room — the panel is hidden below xl. */}
            {chatMembers.length > 0 && (
              <div className="hidden -space-x-1.5 lg:flex" title={chatMembers.map((m) => m.name).join(", ")}>
                {chatMembers.slice(0, 3).map((m) => (
                  <PersonAvatar
                    key={m.id}
                    name={m.name}
                    photo={memberPhotos.get(m.id)}
                    size={24}
                    className="border border-[var(--color-surface)]"
                  >
                    <span
                      className="grid h-6 w-6 place-items-center rounded-full border border-[var(--color-surface)] text-[9px] font-semibold text-white"
                      style={{ background: tint(m.name) }}
                    >
                      {initials(m.name).toUpperCase()}
                    </span>
                  </PersonAvatar>
                ))}
              </div>
            )}
            <div className="hidden @2xl/head:block">
              {showWindow && <WindowTimer expiresAt={convo.windowExpiresAt?.toISOString() ?? null} />}
            </div>
            {canAssign && (
            <div className="hidden md:block">
              <AssignButton
                conversationId={convo.id}
                agentId={convo.assignedAgentId}
                departmentId={convo.assignedDepartmentId}
                members={members.map((m) => ({ id: m.id, name: m.name }))}
                departments={departments.map((d) => ({ id: d.id, name: d.name }))}
              />
            </div>
            )}
            <div className="hidden md:block">
              <RemindButton conversationId={convo.id} remindAt={remindAt?.toISOString() ?? null} />
            </div>
            {!readOnly && (
            <div className="hidden md:block">
              <ResolveButton conversationId={convo.id} closed={convo.status === "CLOSED"} />
            </div>
            )}
            <FactsButton />
            {/* Put the customer panel away / bring it back (wide screens). */}
            <PanelToggle />
            {/* The panel (and its menu) is hidden below xl or when put away; keep the actions. */}
            <MenuWithoutPanel>
              <div className="hidden md:block">
                <ConversationMenu conversationId={convo.id} pending={convo.status === "PENDING"} drips={liveDrips} canAssign={canAssign} readOnly={readOnly} />
              </div>
            </MenuWithoutPanel>
            {/* A phone keeps the header to name + menu, like the design; the three
                buttons above are in this menu there. */}
            <div className="md:hidden">
              <ChatActionsSheet
                conversationId={convo.id}
                status={convo.status}
                agentId={convo.assignedAgentId}
                departmentId={convo.assignedDepartmentId}
                members={members.map((m) => ({ id: m.id, name: m.name }))}
                departments={departments.map((d) => ({ id: d.id, name: d.name }))}
                remindAt={remindAt?.toISOString() ?? null}
                drips={liveDrips}
                canAssign={canAssign}
                readOnly={readOnly}
              />
            </div>
          </div>
        </div>

        {/* Phone: the running automation as one line under the header (the
            contact panel that shows it on a desktop is not on screen). */}
        {(automation || orderRef) && (
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-4 py-2 text-[12px] text-[var(--color-muted)] md:hidden">
            {automation && (
              <span className="min-w-0 flex-1 truncate">
                ⌥ {automation.name} ·{" "}
                {s.runStatus[automation.status === "waiting" && automation.waitingFor ? `waiting_${automation.waitingFor}` : automation.status] ??
                  automation.status}
              </span>
            )}
            {orderRef && <span className="ml-auto shrink-0 font-semibold text-[var(--color-brand)]">{orderRef}</span>}
          </div>
        )}
        {/* The thread shows what the composer is sending before the server answers. */}
        <PendingSendsProvider>
        <Thread items={items} conversationId={convo.id} contactName={name} />
        {/* The DEMO simulators are for driving a flow with no real WhatsApp
            attached. On LIVE they were still rendered — a thread showing
            "LIVE · sending via WhatsApp" in the sidebar and a "Send as customer"
            box under it, whose server actions demoOnly() already refuses. An
            operator reading that can only conclude the inbox is faking traffic. */}
        {!isLive() && (
          <div className="hidden md:block">
            <DemoReplyBar conversationId={convo.id} />
          </div>
        )}
        <AiDrafts drafts={draftViews} canDecide={canDecideDrafts} conversationId={convo.id} />
        {readOnly ? (
          <p className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 text-[12.5px] text-[var(--color-muted)]">
            {s.viewerOnly}
          </p>
        ) : (
          <Composer
            conversationId={convo.id}
            // The expiry, not a boolean: comparing it to the clock is the client's
            // job, exactly as WindowTimer does it. Deciding here would both call an
            // impure function during render and freeze the answer at render time,
            // so a composer left open past the deadline would still invite a reply.
            windowExpiresAt={convo.windowExpiresAt?.toISOString() ?? null}
            templateVars={templateVars}
            canReply={canReply}
          />
        )}
        </PendingSendsProvider>
      </div>

      {/* Right: contact + order attributes (can be put away) */}
      <PanelGate>
      <ContactPanel
        conversationId={convo.id}
        pending={convo.status === "PENDING"}
        contactName={name}
        phone={convo.contact.phone}
        agentId={convo.assignedAgentId}
        departmentId={convo.assignedDepartmentId}
        tags={convo.tagLinks.map((tl) => ({ id: tl.tag.id, name: tl.tag.name, color: tl.tag.color }))}
        fields={fields.map((f) => ({ key: f.key, name: f.name }))}
        values={contactAttrs}
        members={members.map((m) => ({ id: m.id, name: m.name }))}
        chatMembers={chatMembers}
        departments={departments.map((d) => ({ id: d.id, name: d.name }))}
        allTags={tags.map((tg) => ({ id: tg.id, name: tg.name, color: tg.color }))}
        marketingOptIn={convo.contact.marketingOptIn}
        contactId={convo.contact.id}
        remarks={contactAttrs.remarks ?? ""}
        email={convo.contact.email ?? ""}
        starred={contactAttrs.starred === "1"}
        firstReply={firstReply}
        proposedDates={proposedDates}
        payments={payments.map((p) => ({
          id: p.id,
          amount: p.amount,
          currency: p.currency,
          method: p.method,
          referenceNo: p.referenceNo,
          status: p.status,
          createdAt: stamp(p.createdAt),
        }))}
        automation={automation}
        canAssign={canAssign}
        readOnly={readOnly}
      />
      </PanelGate>
    </div>
  );
}
