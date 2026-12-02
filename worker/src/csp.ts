/**
 * The dashboard document's Content-Security-Policy. No inline scripts or styles: the React app sets no
 * style attributes, so this stays strict. The dashboard's fixture server (dashboard/mock/api.ts) sends the
 * same header, so screenshots show what production shows.
 */
export const DASHBOARD_CSP = "default-src 'self'; img-src 'self' https: data:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
