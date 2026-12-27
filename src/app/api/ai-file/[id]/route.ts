import { getDb } from "@/db/client";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { approvalFile } from "@/lib/ai-drafts";
import { contentDisposition, sandboxHeaders } from "@/lib/whatsapp/media-limits";

const notFound = () => new Response("Not found", { status: 404, headers: { "cache-control": "private, no-store" } });

/**
 * The file waiting on an AI draft or AI action, by the APPROVAL's id, so the
 * person sees exactly what would go out before they approve it. Only someone
 * who may decide that approval (lib/ai-drafts.ts approvalFile).
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response("Unauthorized", { status: 401 });
  try {
    const f = await approvalFile(getDb(), me, (await params).id);
    if (!f) return notFound();
    return new Response(f.bytes, {
      headers: {
        // Only JPEG, PNG or PDF: attach_file checks the content itself.
        "content-type": f.mime,
        "content-disposition": contentDisposition("inline", f.name),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        ...sandboxHeaders(f.mime),
      },
    });
  } catch (e) {
    console.warn("[ai-file] read failed:", e);
    return notFound();
  }
}
