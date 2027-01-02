"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { watchDay } from "@/lib/new-day";

/** A dashboard left open overnight asks for the new day's figures, so its period ends today. */
export function NewDayRefresh({ day }: { day: string }) {
  const router = useRouter();
  useEffect(() => watchDay(day, () => router.refresh()), [day, router]);
  return null;
}
