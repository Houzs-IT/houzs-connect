import { moduleChoices } from "@/lib/full-access";
import type { ChatViewer } from "@/lib/chat-recipients";
import { resolveModules, type Module } from "@/lib/module-access";
import { capabilities, isAdminRole } from "@/lib/permissions";

type Me = { id: string; companyId: string; role: string; departmentId: string | null; email: string; erpUserId: number | null };

/**
 * What deciding a person's notices needs to know about them: one read of the
 * company's role matrix, one of their module ticks. The layout passes the
 * modules it already has; the server actions do not have them.
 */
export async function noticeRights(me: Me, modules?: Module[]): Promise<{ viewer: ChatViewer; final: boolean; approver: boolean }> {
  const [has, mine] = await Promise.all([
    capabilities(me),
    modules ?? (me.role === "SUPER_ADMIN" ? resolveModules(me.role, []) : moduleChoices(me.companyId, me.email, me.erpUserId).then((c) => resolveModules(me.role, c))),
  ]);
  const final = has("approveFinal");
  return {
    viewer: { id: me.id, companyId: me.companyId, role: me.role, departmentId: me.departmentId, seeAll: isAdminRole(me.role) || has("seeAll"), inbox: mine.includes("inbox") },
    final,
    approver: final || has("approveDept"),
  };
}
