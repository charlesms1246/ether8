import type { NextConfig } from "next";
import { ASK_CONNECT_ORIGINS } from "./lib/ask/providers.ts";

// Provider agents run as separate services. AGENTS_ORIGINS lists them as
// "<label>=<origin>" pairs separated by commas; their endpoints keep this site's domain.
const agentRewrites = (process.env.AGENTS_ORIGINS ?? "")
  .split(",")
  .filter(Boolean)
  .map((pair) => {
    const [label, origin] = pair.split("=");
    if (!/^[a-z0-9-]+$/.test(label) || !origin?.startsWith("https://")) {
      throw new Error(`AGENTS_ORIGINS: expected <label>=https://<origin>, got "${pair}"`);
    }
    return [
      { source: `/agents/${label}/mcp`, destination: `${origin}/agents/${label}/mcp` },
      // routed-order deliveries (M5): a buyer fetches /agents/<label>/orders/<orderId>
      { source: `/agents/${label}/orders/:order(0x[0-9a-fA-F]{64})`, destination: `${origin}/agents/${label}/orders/:order` },
    ];
  })
  .flat();

// Ask mode calls the visitor's model provider straight from the browser, so connect-src lists
// exactly those origins (lib/ask/providers.ts: Anthropic, OpenAI, Gemini, OpenRouter and a model on
// localhost) besides this site. A custom endpoint elsewhere is allowed only by naming its origin in
// ASK_CONNECT_ORIGINS (comma-separated https origins) at build time; a CSP header cannot follow an
// origin the visitor types at run time.
const askExtraOrigins = (process.env.ASK_CONNECT_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)
  .map((origin) => {
    const url = URL.canParse(origin) ? new URL(origin) : null;
    if (!url || url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "")) {
      throw new Error(`ASK_CONNECT_ORIGINS: expected https://<host>[:port] origins, got "${origin}"`);
    }
    return url.origin;
  });
const connectSrc = ["'self'", ...ASK_CONNECT_ORIGINS, ...askExtraOrigins].join(" ");

// Applied to every route. The CSP forbids framing and <base> and limits fetch/XHR/WebSocket
// targets; script-src is left open because Next's runtime bootstraps with inline scripts.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Content-Security-Policy", value: `frame-ancestors 'none'; base-uri 'none'; connect-src ${connectSrc}` },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  headers: async () => [{ source: "/:path*", headers: securityHeaders }],
  rewrites: async () => agentRewrites,
  // The old name page is now the answer on the search page; the query string is carried over.
  redirects: async () => [{ source: "/name", destination: "/", permanent: true }],
  experimental: {
    agentFeedback: true,
  },
  cacheComponents: true,
  // Chain reads: revalidated every 15 s and never kept past a minute, so they render at request
  // time (an expiry under five minutes keeps them out of the prerendered shell).
  cacheLife: {
    chain: { stale: 30, revalidate: 15, expire: 60 },
    // Query-independent reads on a per-request page (the chain head): about one Sepolia block.
    block: { stale: 12, revalidate: 12, expire: 15 },
  },
  // The repo's own packages ship TypeScript source; they are installed as copies (.npmrc
  // install-links) and compiled here, so their logic is reused, not duplicated.
  transpilePackages: ["@ether8/names", "@ether8/ensip28", "@ether8/sdk", "@ether8/connector", "@ether8/signals", "@ether8/indexer"],
  // lib/tree.ts hashes the bundled dictionary file to compare it with the hash pinned on chain.
  outputFileTracingIncludes: { "/*": ["./node_modules/@ether8/names/dictionary.json"] },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
