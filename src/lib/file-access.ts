// Who may open a file: the same people who may open the screen it is on.
//   - a chat's photo, video, voice note or document: the chat page (and who may
//     open that chat, lib/chat-read.ts);
//   - a payment receipt: the Payments page, Settings → Files, or the chat page;
//   - a file on Settings → Files: that page, or the chat page;
//   - a template's header file: the Settings → Templates page;
//   - a file in the staff chat: the Internal page (its route also checks the
//     person is a member of that channel).

import type { Module } from "@/lib/module-access";
import { myModules } from "@/lib/full-access";
import { ACCESS_UNREAD, AccessUnreadError } from "@/lib/saved-access";

/** The chat page's company rule (inbox/[id]/page.tsx). */
export function chatIsOfCompany(me: { companyId: string }, chatCompanyId: string): boolean {
  return chatCompanyId === me.companyId;
}

/** The chat page: the Inbox module (inbox/layout.tsx) and the company rule. */
export function mayOpenChatPage(me: { companyId: string }, modules: Module[], chatCompanyId: string): boolean {
  return modules.includes("inbox") && chatIsOfCompany(me, chatCompanyId);
}

export const NO_FILE_ACCESS = "You do not have access to this file. Ask an admin if you need it.";

/** The answer to send instead of the file, or null when this person may have it. */
export async function fileRefusal(allows: (modules: Module[]) => boolean | Promise<boolean>): Promise<Response | null> {
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" };
  let allowed: boolean;
  try {
    allowed = await allows(await myModules());
  } catch (e) {
    if (e instanceof AccessUnreadError) return new Response(ACCESS_UNREAD, { status: 503, headers });
    throw e;
  }
  return allowed ? null : new Response(NO_FILE_ACCESS, { status: 403, headers });
}
