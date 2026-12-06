import { getJson } from "../http.ts";
import { type Source, intentFor, makeEntry } from "../entry.ts";

const BASE = "https://registry.modelcontextprotocol.io/v0/servers";

export const mcp: Source = {
  name: "mcp",
  async *pages(maxPages) {
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const query = `limit=100&version=latest${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const data = await getJson(`${BASE}?${query}`);
      if (!Array.isArray(data?.servers)) throw new Error(`no servers array from ${BASE}`);
      const servers: unknown[] = data.servers;
      if (servers.length > 0) yield servers;
      cursor = data?.metadata?.nextCursor;
      if (!cursor) return;
    }
  },
  // Only a Streamable HTTP remote takes a POST JSON-RPC probe; anything else keeps the GET probe.
  probeKind(item) {
    const remote = (item?.server?.remotes ?? []).find((r: { url?: unknown }) => typeof r.url === "string");
    return remote?.type === "streamable-http" ? "mcp" : "get";
  },
  normalise(item) {
    const server = item?.server;
    if (typeof server?.name !== "string") return null;
    const remote = (server.remotes ?? []).find((r: { url?: unknown }) => typeof r.url === "string");
    const description: string = server.description ?? "";
    return makeEntry({
      source: "mcp",
      // Package-only servers have no remote URL; the registry name identifies them.
      endpoint: remote?.url ?? server.name,
      networks: [],
      description,
      intent: intentFor(`${server.name} ${server.title ?? ""} ${description}`),
    });
  },
};
