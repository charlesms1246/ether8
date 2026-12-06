// The remote MCP endpoint any agent can add: read and prepare tools only; the agent's own wallet signs.
import { type Connector, configFromEnv, createConnector } from "@ether8/connector";

// Built on the first request: the configuration is read from the runtime environment, not at build time.
let connector: Connector | undefined;

export const POST = (req: Request) => (connector ??= createConnector(configFromEnv())).handler(req);
export const GET = POST;
export const OPTIONS = POST;
