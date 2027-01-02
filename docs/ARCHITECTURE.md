# Houzs Connect — Architecture & Build Plan

> Living doc. Source research: the full Seampify walkthrough (`seampify-research.md`,
> captured 2026-07-28). This is the plan for the from-scratch rebuild.

## 1. Goal & principles

Rebuild Seampify as Houzs's **owned** internal comms + automation platform. Not a generic
1:1 clone of every Seampify module — the **Houzs-used slice**, wired straight into the ERP.

- **Automation is the core.** Everything else supports it.
- **Org-chart RBAC** — visibility derives from the company org chart, not ad-hoc roles.
- **Direct ERP integration** replaces the legacy `webhook → Google Apps Script` bridge.
- **Demo-first** — runs and looks real with `WHATSAPP_MODE=DEMO` before a WABA exists.
- **Solid foundation before surface.** Typed schema + engine first, polished UI on top.

**Screen sizes, foldables and tablets.** One component tree; CSS and the route decide
what shows, so folding or unfolding never remounts anything and nothing typed or picked is
lost. Do not choose a tree from the window width in script. Under 768px is the phone
layout. A touch screen 768-1023px wide (`touch-tablet` in `globals.css`) keeps the rail
but puts the module menu away behind the top bar's button; a mouse is unaffected.
Tests: `scripts/smoke-foldables-browser.mjs` (behaviour, real browser) and
`scripts/smoke-foldables.mjs` (source rules).

## 2. Stack

| Layer | Choice | Why |
|---|---|---|
| App | **Next.js 16 (App Router, TS)** | server components for data, easy Meta webhook routes, one deploy |
| UI | **Tailwind v4** + design system (frontend-design skill) | fast, consistent, themeable |
| Data | **Prisma** — SQLite (dev) → **Postgres/Supabase (prod)** | zero-infra dev; prod shares ERP DB |
| Validation | **zod** | typed API boundaries |
| Realtime | polling now → SSE/WebSocket later | inbox live updates |
| WhatsApp | transport interface: `DemoTransport` \| `CloudApiTransport` | swap without touching app code |

## 3. Reference projects (patterns, not code)

- **Chatwoot** (team inbox / assignment / CSAT) — inbox UX + agent model reference. Note:
  Desktop already has `chatwoot-whatsapp-poc` evaluating Chatwoot as a Seampify replacement;
  reconcile learnings from it.
- **Typebot / n8n / react-flow** — visual flow-builder + node-graph execution patterns for
  the automation engine and its canvas.
- **Meta WhatsApp Cloud API & WhatsApp Flows** docs — the real transport + native forms.

## 4. Domain model (implemented — `prisma/schema.prisma`)

Company → Members (org-chart self-relation) / Departments / Teams. Channels (WABA numbers).
Contacts + dynamic `attributes` JSON governed by ContactField registry (the 63 Seampify
fields; `_1/_2/_3` = up to 3 orders per contact). Conversations → Messages / Notes / Tags.
Automations (trigger + node `graph` JSON) → AutomationRuns. Payments (receipt OCR).
Campaigns. QuickReplies. DriverEvents. WebhookEvents (ERP/driver-app inbound).

## 5. Automation engine (the core)

- **Triggers**: new incoming/outgoing message, tag added/removed, contact-field updated,
  webhook (ERP), payment received, driver event, conversation closed, voice call.
