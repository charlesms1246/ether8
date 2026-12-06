// @ether8/connector: a remote MCP server an agent can add to search Ether8, and to prepare
// purchases and sponsored-auction bids. It reads and prepares; the agent's own wallet signs and sends.
// The server holds no key and moves no funds.
//
// Mount it in a web server with its `handler`, for example in the site's route file:
//   const connector = createConnector(configFromEnv());
//   export const POST = (req: Request) => connector.handler(req);
//   export const OPTIONS = POST;
// (`GET` answers 405: it is stateless and opens no stream.) Behind proxies, set CONNECTOR_TRUSTED_HOPS.
//
// Tested: offline on a fake chain, live read-only, and the bid path on a Sepolia fork (test/sale.fork.test.ts)
// against the real CCA and EligibilityHook, including a partly filled bid. NOT tested: the v4 market's
// `saleStatus`, `routable` and permissionless `open` (prepare_open, the `routable` check): no v4 market is
// deployed yet, so that seam is written to the interface only.
export { type Config, configFromEnv } from "./config.ts";
export { type Connector, MAX_OUTPUT, clientIp, createConnector, tools } from "./server.ts";
export { type Ctx, createCtx } from "./ctx.ts";
export { RateLimiter, TtlCache } from "./limits.ts";
