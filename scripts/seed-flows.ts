// Seed / update the rebuilt WS-A conversation flows (decision B) into
// connect.automation, per company (lib/automation/flows: COMPANY_FLOW_SETS).
// Standalone (tsx), connects via .dev.vars DATABASE_URL like the other scripts.
//
//   pnpm db:seed:flows                             # every company set
//   pnpm db:seed:flows --company 2990              # just one company (by slug)
//   pnpm db:seed:flows --company 2990 --dry-run    # report only, write nothing
//   pnpm db:seed:flows --new-only                  # insert missing flows, leave existing ones alone
//
// IDEMPOTENT and NON-destructive: it never wipes and never creates contacts or
// sends anything. Flows and their forms are upserted by (companyId, name):
//   - new            -> inserted as DRAFT / disabled (the owner publishes later),
//                       UNLESS the company's set is marked `enabled` (The Conts),
//                       which inserts PUBLISHED / enabled so the ERP can fire it.
//                       A flow marked `draft` stays DRAFT / disabled even there.
//   - already there  -> graph / copy / trigger refreshed, version bumped, but
//                       status + enabled are LEFT ALONE so re-seeding to ship new
//                       flow content never silently unpublishes a live flow (and
//                       never re-enables one the owner has since disabled).
//                       With --new-only it is not touched at all, so adding a
//                       flow does not overwrite one edited in the Connect UI.
// A service-line copy (SeedFlow.line "service", e.g. "Service Driver Info") is
// inserted on the number the company's Service Arrangement flow sends from, and
// in that flow's published state — the after-sales line where it is live, the
// default number as a draft in a fresh environment. Insert only, like the rest:
// a re-seed never moves an existing flow to another number.
// A silent flow (SeedFlow.silent, flows/stageSignals.ts) sends the customer
// nothing and is inserted PUBLISHED / enabled.
// Unlike seed.ts this is safe to run against a live database; it only writes
// definitions, so there is no LIVE refusal. Note the refresh: re-seeding a
// company overwrites its seeded graphs with the code's, so pass --company to
// touch only the company you mean to.
import { and, eq } from "drizzle-orm";
import { scriptDb } from "./_env";
import { automation, channel, company, form, member } from "../src/db/schema";
import {
  COMPANY_FLOW_SETS,
  graphForCompany,
  serviceArrangementFlow,
  templateGaps,
  validateGraph,
  type SeedForm,
} from "../src/lib/automation/flows";
import type { FlowGraph } from "../src/lib/automation/types";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function upsertForm(
  db: ReturnType<typeof scriptDb>["db"],
  companyId: string,
  f: SeedForm,
  dryRun: boolean
): Promise<string> {
  const existing = await db.query.form.findFirst({
    where: and(eq(form.companyId, companyId), eq(form.name, f.name)),
  });
  if (dryRun) return existing?.id ?? `(new form "${f.name}")`;
  if (existing) {
    // Keep status + metaFlowId: a published form keeps its Meta flow id.
    await db.update(form).set({ fields: f.fields }).where(eq(form.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(form)
    .values({ companyId, name: f.name, status: "draft", fields: f.fields })
    .returning();
  return row.id;
}

/**
 * Resolve any `assign` node that names an agent (`data.assignToName`) to this
 * company's member id. The id is not known when the flow is authored and differs
 * per company (one member row per company), so the graph carries the name and the
 * seed — which runs against the real DB — looks it up. Matches an ACTIVE member by
 * name (case-insensitive) within the company; 0 or >1 matches leaves the node
 * unassigned with a warning (not an error), so the flow still ships.
 */
async function resolveAssignees(
  db: ReturnType<typeof scriptDb>["db"],
  companyId: string,
  companyName: string,
  graph: FlowGraph
): Promise<void> {
  const pending = graph.nodes.filter(
    (n) => n.type === "assign" && typeof n.data?.assignToName === "string"
  );
  if (pending.length === 0) return;
  const members = await db.query.member.findMany({
    where: and(eq(member.companyId, companyId), eq(member.active, true)),
  });
  for (const node of pending) {
    const name = String(node.data!.assignToName).trim();
    delete node.data!.assignToName;
    const hits = members.filter((m) => m.name.trim().toLowerCase() === name.toLowerCase());
    if (hits.length === 1) {
      node.data!.memberId = hits[0].id;
    } else {
      console.warn(
        `    ! assign: ${hits.length === 0 ? "no" : hits.length} active member(s) named "${name}" in ${companyName} — left unassigned`
      );
    }
  }
}

async function main() {
  const { db, sql } = scriptDb();
  const only = arg("company");
  const dryRun = process.argv.includes("--dry-run");
  const newOnly = process.argv.includes("--new-only");
  console.log(`Seeding rebuilt WS-A flows${only ? ` for "${only}"` : ""}${newOnly ? " (new flows only)" : ""}${dryRun ? " (DRY RUN — nothing written)" : ""}…`);

  // Ensure form.meta_flow_id exists (migration 0009). The Drizzle migrate runner
  // can't create its tracking table in the connect schema (owned by
  // houzs_connect), so apply this one column here — idempotently, as the owner
  // role we inherit. Drizzle selects all form columns, so without it the form
  // upsert's query references a column that isn't there yet.
  if (!dryRun) await sql`ALTER TABLE connect.form ADD COLUMN IF NOT EXISTS meta_flow_id text`;

  // Each company gets only its own set — Hookka (manufacturing) and The Conts
  // have none, so they never receive delivery flows.
  const sets = COMPANY_FLOW_SETS.filter((s) => !only || s.slug === only);
  if (sets.length === 0) {
    console.log(`No flow set for "${only}". Known: ${COMPANY_FLOW_SETS.map((s) => s.slug).join(", ")}`);
    await sql.end();
    return;
  }

  let inserted = 0;
  let updated = 0;
  let skipped = 0;

  for (const set of sets) {
    const co = await db.query.company.findFirst({ where: eq(company.slug, set.slug) });
    if (!co) {
      console.log(`- "${set.slug}": no such company in connect.company, skipping`);
      continue;
    }
    // An automation needs a channel to send from. Prefer the default channel. A flow
    // that starts on a customer's message starts only for messages to that number.
    const channels = await db.query.channel.findMany({ where: eq(channel.companyId, co.id) });
    const ch = channels.find((c) => c.isDefault) ?? channels[0];
    if (!ch) {
      console.log(`- ${co.name}: no channel, skipping`);
      continue;
    }
    console.log(`${co.name} → sends from ${ch.phone}`);
    // What a new service-line copy takes on: read once, before this run inserts
    // anything, so a fresh environment (Service Arrangement itself still a draft
    // being inserted now) gives the default number and a draft.
    const serviceAnchor = await db.query.automation.findFirst({
      where: and(eq(automation.companyId, co.id), eq(automation.name, serviceArrangementFlow.name)),
    });
    const serviceChannel = channels.find((c) => c.id === serviceAnchor?.channelId) ?? ch;
    const serviceLive = serviceAnchor?.enabled === true && serviceAnchor.status === "PUBLISHED";

    for (const flow of set.flows) {
      // 1) Upsert this flow's forms for this company, collecting their ids.
      const formIds: Record<string, string> = {};
      for (const f of flow.forms) {
        formIds[f.key] = await upsertForm(db, co.id, f, dryRun);
      }

      // 2) Build, swap in this company's templates, validate. A broken graph —
      //    or one that would send another company's branded template — is
      //    never written.
      const graph = graphForCompany(flow.build(formIds), set);
      // Turn any assign node's agent name into this company's member id (reads the
      // real DB; safe in dry-run). Does nothing for flows without an assign node.
      await resolveAssignees(db, co.id, co.name, graph);
      const problems = [
        ...validateGraph(graph),
        ...templateGaps(graph, set).map((t) => `template "${t}" has no ${set.slug} copy and is not brand-free`),
      ];
      if (problems.length > 0) {
        console.error(`- ${co.name}: "${flow.name}" INVALID, skipped:`);
        for (const p of problems) console.error(`    * ${p}`);
        skipped++;
        continue;
      }
      const templates = [
        ...new Set(graph.nodes.filter((n) => n.type === "send_template").map((n) => n.data?.templateName)),
      ].join(", ");

      // 3) Upsert the automation by (companyId, name).
      const existing = await db.query.automation.findFirst({
        where: and(eq(automation.companyId, co.id), eq(automation.name, flow.name)),
      });
      if (existing && newOnly) {
        console.log(`- ${co.name}: left "${flow.name}" as it is (--new-only)`);
        continue;
      }
      if (existing) {
        if (!dryRun) {
          await db
            .update(automation)
            .set({
              description: flow.description,
              triggerType: flow.triggerType,
              triggerConfig: flow.triggerConfig,
              graph,
              version: (existing.version ?? 1) + 1,
              // status + enabled deliberately untouched.
            })
            .where(eq(automation.id, existing.id));
        }
        updated++;
        console.log(`- ${co.name}: ${dryRun ? "would update" : "updated"} "${flow.name}" (v${(existing.version ?? 1) + 1})${templates ? ` [${templates}]` : ""}`);
      } else {
        // Most sets insert DRAFT/disabled (owner publishes later); a set marked
        // `enabled` (The Conts) inserts PUBLISHED/enabled so the ERP can fire it
        // by name straight away, except a flow marked `draft`. Insert only — re-seeds never touch these two.
        const onServiceLine = flow.line === "service";
        const enabled = flow.silent ? true : flow.draft ? false : onServiceLine ? serviceLive : (set.enabled ?? false);
        const sendFrom = onServiceLine ? serviceChannel : ch;
        if (!dryRun) {
          await db.insert(automation).values({
            companyId: co.id,
            channelId: sendFrom.id,
            name: flow.name,
            description: flow.description,
            triggerType: flow.triggerType,
            triggerConfig: flow.triggerConfig,
            status: enabled ? "PUBLISHED" : "DRAFT",
            enabled,
            graph,
          });
        }
        inserted++;
        const stateLabel = enabled ? "PUBLISHED, enabled" : "DRAFT, disabled";
        console.log(`- ${co.name}: ${dryRun ? "would insert" : "inserted"} "${flow.name}" (${stateLabel}, from ${sendFrom.phone})${templates ? ` [${templates}]` : ""}`);
      }
    }
  }

  console.log(`Done${dryRun ? " (dry run)" : ""}. inserted=${inserted} updated=${updated} skipped=${skipped}`);
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
