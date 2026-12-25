import type { Dict } from "@/lib/i18n/dict";

/**
 * What a person reads when something did not work. A sentence from the server
 * passes through; a bare code, a status number or a dropped connection becomes
 * a sentence that says what to do next.
 */
export function failWords(L: Dict["fail"], raw: string | null | undefined): string {
  const text = String(raw ?? "").trim();
  if (!text) return L.general;
  const code = text.toLowerCase().replace(/[ -]+/g, "_");
  if (code in L.codes) return L.codes[code];
  if (/^(failed to fetch|load failed|networkerror\b.*)\.?$/i.test(text)) return L.offline;
  const status = /^(?:request failed \((\d{3})\)|error (\d{3}))$/i.exec(text);
  if (status) return fmtCode(L.unknown, status[1] ?? status[2]);
  return /^[A-Za-z0-9]+([_.:][A-Za-z0-9]+)*$/.test(text) ? fmtCode(L.unknown, text) : text;
}

const fmtCode = (s: string, code: string) => s.replace("{code}", code);
