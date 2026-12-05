// Turns the ENSIP-28 vector spec into concrete vectors: resolves actors to addresses,
// signs EIP-712 Consent messages, and encodes each account's proof record.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mnemonicToAccount } from "viem/accounts";
import { encodeAbiParameters, getAddress, hashTypedData, namehash, parseSignature, serializeSignature, toHex } from "viem";

const secp256k1n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const specPath = process.argv[2];
if (!specPath) throw new Error("usage: sign-ensip28.mjs <ensip28.spec.json>");
const spec = JSON.parse(readFileSync(specPath, "utf8"));

const keys = {};
const address = (label) => {
  const actor = spec.actors[label];
  if (!actor) throw new Error(`unknown actor ${label}`);
  if (actor.kind === "contract") return getAddress(actor.address);
  keys[label] ??= mnemonicToAccount(spec.mnemonic, { addressIndex: actor.keyIndex });
  return keys[label].address;
};
const signer = (label) => {
  address(label);
  if (!keys[label]) throw new Error(`actor ${label} has no key`);
  return keys[label];
};

const types = {
  Consent: [
    { name: "node", type: "bytes32" },
    { name: "accountChainId", type: "uint256" },
    { name: "account", type: "address" },
    { name: "expiresAt", type: "uint256" },
  ],
};
const domain = (chainId) => ({ ...spec.domain, chainId: BigInt(chainId) });
const consent = (name, accountChainId, account, expiresAt) => ({
  node: namehash(name),
  accountChainId: BigInt(accountChainId),
  account,
  expiresAt: BigInt(expiresAt),
});

async function signature(sig) {
  if (sig.kind === "raw") return sig.hex;
  const m = sig.message;
  const signed = await signer(sig.signer).signTypedData({
    domain: domain(m.domainChainId),
    types,
    primaryType: "Consent",
    message: consent(m.name, m.accountChainId, address(m.account), m.expiresAt),
  });
  if (sig.highS) {
    // The other valid signature for the same message: s -> n - s, v flipped.
    const { r, s, v } = parseSignature(signed);
    return serializeSignature({ r, s: toHex(secp256k1n - BigInt(s), { size: 32 }), v: v === 27n ? 28n : 27n });
  }
  if (!sig.vOffset) return signed;
  // Shift the recovery byte (e.g. -27 turns v=27/28 into 0/1).
  const v = (parseInt(signed.slice(-2), 16) + sig.vOffset + 256) % 256;
  return signed.slice(0, -2) + v.toString(16).padStart(2, "0");
}

async function recordData(record) {
  if (record.kind === "absent") return "0x";
  if (record.kind === "malformed") return record.hex;
  const sig = await signature(record.signature);
  const encoded = encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [BigInt(record.expiresAt), sig]);
  return encoded + "00".repeat(record.trailingZeroBytes ?? 0);
}

const code = (c) => (c?.owner ? { ...c, owner: address(c.owner) } : c);

const cases = [];
for (const c of spec.cases) {
  const node = namehash(c.name);
  const accounts = [];
  for (const a of c.accounts) {
    const account = address(a.account);
    const expiresAt = a.record.kind === "proof" ? a.record.expiresAt : "0";
    accounts.push({
      account,
      code: code(a.code),
      recordData: await recordData(a.record),
      // The hash an ERC-1271 account is asked to validate in the verification context.
      consentHash: hashTypedData({
        domain: domain(c.recordsChainId),
        types,
        primaryType: "Consent",
        message: consent(c.name, c.accountChainId, account, expiresAt),
      }),
      expect: a.expect,
    });
  }
  cases.push({ id: c.id, recordsChainId: c.recordsChainId, name: c.name, node, accountChainId: c.accountChainId, now: c.now, accounts });
}

const out = join(dirname(specPath), "ensip28.vectors.json");
writeFileSync(out, JSON.stringify({ schema: spec.schema, domain: spec.domain, type: spec.type, cases }, null, 2) + "\n");
console.log(`wrote ${cases.length} cases to ${out}`);
