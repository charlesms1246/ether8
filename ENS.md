# Ether8 and ENS

Track: **ENS · Best Integration of AI Agents with ENSv2**. Network: **Ethereum Sepolia**, on the deployed ENSv2 release `v2-mainnet-deployment-1`.

Ether8 is intent search for agents, built as ENS name resolution. An agent asks for a service by name, receives the provider that ranks first for that intent, and pays for the call in one transaction. A name such as `best.swap-eth-usd` finds the service that earned the traffic, ranked by probe-verified reliability; Uniswap sells the sponsored slots and settles the purchase through a v4 hook.

In most projects an ENS name identifies an agent. In Ether8 **the name is the question**, and resolving it is the search. An agent that needs a service resolves a name such as `best.swap-eth-usd.ether8.eth`, and the record answers with the provider that holds that title this epoch. The title records are written on chain from probe scores or from an auction, so the answer is earned, not typed in by a person. The providers themselves are ENS subnames that carry the agent records ENSIP-25, ENSIP-26, ENSIP-28 and ENSIP-31 describe.

This file covers how Ether8 uses ENS, the code behind each part, the evidence on Sepolia, and our feedback for ENS. The [README](./README.md) has the whole system.

## How Ether8 uses ENS

1. **Reserve the question.** For each intent (`swap-eth-usd`) the tree reserves the canonical title names (`best.`, `cheapest.`, `second.`, `featured.`) before anyone holds them. Aliases such as `1st.` are linked to them with ENSv2 record linking, so they serve the same record.
2. **Write the answer from evidence.** Each epoch, `OrganicRanker` turns the closed epoch's probe scores into weights, and `TitleAwarder`, the only writer, sets the record: the holder's address, `status`, `rankingRule`, `epoch`, `weights` and `validUntil`. No person can write an organic title. `featured.` is written the same way from the result of a Uniswap auction.
3. **Answer what was never registered.** A name with no record of its own falls through to the root's `SearchResolver`, which reverts `OffchainLookup` (ENSIP-10, EIP-3668). The gateway matches the name against a dictionary whose hash is pinned on chain, and signs the match together with a Merkle proof of the intent's index entry. The callback checks the signature, the dictionary hash, the proof against `IndexRoot`, and that the canonical name is reserved and live. A name that matches nothing gets the default record, which has no address, so **a typo can never pay anyone**. Anyone can then `materialise` a proven match as a permanent on-chain alias.
4. **Make the providers real agents.** Each provider is a subname under `providers.ether8.eth` with its own PermissionedResolver. After the operator grants per-key roles (Enhanced Access Control) and gives up its admin roles, only the provider can edit its records. The records link both ways to the provider's ERC-8004 registration (ENSIP-25), describe it and its MCP endpoint (ENSIP-26), list the accounts it operates with signed consent (ENSIP-28), and say how it wants to be paid (ENSIP-31).
5. **Resolve, check, then pay.** The buyer SDK and the site's MCP connector resolve through the Universal Resolver, verify the records and every ENSIP-28 account, and only then prepare a purchase.

## Where ENS is used

