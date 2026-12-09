// pantry/loopback-guard.ts: the one check every hub route a browser page could reach shares.
//
// The hub listens on loopback, but a page the owner has open in any browser tab can still send it a
// request: a "simple" cross-origin POST (text/plain, no preflight) arrives with an Origin header, and
// DNS rebinding arrives with a Host header that is not loopback. Neither is a legitimate caller. An MCP
// client or curl sends no Origin at all, so a missing Origin passes; a present one must be loopback.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** True for http(s)://127.0.0.1, localhost or [::1], any port. */
export function isLoopbackOrigin(origin: string): boolean {
  try { return LOOPBACK_HOSTS.has(new URL(origin).hostname); } catch { return false; }
}

/** The Host header's hostname, without the port. */
function hostName(host: string): string {
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
}

/** Null when the request may proceed, else the Response that refuses it. `PANTRY_HOST` is the owner's
 *  opt-in to answer another interface, so the Host check stands down when it is set. */
export function refuseNonLoopbackBrowser(req: Request, env: Record<string, string | undefined> = process.env): Response | null {
  const origin = req.headers.get("origin");
  if (origin !== null && !isLoopbackOrigin(origin)) return new Response("origin not allowed", { status: 403 });
  const host = req.headers.get("host");
  if (host && !env.PANTRY_HOST && !LOOPBACK_HOSTS.has(hostName(host))) return new Response("host not allowed", { status: 403 });
  return null;
}

/** Null when the body is declared JSON, else the 415 that refuses it. text/plain is what a page can
 *  send without a preflight, so demanding JSON closes the simple-request route. */
export function requireJson(req: Request): Response | null {
  return /^application\/json\b/i.test(req.headers.get("content-type") ?? "")
    ? null
    : new Response("content-type must be application/json", { status: 415 });
}
