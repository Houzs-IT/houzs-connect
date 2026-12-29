"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import {
  automation,
  automationRun as automationRunTable,
  automationVersion,
  channel as channelTable,
  company as companyTable,
  contact as contactTable,
} from "@/db/schema";
import {
  asGraph,
  isTriggerEvent,
  TRIGGER_EVENT_TO_TYPE,
  type AutomationVersionSnapshot,
  type FlowGraph,
  type TriggerEvent,
} from "@/lib/automation/types";
import { stepsWithoutTemplate } from "@/lib/automation/template-step";
import { attrs } from "@/lib/format";
import { fmt } from "@/lib/i18n/dict";
import { getDict } from "@/lib/i18n/server";
import {
  handleDriverEvent,
  handleErpWebhook,
  handleInboundMessage,
} from "@/lib/automation/dispatch";
import { startRun } from "@/lib/automation/engine";
import { getOrCreateConversation } from "@/lib/whatsapp/transport";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { can } from "@/lib/permissions";
import { myModules } from "@/lib/full-access";
import { demoNotice, nothingSent, reviewer } from "@/lib/review-writes";
import { isReviewEmail } from "@/lib/store-review";
import { loadTemplateStepOptions, type TemplateStepOptions } from "./template-options";

const MAX_VERSIONS = 10;

/** The Automations module (Settings → Access) and the Roles page's "Automations". */
async function mayAutomate(me: { companyId: string; role: string; email: string }) {
  // The store review account: its demo company's drafts; nothing is ever switched on or run.
  if (isReviewEmail(me.email)) return true;
  return (await myModules()).includes("automations") && (await can(me, "automations"));
}

/**
 * A signed-in member, and the automation must belong to their company.
 *
 * None of these actions checked anything. Publishing an automation makes it
 * fire on live customer events — sending WhatsApp messages and POSTing to the
 * owner's Google Apps Script endpoints — so "anyone who can POST can enable a
 * flow" was the most dangerous hole in the app.
 */
async function authorizeAutomation(automationId: string) {
  if (!automationId) return null;
  const me = (await reviewer()) ?? (await getCurrentMember());
  if (!me || !(await mayAutomate(me))) return null;
  const db = getDb();
  const row = await db.query.automation.findFirst({
    where: eq(automation.id, automationId),
  });
  if (!row || row.companyId !== me.companyId) return null;
  return { me, db, automation: row };
}

/**
 * Why this flow may not go live, or null. A "Send template" step nobody chose a template
 * on has nothing to send: the run stops there and the customer hears nothing. Asked
 * wherever a flow goes live or a live one changes (publish, the list's switch, an old
 * version brought back). A draft is saved as it is.
 */
async function templateRefusal(graph: FlowGraph, words: "noTemplate" | "noTemplateRestore" = "noTemplate") {
  const steps = stepsWithoutTemplate(graph);
  if (!steps.length) return null;
  return { ok: false as const, error: fmt((await getDict()).flow[words], { n: steps.length }), steps };
}

/**
 * Self-apply the version-history table at runtime. Connect ensures its `connect`
 * tables from the app (Hyperdrive → Supabase) rather than relying on a migration
 * file having run against the shared DB, so a fresh deploy is safe. Idempotent.
 */
