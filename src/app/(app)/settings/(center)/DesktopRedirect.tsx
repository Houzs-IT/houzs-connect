"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/** On a wide screen only (the menu is already beside the page), go on to `to`; a phone stays for the list. */
export function DesktopRedirect({ to }: { to: string }) {
  const router = useRouter();
  useEffect(() => {
    if (window.matchMedia("(min-width: 768px)").matches) router.replace(to);
  }, [router, to]);
  return null;
}
