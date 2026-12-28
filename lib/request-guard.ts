/**
 * CSRF / abuse guard for the cookie-less but quota-burning Genie POST
 * routes (audit fix, Dec 21, 2026). These endpoints mint Gemini tokens /
 * synthesize speech against the free tier, so a cross-site page must not
 * be able to drive them from a visitor's browser, and bodies are capped
 * before parsing.
 *
 * This is a CSRF guard, not authentication: a non-browser client can
 * spoof Origin/Sec-Fetch-Site. It stops cross-site browser abuse; the
 * endpoints remain unauthenticated by design (guest Talk mode).
 */

export function isSameOriginRequest(req: Request): boolean {
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite !== "same-origin") return false;

  const origin = req.headers.get("origin");
  if (origin) {
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      return false;
    }
    const host =
      req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
    // x-forwarded-host may be a comma list behind proxies; first wins.
    return originHost === host.split(",")[0].trim();
  }
  // No Origin: only trust an explicit same-origin fetch metadata signal.
  // Browsers send Origin on POST fetch, so a request with neither is not
  // our own client.
  return secFetchSite === "same-origin";
}

export type CappedJson =
  | { ok: true; body: unknown }
  | { ok: false; status: 400 | 413; error: string; reason: string };

/** Read + parse a JSON body, rejecting anything over `maxBytes` (413)
 *  before JSON.parse ever sees it. Content-Length is checked first so
 *  oversized declared bodies are refused without reading them; an
 *  undeclared/chunked body is capped while streaming (Dec 28, 2026) —
 *  the reader is cancelled as soon as the cap is exceeded, so an
 *  oversized body is never buffered whole (the old req.text() path
 *  buffered it fully before the size check). */
export async function readJsonBodyCapped(req: Request, maxBytes: number): Promise<CappedJson> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: "payload_too_large", reason: "body_too_large" };
  }
  let text = "";
  try {
    if (req.body) {
      const reader = req.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, status: 413, error: "payload_too_large", reason: "body_too_large" };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    }
  } catch {
    return { ok: false, status: 400, error: "bad_request", reason: "invalid_json" };
  }
  try {
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400, error: "bad_request", reason: "invalid_json" };
  }
}

/** True when a request declares (or actually carries) a body over the cap.
 *  For routes that take no body at all. */
export function declaredBodyTooLarge(req: Request, maxBytes: number): boolean {
  const declared = Number(req.headers.get("content-length") ?? "");
  return Number.isFinite(declared) && declared > maxBytes;
}