async function ensureAutomationVersionTable() {
  const db = getDb();
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "connect"."automation_version" (
      "id" text PRIMARY KEY NOT NULL,
      "automation_id" text NOT NULL,
      "version" integer NOT NULL,
      "label" text,
      "status" text,
      "trigger_type" text,
      "trigger_config" jsonb,
      "graph" jsonb,
      "created_at" timestamp with time zone DEFAULT now() NOT NULL
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "automation_version_automation_idx"
    ON "connect"."automation_version" ("automation_id")
  `);
}

interface TriggerPayload {
  event: TriggerEvent;
  callbackId?: string;
  keywords?: string[];
}

interface SaveOptions {
  /** true → publish Live (status PUBLISHED, enabled); false → keep as Draft. */
  publish?: boolean;
  trigger?: TriggerPayload;
  label?: string;
}

async function snapshotVersion(
  automationId: string,
  version: number,
  label: string,
  status: string,
  triggerType: string,
  triggerConfig: unknown,
  graph: FlowGraph
) {
  const db = getDb();
  await ensureAutomationVersionTable();
  await db.insert(automationVersion).values({
    automationId,
    version,
    label,
    status,
    triggerType,
    triggerConfig: triggerConfig as object,
    graph: graph as unknown as object,
  });
  // Keep only the newest MAX_VERSIONS snapshots for this automation.
  const rows = await db
    .select({ id: automationVersion.id })
    .from(automationVersion)
    .where(eq(automationVersion.automationId, automationId))
    .orderBy(desc(automationVersion.createdAt));
  const stale = rows.slice(MAX_VERSIONS).map((r) => r.id);
  for (const id of stale) {
    await db.delete(automationVersion).where(eq(automationVersion.id, id));
  }
}

/**
 * Persist the edited flow graph (nodes + positions + edges), bump the version,
 * optionally publish Live vs keep Draft, sync the trigger onto the row so the
 * dispatch engine fires it, and record a version-history snapshot (last 10 kept).
 */
export async function saveAutomationGraph(
  automationId: string,
  graph: FlowGraph,
  opts: SaveOptions = {}
) {
  const auth = await authorizeAutomation(automationId);
  if (!auth) return { ok: false, version: null };
  const { db } = auth;
  // The demo company: Publish saves the draft and answers; it is never switched on.
  const held = isReviewEmail(auth.me.email) && !!opts.publish;
  if (isReviewEmail(auth.me.email)) opts = { ...opts, publish: false };
  const refusal = (opts.publish ?? auth.automation.enabled) ? await templateRefusal(asGraph(graph)) : null;
  if (refusal) return { ...refusal, version: null };

  const set: Record<string, unknown> = {
    graph,
    version: sql`${automation.version} + 1`,
  };
  // Anything else is a seed label, never a type dispatch matches (HC-0201).
  if (opts.trigger && isTriggerEvent(opts.trigger.event)) {
    set.triggerType = TRIGGER_EVENT_TO_TYPE[opts.trigger.event];
    set.triggerConfig = {
      event: opts.trigger.event,
      callbackId: opts.trigger.callbackId ?? "",
      keywords: opts.trigger.keywords ?? [],
    };
  }
  if (opts.publish != null) {
    set.status = opts.publish ? "PUBLISHED" : "DRAFT";
    set.enabled = opts.publish;
  }

  const [row] = await db
    .update(automation)
    .set(set)
    .where(eq(automation.id, automationId))
    .returning();

  if (row) {
    const label = opts.label ?? (opts.publish ? "Published" : "Saved as draft");
    await snapshotVersion(
      automationId,
      row.version,
      label,
      row.status,
      row.triggerType,
      row.triggerConfig,
      graph
    );
  }

  revalidatePath(`/automations/${automationId}`);
  revalidatePath("/automations");
  if (held) return { ...nothingSent, steps: [] as string[], version: null };
  return { ok: true, version: row?.version ?? null };
}

// ── Create / rename / duplicate / delete ───────────────────────────
//
// The list page could open and save an automation but could not make one,
// rename one, copy one or throw one away — the owner had no way to start
// anything without someone writing a row into the database for him.

const CREATABLE_TRIGGER_TYPES = new Set([
  "NEW_INCOMING_MESSAGE",
  "ACTION_CALLBACK",
  "WEBHOOK",
  "TAG_ADDED",
]);

/**
 * Create an empty automation (Draft, switched off) with its trigger already
 * configured, then open it in the builder.
 *
 * It is seeded with the single trigger node the engine needs as an entry point;
 * `startRun` bails out when a graph has no trigger, so an automation created
 * with an empty graph could never run at all.
 */
export async function createAutomation(formData: FormData) {
  const me = (await reviewer()) ?? (await getCurrentMember());
  if (!me || !(await mayAutomate(me))) return;

  const name = String(formData.get("name") ?? "").trim();
  if (!name) return;
  const triggerTypeRaw = String(formData.get("triggerType") ?? "NEW_INCOMING_MESSAGE");
  const triggerType = CREATABLE_TRIGGER_TYPES.has(triggerTypeRaw)
    ? triggerTypeRaw
    : "NEW_INCOMING_MESSAGE";
  const callbackId = String(formData.get("callbackId") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();

  const db = getDb();
  // Prefer the company's default WhatsApp number; fall back to its first one.
  const ch = await db.query.channel.findFirst({
    where: and(
      eq(channelTable.companyId, me.companyId),
      eq(channelTable.isDefault, true)
    ),
  });
  const fallback =
    ch ??
    (await db.query.channel.findFirst({
      where: eq(channelTable.companyId, me.companyId),
      orderBy: asc(channelTable.displayName),
    }));
  if (!fallback) return;

  const event = triggerType as TriggerEvent;
  const graph: FlowGraph = {
    nodes: [
      {
        id: `n_trigger_${Math.random().toString(36).slice(2, 8)}`,
        type: "trigger",
        data: { event, callbackId, keywords: [] },
        x: 80,
        y: 120,
      },
    ],
    edges: [],
  };

  const [row] = await db
    .insert(automation)
    .values({
      companyId: me.companyId,
      channelId: fallback.id,
      name,
      description: description || null,
      triggerType,
      triggerConfig: { event, callbackId, keywords: [] },
      status: "DRAFT",
      enabled: false,
      graph: graph as unknown as object,
    })
    .returning();
  if (!row) return;

  await snapshotVersion(
    row.id,
    row.version,
    "Created",
    row.status,
    row.triggerType,
    row.triggerConfig,
    graph
  );

  revalidatePath("/automations");
  redirect(`/automations/${row.id}`);
}

/** Rename an automation and edit the note shown under its name. */
export async function renameAutomation(
  automationId: string,
  name: string,
  description: string
) {
  const auth = await authorizeAutomation(automationId);
  if (!auth) return { ok: false as const, error: "not found" };
  const clean = name.trim();
  if (!clean) return { ok: false as const, error: "A name is required" };
  await auth.db
    .update(automation)
    .set({ name: clean, description: description.trim() || null })
    .where(eq(automation.id, automationId));
  revalidatePath(`/automations/${automationId}`);
  revalidatePath("/automations");
  return { ok: true as const };
}

/**
 * Copy an automation, graph and all, as a switched-off Draft. The copy is never
 * live even when the original is — duplicating a flow must not double every
 * message a customer receives.
 */
export async function duplicateAutomation(automationId: string) {
  const auth = await authorizeAutomation(automationId);
  if (!auth) return { ok: false as const, error: "not found" };
  const src = auth.automation;
  const graph = asGraph(src.graph);

  const [row] = await auth.db
    .insert(automation)
    .values({
      companyId: src.companyId,
      channelId: src.channelId,
      name: `${src.name} (copy)`,
      description: src.description,
      triggerType: src.triggerType,
      triggerConfig: (src.triggerConfig ?? {}) as object,
      status: "DRAFT",
      enabled: false,
      graph: graph as unknown as object,
    })
    .returning();
  if (!row) return { ok: false as const, error: "could not copy" };

  await snapshotVersion(
    row.id,
    row.version,
    `Copied from ${src.name}`,
    row.status,
    row.triggerType,
    row.triggerConfig,
    graph
  );

  revalidatePath("/automations");
  return { ok: true as const, id: row.id };
}

/**
 * Delete an automation and everything hanging off it. `automation_run` and
 * `automation_version` reference the automation by a plain text column with no
 * database cascade, so both are cleared here — otherwise every delete leaves
 * orphan rows behind forever.
 */
export async function deleteAutomation(automationId: string) {
  const auth = await authorizeAutomation(automationId);
  if (!auth) return { ok: false as const, error: "not found" };
  await ensureAutomationVersionTable();
  const { db } = auth;
  await db
    .delete(automationVersion)
    .where(eq(automationVersion.automationId, automationId));
  await db
    .delete(automationRunTable)
    .where(eq(automationRunTable.automationId, automationId));
  await db.delete(automation).where(eq(automation.id, automationId));
  revalidatePath("/automations");
  return { ok: true as const };
}

/**
 * Publish (Live) or unpublish (Draft) an automation.
 *
 * This existed and was authorised, but nothing in the app ever called it —
 * there was no publish control anywhere, which is why every imported flow was
 * still stuck in Draft. The button is now on the automations list and in the
 * builder toolbar, both behind a confirmation that names the trigger.
 */
export async function setAutomationEnabled(automationId: string, enabled: boolean) {
  const auth = await authorizeAutomation(automationId);
  if (!auth) return { ok: false as const, error: "not found" };
  const { db } = auth;
  if (enabled && isReviewEmail(auth.me.email)) return { ...nothingSent, steps: [] as string[] };
  const refusal = enabled ? await templateRefusal(asGraph(auth.automation.graph)) : null;
  if (refusal) return refusal;
  await db
    .update(automation)
    .set({ enabled, status: enabled ? "PUBLISHED" : "DRAFT" })
    .where(eq(automation.id, automationId));
  revalidatePath(`/automations/${automationId}`);
  revalidatePath("/automations");
  return { ok: true as const, enabled };
}

/**
 * What the "Send template" step's panel offers: the approved templates this company works
 * with, and the contact fields their blanks can be filled from. Changes nothing.
 */
export async function listStepTemplates(): Promise<TemplateStepOptions> {
  // The store review account: loadTemplateList gives it invented templates.
  const me = (await reviewer()) ?? (await getCurrentMember());
  if (!me || !(await mayAutomate(me))) return { ok: false };
  return loadTemplateStepOptions(me.companyId);
}

/** The last 10 saved snapshots for the history dialog (newest first). */
export async function listAutomationVersions(
  automationId: string
): Promise<AutomationVersionSnapshot[]> {
  if (!(await authorizeAutomation(automationId))) return [];
  await ensureAutomationVersionTable();
  const db = getDb();
  const rows = await db
    .select()
    .from(automationVersion)
    .where(eq(automationVersion.automationId, automationId))
    .orderBy(desc(automationVersion.createdAt))
    .limit(MAX_VERSIONS);
  return rows.map((r) => {
    const graph = asGraph(r.graph);
    return {
      id: r.id,
      version: r.version,
      label: r.label ?? "Snapshot",
      status: r.status,
      graph,
      triggerType: r.triggerType,
      createdAt: r.createdAt.toISOString(),
      nodeCount: graph.nodes.length,
    };
  });
}

/**
 * Restore a snapshot: write its graph back onto the automation as a new version
 * (and record the restore itself as a snapshot so history stays append-only).
 */
export async function restoreAutomationVersion(
  automationId: string,
  versionId: string
) {
  const auth = await authorizeAutomation(automationId);
  if (!auth) return { ok: false as const, error: "not found" };
  await ensureAutomationVersionTable();
  const db = getDb();
  const snap = await db.query.automationVersion.findFirst({
    where: and(
      eq(automationVersion.id, versionId),
      eq(automationVersion.automationId, automationId)
    ),
  });
  if (!snap) return { ok: false as const, error: "That saved version is no longer there. Reload the page." };

  const graph = asGraph(snap.graph);
  // It goes onto the automation as it stands: a live one runs the old version at once.
  const refusal = auth.automation.enabled ? await templateRefusal(graph, "noTemplateRestore") : null;
  if (refusal) return refusal;
  const set: Record<string, unknown> = {
    graph,
    version: sql`${automation.version} + 1`,
  };
  if (snap.triggerType) set.triggerType = snap.triggerType;
  if (snap.triggerConfig != null) set.triggerConfig = snap.triggerConfig;

  const [row] = await db
    .update(automation)
    .set(set)
    .where(eq(automation.id, automationId))
    .returning();

  if (row) {
    await snapshotVersion(
      automationId,
      row.version,
      `Restored v${snap.version}`,
      row.status,
      row.triggerType,
      row.triggerConfig,
      graph
    );
  }

  revalidatePath(`/automations/${automationId}`);
  revalidatePath("/automations");
  return { ok: true as const, version: row?.version ?? null };
}

// A stable demo contact used by the "Test run" button so repeated tests reuse one
// conversation instead of spawning throwaways. Seeded with a few order attributes
// so {{variables}} in the flow interpolate to something readable.
const TEST_CONTACT_PHONE = "60000000000";
const TEST_CONTACT_ATTRS: Record<string, string> = {
  ref_1: "TEST-0001",
  delivery_date_1: "2026/08/15",
  amount: "1200",
  order_total: "1200",
};

/**
 * Fire this automation once against a demo test contact and jump to the resulting
 * conversation so the builder can SEE the flow run. Invokes the same dispatch seam
 * the ERP/driver webhooks use (so ACTION_CALLBACK / WEBHOOK resolution is exercised
 * for real); if that seam fires nothing (e.g. the automation is still a Draft, so
 * the webhook filter skips it), it falls back to running this automation directly
 * so the test always produces a visible result.
 */
export async function testRunAutomation(automationId: string) {
  const authed = await authorizeAutomation(automationId);
  if (!authed) return;
  if (isReviewEmail(authed.me.email)) return demoNotice();
  const db = getDb();
  const auto = authed.automation;
  const company = await db.query.company.findFirst({
    where: eq(companyTable.id, auto.companyId),
  });
  if (!company) return;

  // Ensure the demo contact exists for this company (idempotent).
  let contact = await db.query.contact.findFirst({
    where: and(
      eq(contactTable.companyId, auto.companyId),
      eq(contactTable.phone, TEST_CONTACT_PHONE)
    ),
  });
  if (!contact) {
    [contact] = await db
      .insert(contactTable)
      .values({
        companyId: auto.companyId,
        phone: TEST_CONTACT_PHONE,
        name: "Test Contact",
        source: "test-run",
        attributes: { ...TEST_CONTACT_ATTRS },
      })
      .returning();
  } else {
    contact = (
      await db
        .update(contactTable)
        .set({ attributes: { ...TEST_CONTACT_ATTRS, ...attrs(contact.attributes) } })
        .where(eq(contactTable.id, contact.id))
        .returning()
    )[0];
  }

  const cfg = (auto.triggerConfig ?? {}) as { callbackId?: string };
  let fired = 0;

  // Exercise the real dispatch handler for the automation's trigger type.
  switch (auto.triggerType) {
    case "ACTION_CALLBACK": {
      const callbackId = cfg.callbackId || auto.name;
      const res = await handleErpWebhook({
        companySlug: company.slug,
        phone: TEST_CONTACT_PHONE,
        name: "Test Contact",
        automation: callbackId,
        attributes: { ...TEST_CONTACT_ATTRS, status: callbackId },
      });
      fired = "runs" in res ? (res.runs?.length ?? 0) : 0;
      break;
    }
    case "WEBHOOK": {
      const res = await handleErpWebhook({
        companySlug: company.slug,
        phone: TEST_CONTACT_PHONE,
        name: "Test Contact",
        automation: auto.name,
        attributes: { ...TEST_CONTACT_ATTRS },
      });
      fired = "runs" in res ? (res.runs?.length ?? 0) : 0;
      break;
    }
    case "DRIVER_EVENT": {
      const res = await handleDriverEvent({
        companySlug: company.slug,
        phone: TEST_CONTACT_PHONE,
        event: "EN_ROUTE",
        driverName: "Demo Driver",
        carPlate: "TEST 1234",
        eta: "30 mins",
      });
      fired = res.ok ? (res.runs?.length ?? 0) : 0;
      break;
    }
    case "NEW_INCOMING_MESSAGE": {
      const res = await handleInboundMessage(contact.id, { text: "test" }, auto.channelId);
      fired = res.started + res.resumed;
      break;
    }
    default:
      break;
  }

  // Fallback: run THIS automation directly if the webhook filter fired nothing
  // (Draft/disabled, or a trigger type without a simple simulation).
  if (fired === 0) await startRun(automationId, contact.id);

  const convo = await getOrCreateConversation(auto.channelId, contact.id);
  revalidatePath(`/inbox/${convo.id}`);
  redirect(`/inbox/${convo.id}`);
}
