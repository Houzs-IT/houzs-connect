// The real WhatsApp template behind an AI-proposed send (reviews of #266, item 4
// and S1). A template send carries the body text that is shown to the approver
// and stored on the message rows ("preview" / "templateBody"). Through the AI
// Connector that text would be the AI's own wording, so before anything is
// approved or run it is replaced by the approved body Meta holds for that
// template, with the variable count checked. Applied when the draft or approval
// is created AND again when it runs, so what is sent is what Meta has then.

import { approvedTemplateBody, approvedTemplateCategory, approvedTemplateLanguages, countPlaceholders } from "@/lib/whatsapp/templates";
import { applyParams } from "@/lib/automation/vars";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (v == null ? "" : String(v));
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Where a template's approved body comes from (Meta's list, cached per isolate).
 * A field, not a hard import, so the smokes can give it bodies without a
 * WhatsApp account.
 */
export const templateSource: {
  body: (name: string, language: string) => Promise<string | null>;
  languages: (name: string) => Promise<string[]>;
  category?: (name: string) => Promise<string | null>;
} = {
  body: (name, language) => approvedTemplateBody(name, language),
  languages: (name) => approvedTemplateLanguages(name),
  category: (name) => approvedTemplateCategory(name),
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

/**
 * The approved body, in the language given or, when none is given, the ONE
 * language Meta has it approved in (never a guessed "en": a template saved in
 * en_GB would otherwise read as missing, or show the wrong language's text).
 */
async function approved(name: string, lang: string): Promise<{ body: string; language: string } | { error: string }> {
  let language = lang.trim();
  if (!language) {
    const langs = await templateSource.languages(name);
    if (langs.length !== 1) {
      return { error: langs.length ? `The template "${name}" is approved in ${langs.join(", ")}: say which language.` : `There is no approved WhatsApp template "${name}" that Houzs Connect can read now, so the real message cannot be shown.` };
    }
    language = langs[0];
  }
  const body = await templateSource.body(name, language);
  if (!body) return { error: `There is no approved WhatsApp template "${name}" (${language}) that Houzs Connect can read now, so the real message cannot be shown.` };
  return { body, language };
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
  if (!isObj(spec)) return { spec, shown: null };
  const raw = str(spec.templateName);
  if (!raw.trim()) {
    // Only an unfinished draft names no template; it carries no text either.
    if (raw !== "") return { error: "The template name is blank: name an approved template, or leave it empty for a draft." };
    return { spec: { ...spec, templateBody: "" }, shown: null };
  }
  const name = raw.trim();
  const a = await approved(name, str(spec.templateLang));
  if ("error" in a) return a;
  const gap = bindingGap(name, a.body, spec.bindings);
  if (gap) return { error: gap };
  return { spec: { ...spec, templateName: name, templateLang: a.language, templateBody: a.body }, shown: `Template "${name}" (${a.language}):\n${a.body}${bindingWords(spec.bindings)}` };
}

/** The changes with every template text replaced by the approved body, and what the approver reads. */
export async function withRealTemplates(actionId: string, c: Obj): Promise<RealTemplate> {
  switch (actionId) {
    case "send_template_message":
    case "start_conversation": {
      const name = str(c.templateName).trim();
      const a = await approved(name, str(c.language));
      if ("error" in a) return a;
      const language = a.language;
      const given = str(c.params).trimEnd();
      const params = given ? given.split("\n").map((x) => x.trim()) : [];
      const need = countPlaceholders(a.body);
      if (params.length !== need) return { error: `The template "${name}" takes ${need} variable(s); ${params.length} were given.` };
      const blank = params.findIndex((x) => !x);
      if (blank >= 0) return { error: `Value ${blank + 1} for the template "${name}" is empty. Give all ${need}, one per line.` };
      const filled = applyParams(a.body, params);
      // The send stores `preview` on the message row: the filled approved body, never the AI's text.
      return { changes: { ...c, language, params: params.join("\n"), preview: filled }, shown: `Template "${name}" (${language}):\n${filled}` };
    }
    case "send_broadcast": {
      const name = str(c.templateName).trim();
      const a = await approved(name, str(c.templateLang));
      if ("error" in a) return a;
      const lang = a.language;
      const gap = bindingGap(name, a.body, c.bindings);
      if (gap) return { error: gap };
      return { changes: { ...c, templateLang: lang, templateBody: a.body }, shown: `Template "${name}" (${lang}), filled per contact:\n${a.body}${bindingWords(c.bindings)}` };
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

/**
 * True when re-reading the template now gives exactly what was stored (the
 * approved body, language and filled text), so the approver saw what runs.
 */
export const sameTemplate = (stored: Obj, now: Obj): boolean => canonical(stored) === canonical(now);
// Key order differs between the stored row and a re-validated change; values must not.
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : isObj(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}` : JSON.stringify(v ?? null);

const HIDDEN = "(set from the approved WhatsApp template when confirmed; the AI's wording is never sent)";

/**
 * What a proposal shows for its template fields: the AI's own preview /
 * templateBody is not shown next to the real text (it is replaced anyway).
 * Returns diffLines labels for the keys that carry one.
 */
export function hiddenTemplateText(actionId: string, c: Obj): Record<string, unknown> {
  if (!(REAL_TEMPLATE_ACTIONS as readonly string[]).includes(actionId)) return {};
  const out: Record<string, unknown> = {};
  if ("preview" in c) out.preview = HIDDEN;
  if ("templateBody" in c) out.templateBody = HIDDEN;
  const strip = (x: unknown) => (isObj(x) && "templateBody" in x ? { ...x, templateBody: HIDDEN } : x);
  if (isObj(c.spec)) out.spec = strip(c.spec);
  if (Array.isArray(c.steps)) out.steps = c.steps.map(strip);
  return out;
}
