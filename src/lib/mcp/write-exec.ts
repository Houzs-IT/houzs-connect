// The lookups the named write tools need to turn what a person says into ids
// (write-actions.ts LookupPort), all limited to the person's company. Nothing
// here writes: since 2026-12-13 every write goes through the catalog and runs
// the app's own server action as the person (write-registry.ts).
// Imports no "use server" module (scripts/smoke-mcp.mjs walks the imports).

import { and, asc, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact, department, member, tag } from "@/db/schema";
import { bypassReadCache } from "@/db/fresh";
import { authorizeConversationFor } from "@/lib/inbox-writes";
import type { LookupPort } from "./write-actions";
import { tagCompanyId } from "@/lib/tag-scope";

export function connectExec(db: DB, me: { id: string; companyId: string }): LookupPort {
  return {
    async conversation(id) {
      const c = await authorizeConversationFor(db, me, id);
      if (!c) return null;
      return {
        id: c.id,
        status: c.status,
        contactId: c.contactId,
        contactBlocked: !!c.contact.blocked,
        windowExpiresAt: c.windowExpiresAt ? c.windowExpiresAt.toISOString() : null,
        assignedAgentId: c.assignedAgentId ?? null,
        assignedDepartmentId: c.assignedDepartmentId ?? null,
      };
    },
    async members() {
      const r = await db
        .select({ id: member.id, name: member.name, email: member.email })
        .from(member)
        .where(and(eq(member.companyId, me.companyId), eq(member.active, true)))
        .orderBy(asc(member.name));
      return r.map((m) => ({ id: m.id, name: m.name, email: m.email ?? "" }));
    },
    async departments() {
      return db.select({ id: department.id, name: department.name }).from(department).where(eq(department.companyId, me.companyId)).orderBy(asc(department.name));
    },
    async tags() {
      return db.select({ id: tag.id, name: tag.name }).from(tag).where(eq(tag.companyId, await tagCompanyId(db, me.companyId))).orderBy(asc(tag.name));
    },
    async contact(id) {
      const c = await db.query.contact.findFirst({ where: and(eq(contact.id, id), eq(contact.companyId, me.companyId), bypassReadCache()) });
      if (!c) return null;
      const a = (c.attributes ?? {}) as Record<string, unknown>;
      return { id: c.id, name: c.name || c.phone || "the contact", remarks: typeof a.remarks === "string" ? a.remarks : "" };
    },
  };
}
