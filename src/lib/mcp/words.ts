// What a person reads on a card: field names and values in the screens' own words. Pure. Action ids, field keys and
// read paths travel in the answer's own fields, never on a card.
import { whenWords } from "@/app/(app)/campaigns/spec";
import { oneLine } from "./safe-text";

type Obj = Record<string, unknown>;

const LABELS: Record<string, string> = {
  id: "Record", ids: "Records", conversationId: "Chat", contactId: "Customer", contactIds: "Customers", assignedAgentId: "Assigned to", assignedTo: "Assigned to",
  assignedDepartmentId: "Department", departmentId: "Department", memberId: "Colleague", memberIds: "Colleagues", reportsTo: "Reports to", tagId: "Tag", tagName: "Tag",
  body: "Message", kind: "Type", orderRef: "Order number", referenceNo: "Reference number", templateName: "Template", templateId: "Template", templateLang: "Language",
  templateBody: "Message", scheduleAt: "Send time", requiresApproval: "Needs approval", optIn: "Agreed to messages", opts: "Options", cc: "Copy to", spec: "Message and audience",
  triggerType: "What starts it", graph: "Flow steps", params: "Blanks", vertical: "Business category", fileId: "File", messageId: "Message", channelId: "Number",
  phoneId: "Number", paymentId: "Payment", campaignId: "Campaign", automationId: "Automation", dripId: "Drip", runId: "Run", formId: "Form", versionId: "Version",
  keepId: "Is kept", mergeId: "Goes away", parentId: "Under", replyTo: "Reply to", otherId: "Other person", callbackId: "Callback", cols: "Columns",
  page_url: "Page", occurred_at: "Time", lastMessageAt: "Last message", createdAt: "Created", updatedAt: "Last changed", windowExpiresAt: "Reply window ends",
  customerPhone: "Customer phone", memberCount: "People", slipImage: "Slip image", erp: "ERP",
};

export function label(key: string): string {
  if (key.includes(".")) return key.split(".").map(label).join(", ");
  if (LABELS[key]) return LABELS[key];
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").replace(/ (id|at)$/i, "").toLowerCase().trim();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

/** Keys whose value is one of the app's own codes, not text somebody typed. */
const CODE_KEY = /^(status|state|kind|type|role|category|priority|stage|method|source|direction|triggerType|capability|module|vertical|action)$/i;
const CODE_VALUE = /^([A-Z]+(_[A-Z]+)*|[a-z]+(_[a-z]+)*)$/;
const PAIRS: Record<string, string> = { "kind:reply": "Reply to the customer", "kind:note": "Staff-only note" };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** One value. Text somebody typed stays quoted and whole, so a line break in it can never pass for a card line. */
export function say(value: unknown, key = "", depth = 0): string {
  if (value === undefined) return "(not shown)";
  if (value === null || value === "") return "(empty)";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return String(value);
  if (value instanceof Date) return whenWords(value);
  if (typeof value === "string") {
    if (ISO.test(value) && !Number.isNaN(Date.parse(value))) return whenWords(new Date(value));
    if (CODE_KEY.test(key) && CODE_VALUE.test(value)) return PAIRS[`${key}:${value}`] ?? value[0].toUpperCase() + value.slice(1).toLowerCase().replace(/_/g, " ");
    return oneLine(JSON.stringify(value));
  }
  if (depth > 8) return "(more detail than can be listed)";
  if (Array.isArray(value)) {
    if (!value.length) return "(none)";
    const simple = value.every((x) => !x || typeof x !== "object");
    return simple ? value.map((x) => say(x, key, depth + 1)).join(", ") : value.map((x, i) => `${i + 1}) ${say(x, key, depth + 1)}`).join("; ");
  }
  const parts = Object.entries(value as Obj).map(([k, v]) => `${label(k)}: ${say(v, k, depth + 1)}`);
  return parts.length ? parts.join(", ") : "(empty)";
}

/** A record as lines, one field each (the Approve page's "as it was"). */
export const recordLines = (row: Obj): string => Object.entries(row).filter(([k]) => !/(^|[a-z])Id$|^id$/.test(k)).map(([k, v]) => `${label(k)}: ${say(v, k)}`).join("\n");

/** A card that was decided no longer asks for a yes: the closing lines about approving are dropped. */
export const decidedWords = (card: string): string => card.split("\n").filter((l) => !/^(Nothing has been done yet|High risk: saying yes|A message to the customer: saying yes|After Approve )/.test(l)).join("\n");

/** What became of a card, and for one that was refused after Approve what to do next. */
export function outcomeWords(status: string, note: string | null): { label: string; next: string | null } {
  const unknown = !!note?.startsWith("It is not known");
  if (status === "FAILED") return unknown ? { label: "Approved, but it is not known if it was done", next: null } : { label: "Approved, but not done", next: "Put that right, then ask the AI app to propose it again." };
  const label = { PENDING: "Waiting for your approval", RUNNING: "Running", DONE: "Approved and done", REJECTED: "Rejected, nothing was changed", EXPIRED: "Expired, nothing was changed" }[status];
  return { label: label ?? status, next: null };
}
