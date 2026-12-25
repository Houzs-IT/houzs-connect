// Where each ERP resets a forgotten password (Connect stores none). Houzs and
// Hookka have a page of their own; The Conts has "Forgot password?" on its
// sign-in page.

const clean = (url: string | undefined, fallback: string) => (url?.trim() || fallback).replace(/\/+$/, "");

export function resetLinks(env: { ERP_API_BASE?: string; HOOKKA_LOGIN_URL?: string; CONTS_LOGIN_URL?: string }) {
  return [
    { name: "Houzs ERP", href: `${clean(env.ERP_API_BASE, "https://erp.houzscentury.com")}/#forgot` },
    { name: "Hookka ERP", href: `${clean(env.HOOKKA_LOGIN_URL, "https://erp.hookka.com")}/forgot-password` },
    { name: "Conts ERP", href: `${clean(env.CONTS_LOGIN_URL, "https://erp.theconts.com")}/` },
  ];
}
