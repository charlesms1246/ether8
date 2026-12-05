// Writes contracts/test/fixtures/index-proofs.json: index trees built from the indexer's test
// fixtures, with proofs that contracts/test/IndexRoot.t.sol checks against OZ MerkleProof.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Entry, entryKey } from "../src/entry.ts";
import { STATUS_CODE, buildTree, entryHash, leafHash } from "../src/merkle.ts";
import { cdp } from "../src/sources/cdp.ts";
import { circle } from "../src/sources/circle.ts";
import { defillama } from "../src/sources/defillama.ts";
import { mcp } from "../src/sources/mcp.ts";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), "utf8"));

export const OUT = fileURLToPath(new URL("../../../contracts/test/fixtures/index-proofs.json", import.meta.url));

function tree(entries: Entry[], take: number) {
  const items = entries.map((e) => ({ key: entryKey(e), leaf: leafHash(e), e }));
  const { root, proof } = buildTree(items);
  const proofs = items.slice(0, take).map(({ key, e }) => ({
    intent: e.intent ?? "",
    endpoint: e.endpoint,
    status: STATUS_CODE[e.status],
    entryHash: entryHash(e),
    proof: proof(key)!.proof,
  }));
  return { root, count: entries.length, entries: proofs };
}

export function exportProofs() {
  const raw = [
    ...fixture("cdp").items.map((x: unknown) => cdp.normalise(x)),
    ...fixture("circle").items.map((x: unknown) => circle.normalise(x)),
    ...fixture("defillama").map((x: unknown) => defillama.normalise(x)),
    ...fixture("mcp").servers.map((x: unknown) => mcp.normalise(x)),
  ];
  // Every other entry is marked live so both status codes appear in the leaves.
  const entries = raw.filter((e): e is Entry => e !== null).map((e, i) => ({ ...e, status: i % 2 ? "live" : "listed" }) as Entry);
  // Five leaves: the last one is carried up unchanged twice before it is paired.
  return { main: tree(entries, 4), single: tree(entries.slice(0, 1), 1), odd: tree(entries.slice(0, 5), 5) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(OUT, JSON.stringify(exportProofs(), null, 2) + "\n");
  console.log(`wrote ${OUT}`);
}
