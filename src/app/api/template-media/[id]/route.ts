import { getDb } from "@/db/client";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { fileRefusal } from "@/lib/file-access";
import { storedHeaderFile } from "@/lib/whatsapp/templateMedia";
import { templateFileVisible } from "./scope";
import { contentDisposition, sandboxHeaders } from "@/lib/whatsapp/media-limits";

const notFound = () =>
  new Response("Not found", { status: 404, headers: { "cache-control": "private, no-store" } });

/**
 * A template's stored header file (lib/whatsapp/templateMedia.ts), for the
 * Templates page preview. Signed-in staff with that page whose company
 * sees the template on it (scope.ts): Meta never fetches this, the
 * send path uploads the file to WhatsApp itself. With a `?v=` matching the
 * stored file the answer is cached for a year (a new file is a new URL).
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response("Unauthorized", { status: 401 });
  const { id } = await params;
  const refused = await fileRefusal((mods) => mods.includes("settings"));
  if (refused) return refused;
  try {
    const file = await storedHeaderFile(getDb(), id);
    if (!file || !(await templateFileVisible(getDb(), me.companyId, id))) return notFound();
    const current = new URL(req.url).searchParams.get("v") === String(file.updatedAt.getTime());
    return new Response(file.bytes, {
      headers: {
        // Only JPEG, PNG or PDF: the upload actions refuse anything else.
        "content-type": file.mimeType,
        "content-disposition": contentDisposition("inline", file.fileName),
        "cache-control": current ? "private, max-age=31536000, immutable" : "private, no-cache",
        "x-content-type-options": "nosniff",
        ...sandboxHeaders(file.mimeType),
      },
    });
  } catch (e) {
    console.warn("[template-media] read failed:", e);
    return notFound();
  }
}
