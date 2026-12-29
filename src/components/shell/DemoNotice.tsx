"use client";

import { useEffect } from "react";
import { useToast } from "@/components/Toast";
import { DEMO_NOTHING_SENT, DEMO_NOTICE_COOKIE } from "@/lib/review-screens";

/** Says "nothing was sent" once, each time an action of the store review account sets the flag (lib/review-writes.ts). */
export function DemoNotice() {
  const toast = useToast();
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.cookie.includes(`${DEMO_NOTICE_COOKIE}=`)) return;
      document.cookie = `${DEMO_NOTICE_COOKIE}=; path=/; max-age=0`;
      toast(DEMO_NOTHING_SENT);
    }, 400);
    return () => clearInterval(id);
  }, [toast]);
  return null;
}
