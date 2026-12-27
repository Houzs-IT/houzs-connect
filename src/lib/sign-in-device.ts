// Which sign-in page this is, as far as the browser says: the installed phone app, a phone or
// tablet browser, or a computer. Phones and the app get the "Remember me" box (login/LoginView.tsx);
// a computer has none and its sign-in lasts what it always has (lib/erp-auth.ts sessionTtl).

export type SignInDevice = "app" | "phone" | "computer";

export function signInDevice(w: {
  Capacitor?: { isNativePlatform?: () => boolean };
  navigator: { userAgent: string; maxTouchPoints?: number };
}): SignInDevice {
  if (w.Capacitor?.isNativePlatform?.() === true) return "app";
  const ua = w.navigator.userAgent;
  // An iPad asks for desktop pages under a Mac's name; a Mac has no touch screen.
  if (/Android|iPhone|iPad|iPod|Mobi/i.test(ua) || (/Macintosh/.test(ua) && (w.navigator.maxTouchPoints ?? 0) > 1)) return "phone";
  return "computer";
}
