// Gateway process. Configuration (environment):
//   RPC_URL             chain RPC (falls back to SEPOLIA_RPC_URL)
//   SEARCH_RESOLVER     address of the search resolver; everything else is read from it
//   GATEWAY_SIGNER_KEY  the gateway signer's private key (a secret; never logged)
//   INDEX_DIR           entries.jsonl + root.json (default: index/ next to src/, where the image bakes
//                       them; for a local run, point it at packages/indexer/out)
//   PORT                default 8787; MATCH_TTL seconds an answer stays valid, default 300
// The signer key is read from the environment only. On Cloud Run it comes from a secret; the user
// creates the secret and runs the deploy (permissioned steps, not run from here). From packages/:
//   docker build -f gateway/Dockerfile -t $REGION-docker.pkg.dev/$GCP_PROJECT_ID/ether8/gateway .
//   docker push $REGION-docker.pkg.dev/$GCP_PROJECT_ID/ether8/gateway
//   gcloud run deploy ether8-gateway --image $REGION-docker.pkg.dev/$GCP_PROJECT_ID/ether8/gateway \
//     --region $GCP_REGION --allow-unauthenticated \
//     --set-env-vars RPC_URL=<sepolia rpc>,SEARCH_RESOLVER=<address> \
//     --set-secrets GATEWAY_SIGNER_KEY=ether8-gateway-signer:latest
import { fileURLToPath } from "node:url";
import { type Address, type Hex, createPublicClient, http, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Reader, onchain } from "./chain.ts";
import { createGateway } from "./gateway.ts";
import { loadIndexDir } from "./index-data.ts";
import { createGatewayServer } from "./server.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const rpc = process.env.RPC_URL ?? required("SEPOLIA_RPC_URL");
const resolver = required("SEARCH_RESOLVER");
if (!isAddress(resolver)) throw new Error("SEARCH_RESOLVER is not an address");
const key = required("GATEWAY_SIGNER_KEY");
const signer = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
const dir = process.env.INDEX_DIR ?? fileURLToPath(new URL("../index/", import.meta.url));

const client = createPublicClient({ transport: http(rpc) });
const chain = await onchain(client as Reader, resolver as Address);
const { index, rootJson, entries } = await loadIndexDir(dir);
const gateway = createGateway({ chain, index, signer, ttl: Number(process.env.MATCH_TTL ?? 300) });

const server = createGatewayServer({
  gateway,
  files: {
    "/index/root.json": { type: "application/json", body: rootJson },
    "/index/entries.jsonl": { type: "application/x-ndjson", body: entries },
  },
  health: async () => {
    const roots = await chain.roots();
    return { root: index.root, count: index.count, committed: roots.some((r) => r.root === index.root), signer: signer.address };
  },
  // One line per query: the demand signal for dynamic tags (§12.3), with no request data beyond the name.
  log: (lookup) => console.log(JSON.stringify({ query: lookup.query, ...lookup.result, epoch: lookup.epoch?.toString() })),
});
const port = Number(process.env.PORT ?? 8787);
server.listen(port, () => console.log(`gateway on :${port}, index root ${index.root} (${index.count} entries)`));
