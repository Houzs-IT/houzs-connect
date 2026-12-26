import { redirect } from "next/navigation";
import { ShellProvider } from "@/components/shell/ShellProvider";
import { getLang } from "@/lib/i18n/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getCurrentMember } from "@/lib/current-member";
import { resetLinks } from "@/lib/reset-links";
import { LoginView } from "./LoginView";

/** Sign-in: the language comes from the same cookie as the rest of the app. */
export default async function LoginPage({ searchParams }: { searchParams: Promise<{ request?: string; signout?: string }> }) {
  // /login?request=1 is the link handed out by Settings → Team → Invite person.
  const { request, signout } = await searchParams;
  // A home-screen icon or a restored tab often reopens on this address. Someone still signed in
  // goes straight in: showing them the form looks like being signed out every time.
  if (request !== "1" && signout !== "unfinished" && (await getCurrentMember())) redirect("/");
  return (
    <ShellProvider lang={await getLang()} menuCollapsed={false}>
      <LoginView openRequest={request === "1"} signOutUnfinished={signout === "unfinished"} resetLinks={resetLinks(getCloudflareContext().env)} />
    </ShellProvider>
  );
}
