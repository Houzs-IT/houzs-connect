// The real WhatsApp template behind an AI-proposed send (reviews of #266, item 4
// and S1). A template send carries the body text that is shown to the approver
// and stored on the message rows ("preview" / "templateBody"). Through the AI
// Connector that text would be the AI's own wording, so before anything is
// approved or run it is replaced by the approved body Meta holds for that
// template, with the variable count checked. Applied when the draft or approval
// is created AND again when it runs, so what is sent is what Meta has then.

import { approvedTemplateBody, countPlaceholders } from "@/lib/whatsapp/templates";
import { applyParams } from "@/lib/automation/vars";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (v == null ? "" : String(v));
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Where a template's approved body comes from (Meta's list, cached per isolate).
 * A field, not a hard import, so the smokes can give it bodies without a
 * WhatsApp account.
 */
export const templateSource: { body: (name: string, language: string) => Promise<string | null> } = {
  body: (name, language) => approvedTemplateBody(name, language),
};

/** Catalog actions whose changes carry a template's text. Pinned by scripts/smoke-mcp-write-catalog.mjs. */
export const REAL_TEMPLATE_ACTIONS = [
  "send_template_message",
  "start_conversation",
  "send_broadcast",
  "save_campaign",
  "prepare_campaign_send",
  "send_campaign_test",
  "save_drip",
] as const;

export type RealTemplate = { changes: Obj; shown: string | null } | { error: string };

async function approved(name: string, language: string): Promise<{ body: string } | { error: string }> {
  const body = await templateSource.body(name, language);
  if (!body) return { error: `There is no approved WhatsApp template "${name}" (${language}) that Houzs Connect can read now, so the real message cannot be shown.` };
  return { body };
}

/** Bindings fill {{1}}..{{n}}: an index outside the template's variables is refused. */
function bindingGap(name: string, body: string, bindings: unknown): string | null {
  if (!Array.isArray(bindings) || !bindings.length) return null;
  const need = countPlaceholders(body);
  const bad = bindings.filter((b) => !isObj(b) || !Number.isInteger(b.index) || (b.index as number) < 1 || (b.index as number) > need);
  return bad.length ? `The template "${name}" takes ${need} variable(s); a binding names another one.` : null;
}

const bindingWords = (bindings: unknown): string =>
  Array.isArray(bindings) && bindings.length
    ? `\nVariables: ${bindings.map((b) => (isObj(b) ? `{{${str(b.index)}}} = ${str(b.source)}${b.key ? ` ${str(b.key)}` : ""}` : "?")).join(", ")}`
    : "\nVariables: the template's saved contact-field mapping.";

/** A campaign / drip spec's template fields with the real body; null when it names no template yet (a draft). */
async function realSpec(spec: unknown): Promise<{ spec: unknown; shown: string | null } | { error: string }> {
  if (!isObj(spec) || !str(spec.templateName).trim()) return { spec, shown: null };
  const name = str(spec.templateName).trim();
  const lang = str(spec.templateLang).trim() || "en";
  const a = await approved(name, lang);
  if ("error" in a) return a;
  const gap = bindingGap(name, a.body, spec.bindings);
  if (gap) return { error: gap };
  return { spec: { ...spec, templateBody: a.body }, shown: `Template "${name}" (${lang}):\n${a.body}${bindingWords(spec.bindings)}` };
}

/** The changes with every template text replaced by the approved body, and what the approver reads. */
export async function withRealTemplates(actionId: string, c: Obj): Promise<RealTemplate> {
  switch (actionId) {
    case "send_template_message":
    case "start_conversation": {
      const name = str(c.templateName).trim();
      const language = str(c.language).trim() || "en";
      const a = await approved(name, language);
      if ("error" in a) return a;
      const params = str(c.params).split("\n").map((x) => x.trim()).filter(Boolean);
      const need = countPlaceholders(a.body);
      if (params.length !== need) return { error: `The template "${name}" takes ${need} variable(s); ${params.length} were given.` };
      const filled = applyParams(a.body, params);
      // The send stores `preview` on the message row: the filled approved body, never the AI's text.
      return { changes: { ...c, preview: filled }, shown: `Template "${name}" (${language}):\n${filled}` };
    }
    case "send_broadcast": {
      const name = str(c.templateName).trim();
      const lang = str(c.templateLang).trim() || "en";
      const a = await approved(name, lang);
      if ("error" in a) return a;
      const gap = bindingGap(name, a.body, c.bindings);
      if (gap) return { error: gap };
      return { changes: { ...c, templateBody: a.body }, shown: `Template "${name}" (${lang}), filled per contact:\n${a.body}${bindingWords(c.bindings)}` };
    }
    case "save_campaign":
    case "prepare_campaign_send":
    case "send_campaign_test": {
      const r = await realSpec(c.spec);
      if ("error" in r) return r;
      return { changes: { ...c, spec: r.spec }, shown: r.shown };
    }
    case "save_drip": {
      if (!Array.isArray(c.steps)) return { changes: c, shown: null };
      const steps: unknown[] = [];
      const shown: string[] = [];
      for (const [i, st] of c.steps.entries()) {
        const r = await realSpec(st);
        if ("error" in r) return { error: `Step ${i + 1}: ${r.error}` };
        steps.push(r.spec);
        if (r.shown) shown.push(`Step ${i + 1}: ${r.shown}`);
      }
      return { changes: { ...c, steps }, shown: shown.length ? shown.join("\n\n") : null };
    }
    default:
      return { changes: c, shown: null };
  }
}