- **Nodes** (from Seampify's palette, Houzs-used subset first): trigger, criteria-router
  (branch), delay, ask-buttons (interactive), collect-input (→ attribute, with timeout /
  validation branches), send-template, set-attribute, add/remove-tag, assign-to-member,
  set-status, call-rest-api (ERP), capture-payment (OCR), google-sheet-row, jump-to,
  ai-agent-reply.
- **Runtime**: interprets the `graph` JSON; a run has a cursor node + context so it can
  pause on delays / awaiting-reply and resume on the next event. Persisted in AutomationRun.
- **Numbers**: a flow is bound to one number and answers from it. "New incoming message"
  starts only the flows of the number the message arrived on; a run that is already waiting
  takes the answer whichever number it came on. The one exception is a flow with an opt-out
  or opt-in step: STOP is heard on any number and answered in the chat it was said in.
  Where a company has the words in code (section 6e), STOP and START never reach a flow.
- **What no flow took**: a flow that started but only checked its conditions has not taken
  the message (`src/lib/automation/idle-run.ts`), so the welcome or away reply
  (`src/lib/auto-reply/`) and auto-assignment (`src/lib/assignment/`: only to people who can
  open the chat and reply) still happen. A reaction starts and answers no flow and gets no
  reply, only an owner. A voice note, sticker, location, video or contact card is no answer
  to a typed question (collect-input): the question stays open and the customer is asked,
  once for each question, to type it (`src/lib/automation/ask-to-type.ts`), in place of a
  welcome or away message. None of these automatic messages is an answer: the customer still
  counts as waiting and as not replied to (`src/lib/waiting.ts`). Tests
  `scripts/smoke-inbound-flows.mjs` and, for the typed question, `scripts/smoke-trigger.mjs`.

## 6. RBAC (org chart)

`src/lib/access.ts` — a member can see a conversation if: assigned to them, in their
department, assigned to a team they're on, or owned by someone who reports up to them
(transitive via `managerId`). OWNER/ADMIN see all. DRIVER sees only their delivery jobs.

**Whose customers** (Contacts page, search, AI Connector): "See every chat" sees all;
everyone else sees customers with a chat assigned to them or to someone who reports up
to them, or whose Sales person is their name or such a person's (`lib/contact-scope.ts`).
Seeing a customer this way is also what lets them change it. Which of the customer's
chats they may open, and whether the list shows its last message, is `lib/chat-read.ts`.

**Picking a customer to message** (New conversation, Send a contact): only the person's
own customers (`lib/contact-access.ts messagingScope`: the Contacts rule, plus for a
driver the customers whose Drivers Name is theirs). A new conversation is also allowed
into a chat the person may already reply in. "See every chat" keeps the whole list.

## 6a. AI Connector (MCP) — where the code lives

Claude / ChatGPT access with each person's own login — read-only, plus (round 4b) three
write actions that are OFF until a connector admin switches them on and then run only
after the person confirms the exact proposal (details and FAQ: `tasks/HANDOFF.md` → "AI
Connector").

| File | What |
| --- | --- |
| `src/app/api/mcp/**`, `src/app/.well-known/oauth-*` | routes: JSON-RPC, OAuth, discovery |
| `src/lib/mcp/server.ts` | tools list (`toolAllowed` = round 4c role-aware list), `callTool`, the supervisor gate, composite tools, structured output, the 60 s answer cache |
| `src/lib/mcp/reads.ts` | the catalogue of read endpoints — the ONLY place connector read SQL lives, each reusing the page's own predicate |
| `src/lib/mcp/quick.ts`, `round3.ts`, `round4.ts`, `round4c.ts` | pure logic per round (round 4: `period`, waiting_now, agent_workload, chat_review, customer_chat_summary, data_gaps; 4c: prompts per role, links, outputSchema, cache) |
| `src/lib/mcp/get-document.ts`, `src/lib/mcp/file-parts.ts`, `src/lib/chat-files.ts` | get_document (a record by exact name / number / phone, with a LIST of its files) + get_file (one file, the record re-read as the person first; the loader the inbox media and receipt routes share). Every connector file (get_file, export_excel, show_me) comes back in the reply itself, never a link: 10 MB parts (PDF by pages), over 100 MB refused, safe `[A-Za-z0-9._-]` names |
| `src/lib/mcp/actions.ts`, `write-actions.ts`, `write-exec.ts` | round 4b: switches + single-use proposals (tables `mcp_settings`, `mcp_pending_actions`, migration 0028), propose → confirm with the write fence, and the real I/O |
| `src/lib/inbox-writes.ts` | the inbox's write cores (reply, internal note, assign, status, Remarks) shared by the server actions and the connector's confirmed actions — one write path |
| `src/lib/mcp/core.ts`, `store.ts`, `oauth.ts`, `admin.ts` | pure helpers, tables, OAuth, admin page (incl. the AI actions switches) + leak check |
| `src/lib/mcp/proactive.ts`, `proactive-store.ts`, `proactive-run.ts` | round 4d: morning brief + urgent alerts — pure logic + the ONE threshold config (`PROACTIVE_CONFIG`), tables (`mcp_brief_subscriptions`, `mcp_proactive_keys`, `mcp_proactive_sends`, migration 0029), the tick (run from `/api/cron`, each person read AS themselves with a short-lived token). Shown in the notification bell; nothing is emailed |
| `src/app/api/health/db/route.ts`, `src/lib/db-ping.ts` | public `GET /api/health/db` (2026-12-27): asks the database `select now()` the way the screens do and answers only `{ok, db_ms}`, 200 or 503 after 8 s, so the IT Hub sees a stuck connection. No sign-in. Smoke: `scripts/smoke-db-ping.mjs` |
| `src/lib/health-report.ts`, `health-report-core.ts` | Connect's self-report to the IT Hub, sent from `/api/cron` about every 4 minutes with the same `IT_HUB_URL` + `IT_HUB_API_KEY` as IT Support (nothing happens without them); one marker row in `webhook_event` (source `hub-health`). Load (`traffic`) is messages received plus sent in 24 hours; capacity (`db_size`) is the database shared with the ERP and the `connect` schema inside it (the hub files a check under a signal by these keys). Smokes: `scripts/smoke-health-report.mjs`, `smoke-health-report-db.mjs` |
| `src/lib/health-details.ts`, `health-details-core.ts` | The lists behind that report (2027-01-01), sent right after it to `POST /api/v1/sys/health/details` with the same key: scheduled jobs one by one, WhatsApp numbers by business name, errors, database. What was not read says `not_measured`, and a job the tick left out for kept maintenance messages is not said to have run. Smoke: `scripts/smoke-health-details.mjs` |
| `src/lib/mcp/howto.ts`, `howto-types.ts`, `howto-guides*.ts`, `howto-flows.ts`, `howto-ref.ts` | round 5: process help — `how_to`, `module_overview`, `glossary`, `explain_error`, `onboarding`; page gates mirroring Connect's RBAC (`PAGE_GATES`), the guides / flows / glossary / errors data, the gap log note `no-guide` |
| `src/lib/mcp/howto-screen.ts`, `howto-shots.ts`, `howto-shots-data.ts`, `scripts/capture-help-shots.mjs`, `scripts/help-shots-demo.ts`, `public/help-shots/` | round 5b: `explain_screen`, `where_is`, `show_me` (the WebP itself + box); screenshots captured from a throwaway local DB with demo data only |
| `src/components/shell/HighlightFromUrl.tsx`, `src/lib/highlight-match.ts` | round 5: `?highlight=<label>` outlines the button a how-to link points at (English or the same label in Chinese) |
| `scripts/smoke-mcp.mjs`, `scripts/smoke-mcp-actions.mjs`, `scripts/smoke-mcp-proactive.mjs`, `scripts/smoke-mcp-howto.mjs`, `scripts/smoke-mcp-db.mjs` | pure, pure (4b / 4c with fakes), pure (4d), pure (round 5 honesty: pages, labels, gates, errors) and real-Postgres tests (CI) |
| new pages and actions | `smoke-mcp-howto.mjs` fails on a page under `src/app/(app)` with no `SCREENS` entry unless it is on its `NO_SCREEN` list; `smoke-mcp-write-catalog.mjs` fails on a `"use server"` function or module it cannot see |

## 6b. Notices: who is told

The bell, the browser alerts and the number on Inbox. Code: `src/lib/notifications.ts`,
`src/lib/chat-recipients.ts` (whose chat it is), `src/lib/notice-rights.ts`; test
`scripts/smoke-notice-recipients.mjs`. Nothing is emailed, so
Settings -> Notifications offers the browser switch only.

- A chat somebody has: that person only.
- A chat nobody has: the active members of its department who may open it (they have the
  Inbox module; drivers open only chats given to them). With no department: the approvers
  who see every chat. Never another company.
- A customer message: one notice per chat, showing the latest. For a chat nobody has it
  goes once somebody takes the chat or a person answers (an automatic reply does not).
- Past the reply limit (`SLA_MINUTES`): the assignee; unanswered at twice the limit, also
  the assignee's manager, if they may open the chat. A chat nobody has: its department at
  the limit (no department: the approvers), and at twice the limit the approvers too.
- An access request: the department's approvers first; once they approve, the final
  approvers (not the one who did the first step). The notice opens it on
  Settings -> Access requests. "AI Connector" requests have one step (Super Admin).
- The person who asked gets no message (Connect has no way to send mail). They see the
  answer when they sign in with their ERP password: waiting, or refused with the reason,
  on the sign-in page; approved (or refused while they already have access) as a line at
  the top of the app on the first sign-in after the decision.
- A customer's answer that a flow could not pass on to the ERP or another system (a
  `call_rest_api` step that failed; the flow goes on and nothing is retried): whoever sent
  the flow and the chat's agent, and when nobody who works here has the chat, the approvers
  of the customer's company as well. The thread shows a red line at that moment and the
  Automation card marks the step. All read the run's log through
  `src/lib/automation/sync-failures.ts`; test `scripts/smoke-sync-failed.mjs`.
- The bell has two groups (`src/lib/notice-groups.ts`, test `scripts/smoke-notice-groups.mjs`).
  "To do": chats waiting for a reply (one row per chat, longest wait first), reminders due,
  messages not delivered, answers that were not saved, access requests still waiting,
  urgent alerts. "Updates": customer messages, colleagues, the morning brief. The number on
  the bell counts "To do" and stays until it is dealt with; not delivered and urgent alerts
  have no "done", so they leave after a day, and an answer that was not saved after three
  (a weekend). The red dot shows only when nothing is to do and an update is new. Each
  group opens with 6 rows, at least one of every kind.
- The number on Inbox: unread open chats that are yours by the first two rules.

## 6c. Sign-in length

Owner rule 2026-12-27. Counted from the sign-in; using the app does not extend it.

| sign-in | lasts |
| --- | --- |
| phone, tablet or the phone app, "Remember me" ticked (ticked by default in the app) | 30 days |
| the same, not ticked | 12 hours |
| computer (no box) | 7 days |

The session is a signed cookie, `<member>.<ends>.<signed>.<signature>` (`src/lib/erp-auth.ts`);
older `<member>.<ends>.<signature>` cookies work until they expire. A session signed in place of
another (company switch, another company's address, a unified-inbox thread) ends when that one
would have. Signing out, "sign out everywhere", a changed or reset ERP password, a disabled
account and removed access end it at once as before (`src/lib/session-ends.ts`), except that a
password reset inside Hookka or Conts does not reach a session here unless that ERP tells Connect
(`api/erp/password-changed`).

### Log in as

Owner request 2026-12-30: the same as in the Houzs ERP. On Settings → Team & access, a person's ⋯
menu lets a Super Admin open Connect as them (`src/lib/login-as.ts`, test `scripts/smoke-login-as.mjs`).

- One hour, never past the end of the Super Admin's own session. The cookie is
  `<member>.<ends>.<signed>.<by>.<own session ends>.<signature>`: `by` is the Super Admin's member
  row. Every session signed in its place must carry that on (`sessionLoginAs(held)`), or it would
  become the person's own.
- Checked on every request: the Super Admin is still one and their own session would still count,
  the person may still use Connect, and the company is one the Super Admin may open themselves.
- Every change is written under the person's name with the Super Admin in
  `audit_trail.on_behalf_of`; starting is refused when it cannot be recorded.
- The person stays signed in, does not show as online (new chats go to who is online), and their
  Internal messages stay unread.
- Only the person themselves: signing out everywhere, connecting an AI app, AI Connector settings
  and approvals, asking for the account's removal (`src/lib/own-only.ts`).
- "Back to my account" in the bar on every page needs no password while the hour lasts.

## 6d. The store review account

The App Store and Google Play reviewers sign in to a demo company that holds invented data
only. Two Worker secrets name it (`src/lib/store-review.ts`): `STORE_REVIEW_EMAIL` and
`STORE_REVIEW_COMPANY_CODE` (`company.code`). Absent means nobody and nothing: no rule below
does anything. Test `scripts/smoke-store-review.mjs`.

- The ERP copy and the Hookka / Conts directory never copy the account. A user with no
  company grant ("every company") is not copied into the demo company.
- Nobody but the review account and the invented colleagues is placed in or switched into the
  demo company: the company switcher, the Team page tick, access approval, restoring access,
  sign-in, the ERP copy (also for a grant that names it) and the Hookka / Conts directory all
  leave it out, and no new company may take its code.
- Its people reads (directory, direct chat, presence, channel members, message authors,
  department grouping, the Service assignment list) show only the review account and the
  invented colleagues, by their set-up ids (`shownPerson()`, which takes the company being read;
  `reviewMaySee()` for an id already read, `shownBy()` for an address kept as text). A new read
  that names a person, on any screen the account can open, must use one of them: nothing
  enforces that. A customer's salesperson is a name kept as text (`attributes.sales_person`):
  read a customer's fields for a screen with `shownAttrs()`, not `attrs()`.
- Sign-in and every request keep it in the demo company; with no company set it opens nothing.
- It works in Service, Team chat, Contacts and its own settings. Company switching and admin
  actions treat it as nobody (`getStaffMember()`). A new action that the account has no use for
  must use `getStaffMember()`: nothing enforces that.
- It may open more screens, and only those listed in `src/lib/review-screens.ts` (a new screen is
  closed until it is added there), with a demo label. A layout or page
  names its entry to `requireModule()` / `requireAdmin()`; the actions' module list
  (`myModules()`) is unchanged, so an action opens to it only through its own review branch
  (`src/lib/review-writes.ts`). Its role is read as agent, whatever
  the row says. Every page and menu entry of every role opens for it. Screens that would read
  beyond the demo company or ask an outside service are the staff's own screens filled with
  invented stand-ins (`src/lib/review-standins.ts`, `review-examples.ts`, `review-files.ts`):
  Logs -> Webhooks, AI actions and an AI reply waiting in the first demo chat, the AI Connector,
  WhatsApp numbers, access requests, files, the WhatsApp bill, integrations, IT Support. Their
  real tables are not read, nothing is fetched, and the real hub, Meta and AI connector are
  never reached. A new screen on the list needs a row in `scripts/smoke-review-screens.mjs`,
  which plants another company's rows and checks they do not appear.
- On those screens it creates, changes and deletes the demo company's own rows where the write
  stays in the database and the company. Every other company's row id is refused. Anything that
  would send, cost money, switch something on or change something shared answers
  "Demo company: nothing was sent." and keeps a draft where that makes sense; that covers
  "Sync from ERP", the templates "Sync with Meta" link, roles, access, people, numbers, the AI
  Connector, approving an AI reply or action, and making a company. A send on a demo channel asks no
  outside service for anything. Test
  `scripts/smoke-review-writes.mjs`; a new action opened to the account needs a case there.
- Change history, the activity log and the dashboard name only the account, the invented
  colleagues and the system to it. The activity log leaves out a row done by anyone else or
  whose words name anyone else (`reviewActivity()`).
- It sees every contact of its demo company, may change their number, merge two, import a list
  and save one as a file. It may download its own chats, payments, campaigns and bill.
- Report and block work for it as for staff: a colleague's message, a colleague, an AI reply in
  a chat ("Demo Customer Two") and the invented AI reply waiting in "Demo Customer One".
- Not open to it, on purpose: connecting a real AI app (`api/mcp/oauth/authorize`), entering
  another company, the link to WhatsApp Manager, the sign-in tool that exists on staging only,
  and the real files behind `api/ai-file` and `api/template-media`.
- What the stores are told (at most 500 characters; every sentence must stay true):

  > This app is for company staff only. Sign in with the email and password we gave you; no
  > code is needed. Wait until the security check has finished, then tap Sign In. You are in a
  > demo company: its people, chats and files are invented. Nothing you do is sent to real
  > people. To report or block a colleague, tap Internal, open Demo Colleague One, then the
  > three dots at the top. To report an AI answer, tap Service, open Demo Customer Two, then
  > the three dots under the reply marked Bot.

- The set-up also writes invented, switched-off rows for those screens
  (`scripts/lib/review-screen-rows.ts`), so run it again after a screen is added.
  Every invented contact but one has said yes to marketing, so a campaign and a broadcast have
  people to send to; a new run sets that again on the invented contact ids only.
- Where a list or count would span companies, the account gets its own company only
  (`reviewOnly()`): the staff directory and direct chat, channel member changes, billing (Meta is
  not asked), the Settings menu counts and abuse reports. From outside the
  demo company, its people are not found in the directory or messaged. A new cross-company read
  the account can reach must use `reviewOnly()`: nothing enforces that either.
- A demo company payment is never sent to the ERP and its slip is not read.
- On a demo company channel a person's send (text, voice, photo, file, contact card) is stored
  as sent and never reaches WhatsApp; files are kept in R2. Campaigns, drips, automations,
  auto replies and AI agents never act for that company.
- Its invented chats keep the reply window open ten years ahead, so the chat header shows no
  countdown for that company.
- Set-up, the normal way: the **Store review account** workflow
  (`.github/workflows/store-review.yml`, run by hand on `main`). It uses the stored secrets
  `DATABASE_URL`, `CLOUDFLARE_API_TOKEN` and `STORE_REVIEW_EMAIL` (the review address: the lock
  here is by address alone, so it must be exactly the one given to the ERP). Nobody pastes a
  connection string. Run it once with **mode** `plan` (the default, changes nothing), then with
  **mode** `apply` and `CREATE` in **confirm**. It sets the Worker's two secrets first, then
  makes the `DEMO` company if the ERP copy has not brought it yet, the account's place in it,
  the invented chats, colleagues, Team chat messages, contacts and tags, and reads them back on a new connection. Running it again changes
  nothing that is there, and keeps the contacts the review account added itself. The log prints no address, host or database message.
  - If it says Cloudflare did not take a secret and to run **Deploy Houzs Connect**: a pull
    request's preview version is newer than the live one, and Cloudflare then refuses secret
    changes. Run that workflow on `main`, then this one again. No data was written.
- It refuses when another person is in the demo company. Run it after this build is live: the
  build is what keeps the invented colleagues out of real staff's directory.
- Run it before the Houzs ERP's demo company is created, so the nightly copy never puts "every
  company" people into it. The password is the account's Houzs ERP one (the ERP's
  `docs/modules/store-review-lock.md`); the ERP's lock does not stand in the way, because
  Connect checks Houzs passwords in the database.
- By hand, only if Actions cannot be used: double-click `scripts/store-review-setup.command`,
  which asks for the connection string (hidden) and the address (shown). Script:
  `scripts/store-review-demo-data.ts` (dry run unless `--apply`, `CREATE` or `MODE=apply`).

## 6e. Marketing opt-out (STOP)

`contact.marketingOptIn = false` is held at the one send function, `sendOutbound`
(lib/whatsapp/transport.ts): an opted-out customer gets no template unless WhatsApp
lists it as UTILITY or AUTHENTICATION (lib/whatsapp/opt-out.ts). The row is kept as
FAILED with the reason. `POST /api/v1/messages` answers 409 for a refusal and 503 with
`Retry-After` when the template list could not be read (checks:
`scripts/smoke-api-opt-out.mjs`). Typed replies are limited by the 24-hour window only.
Campaigns, broadcasts (hand-picked too) and drips leave opted-out people out; a drip
they are in ends at its next step. Check: `scripts/smoke-opt-out.mjs`.

**Saying it.** In the companies listed in `lib/whatsapp/stop-word.ts` (owner decision
2026-12-28: Hookka only) a customer whose whole message is STOP or UNSUBSCRIBE, or who taps
a template's "Stop promotions" button, is opted out; START opts them in again. Each is
confirmed in the chat it was said in, on any number of the company, before any flow and
with no welcome or away message on top. A sentence with the word in it is an ordinary
message. Everywhere else staff use the switch in the chat's contact panel. The seeded
"Opt In Opt Out" flow is a draft and must not simply be switched on: its rule takes any
sentence with "stop" in it. Check: `scripts/smoke-stop-word.mjs`.

## 6f. Page timings

How long each signed-in page takes to show, sent to the Houzs IT Hub's System health page. No table here.

- Browser: `components/shell/PageTimer.tsx` (production builds only), with `lib/page-speed.ts` (the meter),
  `lib/page-speed-moves.ts` (a move starts at `instrumentation-client.ts` and ends when the page is shown with no
  `.skeleton` left) and the list of page patterns. A new page under `app/(app)` goes on that list.
- Server: `POST /api/page-speed` checks the rows, answers at once and passes them on (`lib/page-speed-hub.ts`).
  Previews and staging pass nothing on.
- Check: `node scripts/smoke-page-speed.mjs`.

## 6g. Team chat safety

Rules live in `src/lib/staff-safety.ts`; tables are self-applied (`db/ensure-internal.ts`,
migration 0048). Check `scripts/smoke-staff-safety.mjs`.

- Before a person's first message they agree to the chat rules; the server refuses a post
  until then (the AI Connector's posts too).
- Every message from someone else has a "..." button: report the message or the person. An
  AI draft and an AI-written automatic reply can be reported as an answer. A one-to-one chat
  also offers block and unblock.
- A block stops one-to-one messages both ways and hides that chat from the person who
  blocked. Channels are unaffected.
- Reports are on Settings -> Reports and in the bell, for those who manage users in the
  reporter's or the reported person's company, never for the reported person.
- The store review account sees and uses this inside its demo company only.

## 6h. Maintenance switch

The IT Hub says when a system closes; Connect asks it. Everything is off until the hub closes the
code `CONNECT`, and the hub's answer is `https://support.houzscentury.com/api/system-upgrade/state`.

| Where | What |
| --- | --- |
| `edge/worker.js` | What Cloudflare runs: the gate, then the app. Not a Next middleware file, which breaks the build (see the file) |
| `src/lib/system-upgrade/state.ts` | Asks the hub, remembers the answer for 15 seconds, keeps a copy in the file store for when the hub is away |
| `src/lib/system-upgrade/gate.ts` | The door: what stays open, the refusal (503 with `X-System-Upgrade: closed`), the notice page, the status address `GET /api/system-upgrade` |
| `src/lib/system-upgrade/screen.ts`, `components/shell/SystemUpgrade.tsx` | An open page: a strip before the closing, then a cover. No reload, so typed text stays |

- Two moments: pages cover at `startsAt` (after a save that is under way), the server refuses 90
  seconds later. `/api/cron` stops at `startsAt`.
- A closing planned for later changes nothing until 15 minutes before it starts: no request waits for
  the hub. From the notice day the hub names (`announceFrom`) signed-in staff see one line with the dates
  (`PlannedMaintenance`, in the (app) layout only). OK closes it until the next day and its last hour. A plan
  that was called off is said once.
- A save on an "open" the hub confirmed more than 90 seconds ago asks the hub first. Reading never waits.
- `GET /api/system-upgrade?detail=1` is for the hub: `ready` and `missing` (why Connect must not be closed yet),
  `held` and `failed` (null = could not be counted).
- English only, and the same words as in Houzs ERP. The same words go to everybody, signed in or not. A tester enters a code on the cover.
- Settings: `SYSTEM_UPGRADE_CODE` in `wrangler.toml` (live `CONNECT`, staging `CONNECT-TEST`;
  missing = the gate is off and says so in the log). `SYSTEM_UPGRADE_FORCE_OPEN_UNTIL`, an ISO time at
  most 24 hours ahead, opens Connect whatever the hub says; normally unset.
- While closed the scheduler does nothing. Its work is picked up by what is due, so delays, campaigns,
  clean-ups and briefs follow on the next runs. A campaign that stood still longer than its resume
  limit waits for a person to press Resume.
- A new route is closed by itself. One that must stay open is added in `gate.ts` and in the list in
  `scripts/smoke-system-upgrade.mjs`.
- WhatsApp deliveries are kept, not refused, as WhatsApp may stop sending them again: messages, button
  answers and delivery receipts of every number. `held.ts` checks that WhatsApp sent them and puts them
  in the file store, encrypted with the secret `SYSTEM_UPGRADE_HOLD_KEYS`; without the secret WhatsApp gets
  a 503 and sends again. `put-back.ts` is part of the scheduled run: in order of arrival, one at
  a time, each waited for. New deliveries join the box until it is empty, and delays, campaigns,
  stages and drips wait for that too.
- `process-inbound.ts` is what the webhook did inside its route before, shared by the webhook, the pick-up of 6i and
  this. It marks how far each message got in the delivery's row (`payload._work`). One that may have been
  answered is never answered again: a person looks.
- Flows run for a kept message however late; a welcome or away message only within 20 minutes. What
  did not clearly end well goes to `failed/` and to a person in System Logs, Webhook deliveries
  (`whatsapp-check`), who closes it with "I have dealt with it" (Super Admin).
- Staging keeps messages too (a pull request's preview does not). It has no scheduler, so its Worker has a
  timer of its own that works only while something kept is waiting (`stagingTimer`).
- `/api/erp/password-changed` is kept too (`signouts/`): Hookka and Conts say it once. The next scheduled run ends
  the sign-ins made before it (`endKeptSignIns`).
- Calls of other systems are kept in the same box, in the same order: `/api/webhooks/erp` (the Houzs ERP, and
  The Conts asking for a guest message), `/api/webhooks/driver` and `POST /api/v1/messages`. `holdCall` checks the sender; an
  API key is checked at the put-back, as that needs the database. They are told it is accepted, and `kept-calls.ts`
  runs each once. One that broke off, found no automation or was refused goes to a person in System Logs.
- A new outside sender needs a line in `CALL_PATHS` (held.ts) and in `kept-calls.ts`, or it is refused. Reading through `/api/v1` is refused.
  Smoke: `smoke-held-deliveries.mjs`.

## 6i. Work that stopped halfway

`webhook_event` is the list of what arrived; `processed = false` means "not finished". No
table or column was added for any of this.

| What | How it is finished | Where a person sees it |
| --- | --- | --- |
| A WhatsApp delivery (`source = whatsapp`) | `src/lib/whatsapp/process-inbound.ts` marks each step in the row; `pick-up.ts` (every scheduled run) goes on from there for 3 days. Nothing that may have answered the customer is run again | `source = whatsapp-check` |
| The same delivery twice at once | the message's row id is made from WhatsApp's id, so the second copy saves nothing and answers nothing (`transport.ts` `recordInboundOnce`) | |
| An ERP event sent twice | optional `requestId` and `sentAt` on `POST /api/webhooks/erp` (`src/lib/automation/erp-once.ts`). Without them nothing changes | |
| A customer's answer the ERP did not take | `src/lib/automation/answer-retry.ts` sends the same body with the same `callback_id` for a day. A newer answer takes its place; if the ERP has asked about the order again since, a person decides | `source = erp-answer` |
| A payment the ERP took but could not put on the order | Finance finishes it in Houzs ERP (Finance, To do, "Already entered"). Every scheduled run asks the ERP (`POST /api/connect/payments/marks`) and copies the mark or its undo here (`erp-payments.ts` `copyErpMarks`). Connect has no button for it | Payments |
| A payment the ERP never took | Payments, "Already keyed in the ERP" (a mark in Connect only; `erp-payments-core.ts` `withKeyed`), or reopen, correct and confirm again | Payments |

A person closes the first and fourth in System Logs, Webhook deliveries ("I have dealt with it",
Super Admin). Each has its own light in the health report. Older ERP events are also
`processed = false`; they are only a log and must never be run again. Smokes:
`smoke-unfinished-deliveries.mjs`, `smoke-erp-repeats.mjs`.

## 7. Build phases

- **Phase 0 — Foundation (DONE):** repo, schema, DB, Houzs seed (8 members/org chart,
  63 fields, sample inbox + automation).
- **Phase 1 — Shell + Inbox + Contacts + org-chart RBAC:** app shell (nav = the modules),
  shared inbox (list/thread/compose/assign/tag/notes), contacts + custom-field panel,
  access layer. Demo transport (fake send/receive).
- **Phase 2 — Automation engine + builder:** node runtime + React-flow canvas + trigger
  catalog; port the delivery/amend/reminder flows.
- **Phase 3 — Campaigns + Dashboards:** broadcast wizard; spend/delivery/agent dashboards.
- **Phase 4 — Payments OCR + Driver events + WhatsApp Flows.**
- **Phase 5 — LIVE WhatsApp (Cloud API) + Postgres/ERP cutover + AI agent.**

## 8. Open decisions

- Prod hosting (same infra as ERP? separate?).
- ERP integration surface (shared Supabase Postgres vs. internal ERP API) — pick when
  Phase 5 starts.
- Auth (ERP SSO vs. own) — Phase 1 uses a dev member switcher.
