import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // Bookmarked deep links (?tab= / ?invoice=) still open the app directly:
  // the root URL is the landing page, so a root deep link redirects to
  // /app with the same query string. Server-side 307, so shared invoice
  // links keep working in any client (incl. no-JS fetches).

  // Audit fix (Dec 21, 2026): security headers on every route.
  // CSP notes: Next.js inline bootstrap + Bootstrap inline styles need
  // 'unsafe-inline' (residual — nonce CSP needs middleware and would
  // force dynamic rendering); pdf.js/tesseract WASM needs
  // 'wasm-unsafe-eval' + blob: workers; Supabase REST/Realtime and
  // Gemini Live are the only external connect targets.
  async headers() {
    const csp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "media-src 'self' data: blob:",
      "worker-src 'self' blob:",
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://generativelanguage.googleapis.com wss://generativelanguage.googleapis.com",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), geolocation=(), payment=(), microphone=(self)",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains",
          },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        ],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: "/",
        has: [
          { type: "query", key: "tab", value: "(?<tab>.*)" },
          { type: "query", key: "invoice", value: "(?<invoice>.*)" },
        ],
        destination: "/app?tab=:tab&invoice=:invoice",
        permanent: false,
      },
      {
        source: "/",
        has: [{ type: "query", key: "tab", value: "(?<tab>.*)" }],
        destination: "/app?tab=:tab",
        permanent: false,
      },
      {
        source: "/",
        has: [{ type: "query", key: "invoice", value: "(?<invoice>.*)" }],
        destination: "/app?invoice=:invoice",
        permanent: false,
      },
    ];
  },
};

export default nextConfig;
