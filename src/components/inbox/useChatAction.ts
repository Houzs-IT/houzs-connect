"use client";

import { useCallback } from "react";
import { unstable_rethrow } from "next/navigation";
import { useShell } from "@/components/shell/ShellProvider";
import { useToast } from "@/components/Toast";

type ChatAction = (fd: FormData) => Promise<boolean>;

/**
 * Runs one of the inbox's own server actions and says what happened. "Done" is
 * said only when the server did it: it answers false for a refusal (another
 * company's chat, a right the role lacks) and throws when it could not be
 * reached.
 */
export function useChatAction() {
  const s = useShell().t.service;
  const toast = useToast();
  return useCallback(
    async (action: ChatAction, fields: FormData | Record<string, string>, done: string, refused?: string): Promise<boolean> => {
      let fd: FormData;
      if (fields instanceof FormData) fd = fields;
      else {
        fd = new FormData();
        for (const [k, v] of Object.entries(fields)) fd.set(k, v);
      }
      try {
        const ok = await action(fd);
        if (ok) toast(done);
        else toast(refused ?? s.chatNotAllowed, "error");
        return ok;
      } catch (e) {
        unstable_rethrow(e); // signed out: the redirect to /login is not a failure
        toast(s.chatNotSaved, "error");
        return false;
      }
    },
    [s, toast]
  );
}
