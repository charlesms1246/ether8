// @ether8/connector: a remote MCP server an agent can add to search Ether8, and to prepare
// purchases and sponsored-auction bids. It reads and prepares; the agent's own wallet signs and sends.
// The server holds no key and moves no funds.
//
// Mount it in a web server with its `handler`, for example in the site's route file:
//   const connector = createConnector(configFromEnv());
//   export const POST = (req: Request) => connector.handler(req);
//   export const OPTIONS = POST;
// (`GET` answers 405: it is stateless and opens no stream.)
export { type Config, configFromEnv } from "./config.ts";
export { type Connector, MAX_OUTPUT, clientIp, createConnector, tools } from "./server.ts";
export { type Ctx, createCtx } from "./ctx.ts";
export { RateLimiter, TtlCache } from "./limits.ts";
