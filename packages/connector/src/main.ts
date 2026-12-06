// The connector as its own process: `node src/main.ts`, on PORT (8788 by default), at /mcp. For a
// local run and for hosting it apart from the site; the site mounts `handler` instead.
// Environment: see configFromEnv. No secret is read.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { configFromEnv } from "./config.ts";
import { createConnector } from "./server.ts";

const connector = createConnector(configFromEnv());
const port = Number(process.env.PORT ?? 8788);

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (url.pathname === "/health") return void res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  if (url.pathname !== "/mcp") return void res.writeHead(404).end();
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const request = new Request(url, {
    method: req.method,
    headers: Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v] as [string, string]])),
    body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
    // @ts-expect-error: required by Node's fetch for a streamed body
    duplex: "half",
  });
  // with no proxy in front (CONNECTOR_TRUSTED_HOPS unset) the client is the socket's address, whatever it sent
  if (!process.env.CONNECTOR_TRUSTED_HOPS && req.socket.remoteAddress) request.headers.set("x-forwarded-for", req.socket.remoteAddress);
  const response = await connector.handler(request).catch(() => new Response('{"error":"internal"}', { status: 500 }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => console.log(`connector on :${port}/mcp`));
