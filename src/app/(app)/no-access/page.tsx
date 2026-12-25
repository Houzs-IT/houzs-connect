import Link from "next/link";
import { getLang } from "@/lib/i18n/server";
import { DICTS } from "@/lib/i18n/dict";
import { isModule } from "@/lib/module-access";
import { noAccessWords } from "./words";

/** What a person sees at a page they have no right to: the page's name and whom to ask. Never an empty page. */
export default async function NoAccessPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const { page } = await searchParams;
  const lang = await getLang();
  const w = noAccessWords(lang, isModule(page) ? DICTS[lang].nav[page] : null, page === "admin");
  return (
    <div className="mx-auto max-w-[420px] p-8 text-center" data-testid="no-access">
      <h1 className="text-[16px] font-semibold text-[var(--color-ink)]">{w.title}</h1>
      <p className="mt-2 text-[13px] text-[var(--color-muted)]">{w.ask}</p>
      <Link href="/" className="mt-4 inline-block text-[13px] font-semibold underline">
        {w.back}
      </Link>
    </div>
  );
}
