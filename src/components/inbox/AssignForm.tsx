"use client";

import { assignConversation } from "@/app/actions";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { useChatAction } from "./useChatAction";

type Named = { id: string; name: string };

/** What to say once a chat is given to someone, or to a department. */
export function useAssign(members: Named[], departments: Named[]) {
  const s = useShell().t.service;
  const run = useChatAction();
  return (fd: FormData) => {
    const agent = fd.get("assignedAgentId");
    const dept = fd.get("assignedDepartmentId");
    const name = (list: Named[], id: FormDataEntryValue) => list.find((x) => x.id === id)?.name ?? "";
    const said =
      agent !== null
        ? agent ? fmt(s.chatAssigned, { name: name(members, agent) }) : s.chatUnassigned
        : dept ? fmt(s.chatDepartment, { name: name(departments, dept) }) : s.chatNoDepartment;
    return run(assignConversation, fd, said);
  };
}

/** A form that assigns the chat; `children` is the person or department picker. */
export function AssignForm({
  conversationId,
  members = [],
  departments = [],
  className,
  children,
}: {
  conversationId: string;
  members?: Named[];
  departments?: Named[];
  className?: string;
  children: React.ReactNode;
}) {
  const assign = useAssign(members, departments);
  return (
    <form
      action={async (fd) => {
        await assign(fd);
      }}
      className={className}
    >
      <input type="hidden" name="conversationId" value={conversationId} />
      {children}
    </form>
  );
}
