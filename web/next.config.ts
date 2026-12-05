import type { NextConfig } from "next";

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
    return { source: `/agents/${label}/mcp`, destination: `${origin}/agents/${label}/mcp` };
  });

const nextConfig: NextConfig = {
  rewrites: async () => agentRewrites,
  experimental: {
    agentFeedback: true,
  },
  cacheComponents: true,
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
