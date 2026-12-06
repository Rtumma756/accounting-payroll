import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // Bookmarked deep links (?tab= / ?invoice=) still open the app directly:
  // the root URL is the landing page, so a root deep link redirects to
  // /app with the same query string. Server-side 307, so shared invoice
  // links keep working in any client (incl. no-JS fetches).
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
