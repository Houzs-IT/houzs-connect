import { authenticate, unauthorized } from "@/lib/api-keys";
import { sendApiMessage, type ApiMessage } from "@/lib/api-messages";

/**
 * POST /api/v1/messages — send an approved template to an existing contact.
 *
 *   { "phone": "60123456789", "template": "delivery_date_confirm",
 *     "language": "en", "params": ["Wong", "znt5961"], "body": "optional text shown in the inbox" }
 *
 * Templates only: outside the 24-hour window Meta refuses anything else, and a
 * system sending on its own is by definition business-initiated. The contact
 * must already exist in this company; blocked contacts are refused.
 *
 * Nothing was sent on either of these, and a caller treats them differently:
 *   409  refused; the same request gets the same answer.
 *   503  the customer has marketing switched off and WhatsApp's template list
 *        could not be read; send again after `Retry-After` seconds.
 */
export async function POST(req: Request) {
  const auth = await authenticate(req);
  if (!auth) return unauthorized();
  let input: ApiMessage;
  try {
    input = await req.json();
  } catch {
    return Response.json({ error: "Send a JSON body." }, { status: 400 });
  }
  return sendApiMessage(auth.companyId, input);
}