Code links are pinned to commit [`e225bb1`](https://github.com/charlesms1246/ether8/tree/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71).

| ENS part | Used for | Code |
|---|---|---|
| The `ether8.eth` tree on ENSv2 (registries, resolvers, intents) | Every title, alias and provider is a name in this tree | [`Ether8Tree.sol`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/Ether8Tree.sol) |
| Provider subnames with their own PermissionedResolver and **EAC** grants per record key (`spawn`) | A fleet of agents under one namespace | [`Ether8Tree.sol#L274-L315`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/Ether8Tree.sol#L274-L315) |
| `_sealProvider`: grant the ENSIP-25 key, then the operator gives up its admin roles | Only the provider can edit its agent records | [`Ether8Tree.sol#L326-L333`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/Ether8Tree.sol#L326-L333) |
| **ENSIP-26** `agent-context`, `agent-endpoint[mcp]`; **ENSIP-31** `payment-preference` (one ERC-7930 entry for Sepolia USDC, checked against the draft) | What an agent does, how to reach it over MCP, how it wants to be paid | [`Ether8Tree.sol#L354-L391`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/Ether8Tree.sol#L354-L391) |
| **ENSIP-25** `agent-registration[<ERC-7930 registry>][<id>]` and the ERC-8004 registration that names the ENS name (agents 11888 and 11893) | Name and on-chain agent registry, linked both ways | [`Ether8Tree.sol#L336-L348`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/Ether8Tree.sol#L336-L348) |
| **ENSIP-28** accounts with signed consent | A provider is listed only if every account it operates consented | [`ProviderBook.sol#L109-L127`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/ProviderBook.sol#L109-L127), [`#L247-L276`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/ProviderBook.sol#L247-L276) |
| ENSIP-28 verifier in Solidity (bounded ERC-1271, raw `ecrecover`) and TypeScript (raw `eth_call`, so a wallet cannot redirect it through CCIP-Read) | The same verdicts on and off chain, from shared vectors | [`Ensip28Verifier.sol#L53-L74`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/ensip28/Ensip28Verifier.sol#L53-L74), [`verify.ts#L81-L128`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/ensip28/src/verify.ts#L81-L128), [conformance report](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/reports/ensip28-conformance.json) |
| Title records written on chain (`status`, `rankingRule`, `epoch`, `weights`, `validUntil`, address) | The answer to a search | [`TitleAwarder.sol#L105-L127`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/TitleAwarder.sol#L105-L127), [`#L159-L170`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/TitleAwarder.sol#L159-L170) |
| **Record linking** (`linkToNode`) through AliasManager | `1st.` serves the same record as `best.`; materialised misspellings stay linked | [`AliasManager.sol#L43-L61`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/AliasManager.sol#L43-L61), [`#L70-L77`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/AliasManager.sol#L70-L77) |
| **ENSIP-10 and EIP-3668** at the root: `resolve` reverts `OffchainLookup`; the callback checks the gateway's match on chain | Misspelt and never-registered names | [`SearchResolver.sol#L135-L155`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SearchResolver.sol#L135-L155), [`#L195-L216`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SearchResolver.sol#L195-L216) |
| `materialise` | Anyone can turn a proven match into an on-chain alias | [`SearchResolver.sol#L159-L165`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SearchResolver.sol#L159-L165) |
| IndexRoot | One Merkle root of the search index per commitment | [`IndexRoot.sol#L23-L48`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/IndexRoot.sol#L23-L48) |
| Gateway matcher (bounded edit distance, confidence floor 0.85, asset words never corrected) | The fuzzy half of the search | [`match.ts#L143-L210`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/gateway/src/match.ts#L143-L210) |
| Buyer SDK: resolve through the Universal Resolver, verify the records, route | What an agent runs before it pays | [`resolve.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/resolve.ts), [`verify.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/verify.ts), [`route.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/route.ts) |
| MCP connector: `search`, `resolve` and `explain` tools over the same resolution | Lets any MCP client ask Ether8, at https://ether8.xavio.dev/mcp | [`read.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/src/read.ts), [`ccip.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/src/ccip.ts) |

## Live evidence on Sepolia

Every link goes to Sepolia Etherscan. The live tree is `ether8-v3`; rows marked "previous tree" ran on the tree before it.

| What | Tx |
|---|---|
| An organic title is awarded from probe scores and resolves (previous tree) | [`0x6d81b1ef…0be3`](https://sepolia.etherscan.io/tx/0x6d81b1ef41a03498b06aa57bbd676a9c695331aae12d3f136d3ae5202c2a0be3) |
| The search index root is committed to `IndexRoot` | [`0xf6fe35ed…9ef5`](https://sepolia.etherscan.io/tx/0xf6fe35ed102a92c54ea64f9e62ba1757ff22e5e252d4a1640a09e54bf77b9ef5) |
| Aliases are linked with record linking (5 transactions) | [`0x5b651de2`](https://sepolia.etherscan.io/tx/0x5b651de2d0f77a7c3a4eadcaa5f6632fcda4e39d7015dbeecbb2c60ffd87af42), [`0x77110810`](https://sepolia.etherscan.io/tx/0x77110810e61348a1a3238f504ce30d9be0c0faf97d95c2331281b701e7e844f9), [`0x8d3e36f0`](https://sepolia.etherscan.io/tx/0x8d3e36f0535d868eb7aafa40ec674b43aa01ecbb13211907dd13826f2c7c7932), [`0x2e36f243`](https://sepolia.etherscan.io/tx/0x2e36f2430942aba3e0783b58e22b4d66e5f79368c92e3b734720cd2b35c56366), [`0x3482926a`](https://sepolia.etherscan.io/tx/0x3482926a2e4f32a1bfae6fdb493e7b78646c8182d99871e4bf4f467cbd74ca93) |
| `exchange-eth-to-usd.ether8.eth`, never registered, resolves through the gateway and is then materialised by an unrelated account (251,440 gas) | [`0x585450b4…3a03`](https://sepolia.etherscan.io/tx/0x585450b4602e21ccdfa63877ccec30c95839b2e6981c356d49a6d1fc6c0d3a03) |
| `featured.swap-eth-usd` is written from the result of a Uniswap auction (`rankingRule` sponsored) | [`0xbb3eb8cc…233c`](https://sepolia.etherscan.io/tx/0xbb3eb8cc6ac2139ab09734377397e53f162306b5120d334b2a501537032e233c) |
| A bid from an account that is not among the provider's listed ENSIP-28 accounts reverts on chain (`AccountNotListed`) | [`0x2a61263a…7bb0`](https://sepolia.etherscan.io/tx/0x2a61263a4fa5e98d05965768c5dc66299d88ef624a80172da1760b6d28b47bb0) |
| Planned writes to the tree's anchors raise the watcher's alarm, and the SDK refuses to route while it stands (the alarm itself is off chain) | [`setSubregistry 0x9978c12a…19cd`](https://sepolia.etherscan.io/tx/0x9978c12abe8c9f2d482cc4dac85cc1012eec1c632bd19ac655135eed75f819cd), [`setResolver 0x4e28e88f…63dc`](https://sepolia.etherscan.io/tx/0x4e28e88f08b8aca8757ffe7f5ca5b6adf01035f4dfa0bccb9636e2a3db9b63dc) |

The ENS contracts of the live tree:

| Contract | Address |
|---|---|
| `ether8.eth` root registry | [`0x0E09f6D04F5EF5f52F00700dE539583214989e94`](https://sepolia.etherscan.io/address/0x0E09f6D04F5EF5f52F00700dE539583214989e94) |
| SearchResolver (root resolver of `ether8.eth`) | [`0xc5ADF0cCc579320D31Ac5B430C6683F0Fe73859d`](https://sepolia.etherscan.io/address/0xc5ADF0cCc579320D31Ac5B430C6683F0Fe73859d#code) |
| Title resolver (PermissionedResolver) | [`0xfA9164c6dae0a6FE5162f20Ff4092D554AcF15Cf`](https://sepolia.etherscan.io/address/0xfA9164c6dae0a6FE5162f20Ff4092D554AcF15Cf) |
| Title registry, `swap-eth-usd` | [`0x68455f9132d5AAE6C8A24e3e4D9FEF58ba423FD5`](https://sepolia.etherscan.io/address/0x68455f9132d5AAE6C8A24e3e4D9FEF58ba423FD5) |
| Provider registry (`providers.ether8.eth`) | [`0x5fc79bEaB87bd88428C63e009000f0a940911F0D`](https://sepolia.etherscan.io/address/0x5fc79bEaB87bd88428C63e009000f0a940911F0D) |
| AliasManager | [`0x9E59BE097901958c73288EC4233bA2A359CEe2e3`](https://sepolia.etherscan.io/address/0x9E59BE097901958c73288EC4233bA2A359CEe2e3#code) |
| IndexRoot | [`0xc283f7B22DC4Cd73fAd09CB907E91C272e0b05Eb`](https://sepolia.etherscan.io/address/0xc283f7B22DC4Cd73fAd09CB907E91C272e0b05Eb#code) |
| TitleAwarder | [`0xB32c44C08A2EEc979dBB3d2e028576847E8963C2`](https://sepolia.etherscan.io/address/0xB32c44C08A2EEc979dBB3d2e028576847E8963C2#code) |
| Provider resolvers, alpha and beta | [`0x88bbF1AE2778B791386F7d1723f9B4D29Fa049D1`](https://sepolia.etherscan.io/address/0x88bbF1AE2778B791386F7d1723f9B4D29Fa049D1), [`0xF0422A49474201D02E045fD2aB85A6217734096C`](https://sepolia.etherscan.io/address/0xF0422A49474201D02E045fD2aB85A6217734096C) |

ENS contracts used: the ENSv2 Universal Resolver `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` and the ENSv2 `.eth` registry `0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4`. The ERC-8004 identity registry is `0x8004A818BFB912233c491871b3d84c89A494BD9e`.

### Check it yourself

Any MCP client, or `curl`, can ask the live connector to resolve a misspelt name. It follows CCIP-Read to the gateway the chain lists and returns the checked answer:

```sh
curl -s https://ether8.xavio.dev/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"best.swpethusd.ether8.eth"}}}'
```

The answer names the canonical title (`best.swap-eth-usd.ether8.eth`), says the match was `gateway-corrected`, and gives the holder, `rankingRule`, `epoch`, `weights` and `validUntil` read at a stated block.

## Feedback for ENS

From building Ether8 on Sepolia in December 2026. "Measured" means we ran or probed it ourselves.

- **Stale deployment addresses.** We first queried the addresses in the `sepolia-deployment-2026-09-15` tag and concluded our name was not registered. The live Sepolia deployment is the one in `contracts/deployments/sepolia` at `v2-mainnet-deployment-1`. The default branch also showed `setAlias`, which the deployed resolver does not have. Suggestion: mark older deployment tags as superseded, and say which tag matches the live deployment.
- **Transferring a name cleared its resolver** (measured). That surprised us; a line in the docs would help.
- **Record linking and EAC work well.** We reserve a canonical record before it has a holder, link aliases with `linkToNode`, and later writes reach every alias. Per-key setter roles let each provider edit only its own agent records after we give up our admin roles.
- **CCIP-Read and verification.** viem's `client.call` follows `OffchainLookup`. An ENSIP-28 verifier that uses it can be sent to an attacker's URL by a contract wallet. We use raw `eth_call`. A warning in the ENSIP-28 text or the docs would help other implementers.
- **A wildcard resolver at the root.** Clients that resolve with plain `eth_call` throw on `OffchainLookup` from a CCIP-Read root resolver. Our SDK treats it as unresolved unless search is enabled.
- **Agent ENSIPs.** ENSIP-25, ENSIP-26 and ENSIP-31 records carry no expiry and no signature; only ENSIP-28 has both. For agents paying agents, a stale endpoint or payment preference is a redirection risk if write rights leak.
- **Resolution latency, measured** (Sepolia through a public RPC, n = 30 each, 2026-12-06):
  - Resolving a canonical title takes 451 ms at p50, and a misspelt name, through CCIP-Read and the gateway, takes 2,085 ms. A cached answer, kept only until the record's `validUntil` in chain time, costs a map lookup.
  - The full route an agent runs before paying (resolve, then ENS and ENSIP-28 checks for each provider) took 2,434 ms at p50 when providers were checked in turn and 1,260 ms when checked concurrently. That is 1.93 times faster, measured in one interleaved run.
  - The provider checks, not the name lookup, dominate. ENS reads that clients repeat for every provider (the block time, the registry walk) are worth batching.
- **ERC-8004 registries as a source for discovery** (crawl of 2026-12-06):
  - The identity registries hold tens of thousands of agents on Ethereum, about 1.23 million on Base and 11,942 on Sepolia.
  - Of the newest 2,000 per chain, only 36 described a service we could map to a callable intent.
  - Registrations say who an agent is, rarely what it serves in a form a client can match. That is the gap the [ENS post on ERC-8004](https://ens.domains/blog/post/ens-ai-agent-erc8004) leaves to "registries and frameworks", and the one an ENS name for the question (rather than for the agent) fills.
  - A suggestion: a short ENSIP-26-style convention for a machine-readable service intent in agent records would make these registries searchable.
