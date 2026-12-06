// HTTP front of the gateway, both EIP-3668 request forms:
//   GET  <base>/<sender>/<data>.json
//   POST <base>            body {"sender": "0x…", "data": "0x…"}
// plus GET /health and the published index: GET /index/root.json (the URI committed with the root)
// and GET /index/entries.jsonl, from which anyone can rebuild the root and every proof. Responses are {"data": "0x…"}; errors are {"message": "…"}.
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type Hex, isHex } from "viem";
import { BadRequest, type Gateway, type Lookup } from "./gateway.ts";

const MAX_BODY = 64 * 1024;

export type ServerOptions = {
  gateway: Gateway;
  /** Path the resolver's URL points at; default "/lookup". */
  base?: string;
  health?: () => Promise<unknown>;
  log?: (lookup: Lookup) => void;
  /** Static files by path, served verbatim. */
  files?: Record<string, { type: string; body: string }>;
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

async function body(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createGatewayServer({ gateway, base = "/lookup", health, log, files = {} }: ServerOptions): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://gateway");
      if (req.method === "OPTIONS") return send(res, 204, null);
      if (req.method === "GET" && url.pathname === "/health") return send(res, 200, health ? await health() : { ok: true });
      const file = req.method === "GET" ? files[url.pathname] : undefined;
      if (file) {
        res.writeHead(200, { "content-type": file.type, "cache-control": "public, max-age=60", ...CORS });
        return res.end(file.body);
      }

      let data: string | undefined;
      if (req.method === "POST" && url.pathname === base) {
        const parsed = JSON.parse(await body(req).catch(() => "null")) as { data?: unknown } | null;
        data = typeof parsed?.data === "string" ? parsed.data : undefined;
      } else if (req.method === "GET" && url.pathname.startsWith(`${base}/`)) {
        const parts = url.pathname.slice(base.length + 1).split("/");
        if (parts.length === 2 && parts[1].endsWith(".json")) data = parts[1].slice(0, -".json".length);
      } else {
        return send(res, 404, { message: "not found" });
      }
      if (!data || !isHex(data)) throw new BadRequest("missing or malformed data");

      const { data: answer, lookup } = await gateway.handle(data as Hex);
      log?.(lookup);
      return send(res, 200, { data: answer });
    } catch (err) {
      if (err instanceof BadRequest || err instanceof SyntaxError) return send(res, 400, { message: err.message });
      console.error(err);
      return send(res, 500, { message: "internal error" });
    }
  });
}
