// Who may show Connect inside their own page: Connect itself and the group's own
// sites (the ERPs). No imports: next.config.ts reads it.
export const FRAME_ANCESTORS =
  "frame-ancestors 'self' https://*.houzscentury.com https://*.hookka.com https://*.theconts.com https://*.2990shome.com";

// The page headers skip these paths: their answers bring their own
// Content-Security-Policy, which a header set here would replace on the Worker.
export const OWN_HEADER_PATHS = ["api/", "inbox/[^/]+/media/", "payments/[^/]+/receipt", "settings/files/", "internal/media/"];
export const PAGE_SOURCE = `/((?!${OWN_HEADER_PATHS.join("|")}).*)`;
