import { redirect } from "next/navigation";
import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { homeFor } from "@/lib/module-access";

export default async function Home() {
  if (!(await getCurrentMember())) redirect("/login");
  const mine = await myModules();
  redirect(mine.includes("inbox") ? "/inbox" : homeFor(mine));
}
