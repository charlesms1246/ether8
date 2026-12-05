// Runs the signed ENSIP-28 conformance vectors against the TypeScript verifier.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Address, type Hex, isAddressEqual, recoverAddress } from "viem";
import { type AccountChain, type CallResult, verifyAll } from "../src/verify.ts";

const path =
  process.env.ENSIP28_VECTORS ?? fileURLToPath(new URL("../../../lean/vectors/ensip28.vectors.json", import.meta.url));
const vectors = JSON.parse(readFileSync(path, "utf8"));

type Code = null | { behaviour: string; owner?: Address };

function simulatedChain(chainId: bigint, codes: Map<string, Code>): AccountChain {
  return {
    chainId,
    async hasCode(account) {
      return codes.get(account.toLowerCase()) != null;
    },
    async isValidSignature(account, hash: Hex, signature: Hex): Promise<CallResult> {
      const code = codes.get(account.toLowerCase())!;
      switch (code.behaviour) {
        case "owner":
          try {
            return isAddressEqual(await recoverAddress({ hash, signature }), code.owner!) ? "magic" : "other";
          } catch {
            return "other";
          }
        case "always_magic":
        case "magic_long":
          return "magic";
        case "reverts":
          return "reverted";
        default: // wrong_value, returns_nothing
          return "other";
      }
    },
  };
}

for (const c of vectors.cases) {
  test(c.id, async () => {
    const codes = new Map<string, Code>(c.accounts.map((a: { account: string; code: Code }) => [a.account.toLowerCase(), a.code]));
    const ctx = {
      recordsChainId: BigInt(c.recordsChainId),
      node: c.node as Hex,
      accountChainId: BigInt(c.accountChainId),
      now: BigInt(c.now),
    };
    const got = await verifyAll(
      simulatedChain(ctx.accountChainId, codes),
      ctx,
      c.accounts.map((a: { account: Address; recordData: Hex }) => ({ account: a.account, record: a.recordData })),
    );
    assert.deepEqual(got, c.accounts.map((a: { expect: unknown }) => a.expect));
  });
}
