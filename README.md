<p align="center">
  <img src="media/ether8_icon.svg" alt="" width="72"><br><br>
  <img src="media/ether8_text_logo_light.svg" alt="Ether8" width="420">
</p>

<div align="center">

# Ether8

### **An agent asks for a service by name, receives the provider that ranks first for that intent, and pays for the call in one transaction.**

A name such as `best.swap-eth-usd` finds the service that earned the traffic, ranked by probe-verified reliability; Uniswap sells the sponsored slots and settles the purchase through a v4 hook.

[![License: MIT](https://img.shields.io/badge/License-MIT-3fcfaa?style=flat-square)](./LICENSE)
[![Network: Sepolia](https://img.shields.io/badge/Network-Sepolia-222222?style=flat-square&logo=ethereum&logoColor=white)](https://sepolia.etherscan.io)
[![ENSv2](https://img.shields.io/badge/ENS-v2-5298FF?style=flat-square)](./ENS.md)
[![Uniswap v4 hook](https://img.shields.io/badge/Uniswap-v4_hook-FF007A?style=flat-square)](./UNISWAP.md)
[![CCA v2.1.0](https://img.shields.io/badge/CCA-v2.1.0-FF007A?style=flat-square)](./UNISWAP.md)
[![Lean 4: 72 theorems](https://img.shields.io/badge/Lean_4-72_theorems-222222?style=flat-square)](#formal-verification)
[![Node 24](https://img.shields.io/badge/Node-24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](#reproduce-locally)
[![ENS · Best Integration of AI Agents with ENSv2](https://img.shields.io/badge/ENS-AI_Agents_with_ENSv2-5298FF?style=flat-square)](./ENS.md)
[![Uniswap Foundation · Build with Uniswap](https://img.shields.io/badge/Uniswap_Foundation-Build_with_Uniswap-FF007A?style=flat-square)](./UNISWAP.md)

**[Why](#why-it-matters)** · **[Try it](#try-it)** · **[How it works](#how-it-works)** · **[Feature → code → test](#feature--code--test)** · **[Proof](#proof-on-testnet)** · **[Reproduce](#reproduce-locally)** · **[Deployments](#deployments)**

</div>

![The Ether8 wordmark loop](media/ether8-loop-bigpac.gif)

<!-- DEMO VIDEO: the user adds the link or embed here. -->
**Demo video:** *to be added.*

Tracks: **ENS · Best Integration of AI Agents with ENSv2** ([ENS.md](./ENS.md)) and **Uniswap Foundation · Build with Uniswap** ([UNISWAP.md](./UNISWAP.md), [FEEDBACK.md](./FEEDBACK.md)). Network: **Ethereum Sepolia**. Live site: **https://ether8.xavio.dev**. MCP connector: **https://ether8.xavio.dev/mcp**. One keyless check: the `curl` in [Quick check](#quick-check-no-keys).

| 6 paid orders settled | 1 ineligible bid reverted | 0 replay differences | 72 Lean theorems | 451 ms / 2,085 ms |
|---|---|---|---|---|
| through the live v4 hook: 3 released, 2 refunded, 1 burned | by the CCA validation hook on Sepolia, while 2 eligible bids filled | over 55 routing snapshots and 6 sponsored assignments | no `sorry`, `admit` or `axiom` | p50 to resolve a title, and a misspelt name through CCIP-Read (n = 30) |

> ### ⚠️ Sepolia · testnet build · unaudited
> Ether8 runs on **Ethereum Sepolia only**, on the deployed ENSv2 contracts. It has **not been independently audited**, and every provider and prober today is run by the team. Measured figures come from a small number of live runs; read them as measured, not guaranteed.

**Ether8** (read: *etherate*) is intent search for agents, built as ENS name resolution. An agent asks for a service by name, receives the provider that ranks first for that intent, and pays for the call in one transaction. An agent that needs a service resolves a name such as `best.swap-eth-usd.ether8.eth`, and the name answers with the provider that holds that title this epoch.

- **Organic titles** (`best.`, `cheapest.`, `second.`, with aliases such as `1st.`) are awarded from bonded commit-reveal probes. No payment is involved.
- **The sponsored title** `featured.` is sold as routing units in a quality-gated **Uniswap Continuous Clearing Auction (CCA)**.
- **A purchase is one swap** through a Uniswap v4 hook, **RouteHook**. It picks the provider in `beforeSwap`, holds the payment as ERC-6909 claims, and settles on delivery.
- **A misspelt or never-seen name** (`best.swpethusd.ether8.eth`) resolves through CCIP-Read to a signed, Merkle-proven match that the resolver checks on chain.

## Why it matters

- **The answer is a public record, not a vendor's ranking.** Any ENS client can resolve `best.swap-eth-usd.ether8.eth` and read who holds it, under which rule, for which epoch and until when. Nobody has to trust a catalogue's API to know why a provider was chosen.
- **Earned and paid answers are kept apart.** Organic titles come only from bonded probes; the sponsored title is sold in an open auction, labelled `featured.`, and only providers above the quality floor can bid.
- **The money stays in escrow until the service is delivered.** The same v4 hook that sells the call holds the payment, so a provider that does not deliver is not paid and loses part of its bond.

## Why ENS

ENS is where the question lives. ENSv2 lets Ether8 reserve a canonical title before anyone holds it, link aliases to it with record linking, and write the answer from contracts rather than by hand. CCIP-Read at the root lets a name nobody registered, including a misspelling, resolve to a checked answer. Each provider is an ENS subname whose agent records (ENSIP-25, 26, 28 and 31) only it can edit. Live, `exchange-eth-to-usd.ether8.eth`, never registered, resolved through the gateway and was then made permanent by an unrelated account in [`0x585450b4…`](https://sepolia.etherscan.io/tx/0x585450b4602e21ccdfa63877ccec30c95839b2e6981c356d49a6d1fc6c0d3a03). **[ENS.md](./ENS.md)** has every part, its code, the evidence and our feedback.

## Why Uniswap

Uniswap is where the money moves. A v4 hook with custom accounting lets one Universal Router swap be the whole purchase: the hook fills the swap itself, picks the provider and keeps the payment as ERC-6909 claims until delivery. A CCA gives the sponsored title a fair, open price, and its validation hook lets Ether8 gate every bid on measured quality and ENSIP-28 consent. Live, an ineligible bid reverted on chain in [`0x2a61263a…`](https://sepolia.etherscan.io/tx/0x2a61263a4fa5e98d05965768c5dc66299d88ef624a80172da1760b6d28b47bb0) and three sponsored orders followed the auction's unit weights exactly. **[UNISWAP.md](./UNISWAP.md)** has every part, its code and the evidence; **[FEEDBACK.md](./FEEDBACK.md)** has our measured feedback.

## The problem

Agents that pay for services need to choose a provider, and today they choose from a catalogue.

- **Catalogues are lists, not answers.** A vendor API or a registry returns candidates; the agent's own code decides, usually by whoever paid to be listed or whoever came first.
- **Names identify agents, not needs.** An ENS name for an agent says who it is. Nothing tells an agent which name to resolve for "swap ETH to USD, reliably".
- **Reputation is cheap to fake.** Star ratings and self-reported uptime cost nothing to inflate.
- **Paid placement is invisible.** Where placement is sold, buyers cannot tell sponsored answers from earned ones.
- **Payment and delivery are separate.** An agent that pays up front has no recourse when the call never comes back.

## How Ether8 solves it

Ether8 makes the need itself a name, and makes every answer earned in the open.

1. **The question is the name.** `best.swap-eth-usd.ether8.eth` resolves in any ENS client that supports ENSv2 and CCIP-Read, misspellings included.
2. **Organic answers come from bonded probes.** Probers commit and reveal measurements of each provider; the median wins, and probers who deviate from it are slashed. The scores become weights, and the weights become the title record, with no person in the loop.
3. **Sponsored answers are labelled and gated.** `featured.` is sold in a CCA that only providers above the quality floor can bid in. The units bought become routing weight in a separate pool.
4. **The purchase is escrowed by the same system.** One Universal Router swap buys a call. The v4 hook picks the provider from the epoch's weights and holds the payment until delivery.

Around this, Ether8 adds:

- **Agent identity.** Each provider is an ENS subname with ENSIP-25/26/28/31 records, sealed so only it can edit them, and linked both ways to its ERC-8004 registration.
- **Settlement.** Release on a co-signed receipt, refund on non-delivery with a bond penalty, burn on dispute, slash on equivocation.
- **An integrity watch.** A watcher reads block access lists and raises an alarm on unexpected writes to the tree; the buyer SDK stops routing while an alarm stands.
- **An MCP connector.** Any MCP client can search, explain an answer, quote, prepare a purchase or a bid, and check eligibility at https://ether8.xavio.dev/mcp. It prepares calldata and never holds a key.

## Try it

### Quick check (no keys)

The live MCP connector answers plain JSON-RPC over HTTP. This asks it to resolve a misspelt name:

```sh
curl -s https://ether8.xavio.dev/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"best.swpethusd.ether8.eth"}}}'
```

The structured part of the answer, trimmed (read on 2026-12-06; the holder, weights and epoch change every epoch):

```json
{
  "status": "ok",
  "query": "best.swpethusd.ether8.eth",
  "state": "live",
  "canonical": "best.swap-eth-usd.ether8.eth",
  "match": { "kind": "gateway-corrected" },
  "answer": {
    "holder": "0x66F754Db3C1Cb5A9354f7a4ccFd15AA9BE789412",
    "status": "live", "family": "organic", "rankingRule": "organic-v1",
    "epoch": "5988577",
    "weights": [{ "address": "0x66F7…9412", "weight": 5108 }, { "address": "0x66AB…F04b", "weight": 4892 }],
    "validUntil": "1796573700", "readAtBlock": "12283263"
  }
}
```

`"method":"tools/list"` lists the 13 tools; `list_intents`, `explain` and `auction_status` take no keys either.

### In the browser

Every value on the site is read from chain through the Universal Resolver and the `ether8.eth` tree; there are no fixtures, and signing in only reads your address.

1. **Search.** Open https://ether8.xavio.dev and type `best.swap-eth-usd`, or a misspelling such as `best.swpethusd`.
2. **Read the answer.** The result shows the holder, why it holds the title (ranking rule and epoch), when to resolve again, the sponsored title, the other ranked titles, and every routed provider with its share and probe score.
3. **Look at the auction.** Open https://ether8.xavio.dev/auction for the sale of `featured.swap-eth-usd`: clearing price, units sold, bids, and the eligibility checks a bid must pass.
4. **Check a transaction.** Open the award [`0xbb3eb8cc…`](https://sepolia.etherscan.io/tx/0xbb3eb8cc6ac2139ab09734377397e53f162306b5120d334b2a501537032e233c) on Etherscan: the auction's result is written as the `featured.` title and the sponsored pool is synced.

![Search: a name under ether8.eth, resolved live on Sepolia](media/search-1440-light.png)
![Results: the title's holder, the reason, the other titles and every routed provider](media/results-1440-light.png)
![Auction: the sale of featured.swap-eth-usd and the eligibility checks](media/auction-1440-light.png)

### Names to resolve

Resolve these in any ENS client that supports ENSv2 and CCIP-Read on Sepolia, or with viem's `getEnsAddress` and `getEnsText` against the Universal Resolver `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`. Read the `status` and `canonical` text records as well as the address.

| Name | What happens |
|---|---|
| `best.swap-eth-usd.ether8.eth` | A canonical title. It resolves on chain to this epoch's holder, with `status=live` |
| `1st.swap-eth-usd.ether8.eth` | An alias. ENSv2 record linking serves the same record as `best.` |
| `exchange-eth-to-usd.ether8.eth` | Never registered. It resolved through the gateway to `best.swap-eth-usd`, was then materialised, and now resolves on chain |
| `best.swpethusd.ether8.eth` | A misspelling. The root resolver reverts `OffchainLookup`; the gateway returns a signed match with a Merkle proof; the callback checks it on chain |
| `alpha.providers.ether8.eth` | A provider subname with its agent records |
| `featured.swap-eth-usd.ether8.eth` | The sponsored title. Awarded live in epoch 5988477 (see [Proof on testnet](#proof-on-testnet)). Titles last one epoch, so until a sale runs every epoch (v4) the record you read is expired: `status` still says live, so read `validUntil`, as the SDK does, and clients refuse it |

### Buy a call

This spends Sepolia ETH; keep the buyer key outside the repository.

```sh
cd packages/sdk && npm install
node src/cli.ts route --intent swap-eth-usd                     # dry run: resolve, verify, choose
node src/cli.ts buy --intent swap-eth-usd --max-eth 0.001 --request \
  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_swap","arguments":{"amountInWei":"1000000000000000"}}}'
```

## How it works

### Market roles

Five kinds of party take part. Each acts through a contract, and the contracts write the answers.

```mermaid
flowchart LR
    Prober["Probers<br/>bond, commit, reveal"]
    Provider["Provider agents<br/>ENS subname, bond, deliver"]
    Keeper["Keeper (anyone)<br/>close, publish, sync"]
    Bidder["Providers' operator accounts<br/>bid for featured."]
    Buyer["Buyer agents<br/>resolve, pay, release"]

    ScoreBook["ScoreBook"]
    Ranker["OrganicRanker"]
    Market["SponsoredMarket<br/>CCA + EligibilityHook"]
    Titles["ether8.eth titles"]
    Hook["RouteHook pools"]

    Prober -->|"measure"| Provider
    Prober -->|"scores"| ScoreBook
    Keeper -->|"close"| ScoreBook
    Keeper -->|"publish"| Ranker
    Keeper -->|"sync"| Hook
    ScoreBook --> Ranker -->|"best., cheapest., second."| Titles
    Bidder -->|"bids"| Market -->|"featured."| Titles
    Buyer -->|"resolve"| Titles
    Buyer -->|"one swap"| Hook
    Hook -->|"routes the order"| Provider
    Provider -->|"deliver"| Hook
```

### System architecture

```mermaid
flowchart TB
    subgraph Clients["Agents and ENS clients"]
        Agent["Buyer agent<br/>packages/sdk"]
        ENSApp["Any ENSv2 client<br/>(Universal Resolver)"]
        Site["Site and MCP connector<br/>ether8.xavio.dev"]
    end

    subgraph ENS["ether8.eth on ENSv2 (Sepolia)"]
        Root["SearchResolver<br/>ENSIP-10 · EIP-3668"]
        Titles["Title records<br/>PermissionedResolver · record linking"]
        Providers["providers.ether8.eth<br/>ENSIP-25/26/28/31 · EAC"]
        Index["IndexRoot<br/>Merkle root of the index"]
    end

    subgraph Ranking["Ranking"]
        Probers["Probers<br/>commit · reveal"]
        ScoreBook["ScoreBook<br/>median · slash"]
        Organic["OrganicRanker"]
        Market["SponsoredMarket<br/>CCA + EligibilityHook"]
        Awarder["TitleAwarder"]
    end

    subgraph V4["Uniswap v4 (Sepolia)"]
        Router["Universal Router"]
        PM["PoolManager"]
        Hook["RouteHook<br/>beforeSwap · ERC-6909 escrow"]
    end

    Gateway["Search gateway<br/>packages/gateway (Cloud Run)"]
    ProviderAgents["Provider agents<br/>MCP · x402"]
    Watcher["Watcher<br/>block access lists"]

    Agent --> ENSApp --> Root
    Site --> ENSApp
    Root -->|"OffchainLookup"| Gateway
    Gateway -->|"signed match + proof"| Root
    Root --> Index
    Root --> Titles
    Probers --> ScoreBook --> Organic --> Awarder --> Titles
    Market --> Awarder
    Agent -->|"one swap"| Router --> PM --> Hook
    Hook -->|"organic weights (sync)"| Organic
    Hook -->|"sponsored weights (sync)"| Market
    ProviderAgents -->|"deliver"| Hook
    Agent -->|"call"| ProviderAgents
    Watcher -.->|"alarms"| Agent
```

### One epoch, from probe to route

An epoch lasts 300 s on the live tree. Probes measured in one epoch decide the titles and the routing of the next.

```mermaid
sequenceDiagram
    autonumber
    participant P as Probers
    participant S as ScoreBook
    participant K as Keeper (anyone)
    participant R as OrganicRanker
    participant T as TitleAwarder
    participant H as RouteHook
    actor B as Buyer agent

    Note over P,S: Epoch N
    P->>S: commit(epoch, provider, hash), seconds 0–216
    P->>S: reveal(measurement, salt), seconds 216–288
    Note over K,H: Epoch N+1
    K->>S: close(N): median per provider, deviating probers slashed
    K->>R: close(intent): rank on N's scores
    R->>T: award best., cheapest., second.: holder, weights, epoch, validUntil
    K->>H: sync(intent): snapshot of bonded, opted-in members
    B->>H: buy: provider picked by SWRR from the snapshot
```

A title that is not refreshed expires within an epoch. `OrganicRanker.close` publishes once per epoch and only after the previous epoch's scores are closed; `sync` runs once per published epoch.

### The sponsored auction

```mermaid
flowchart LR
    Open["SponsoredMarket.open<br/>one CCA per intent and epoch,<br/>through the canonical factory"]
    Bid["submitBid from a provider's<br/>operator account"]
    Gate{"EligibilityHook.validate<br/>live name · probation · score floor ·<br/>ENSIP-28 account · min bid · caps"}
    Revert["Bid reverts<br/>ValidationHookCallFailed"]
    End["Auction ends<br/>clearing price set"]
    Claim["exitBid or exitPartiallyFilledBid,<br/>then claimTokens"]
    Units["RoutingUnits<br/>time-weighted, transfer-gated"]
    Award["SponsoredMarket.award<br/>writes featured."]
    Sync["RouteHook.sync(featured pool)<br/>weight = units × score"]
    Route["Sponsored orders routed by SWRR"]

    Open --> Bid --> Gate
    Gate -->|"fails"| Revert
    Gate -->|"passes"| End --> Claim --> Units --> Award --> Sync --> Route
```

The award waits until every filled bid is exited and claimed, so the first caller cannot decide it from partial claims. Units that were not sold leave the score ranking in place.

### Resolving a misspelt name

```mermaid
sequenceDiagram
    actor A as Agent
    participant UR as Universal Resolver
    participant SR as SearchResolver
    participant G as Search gateway
    participant T as Title resolver

    A->>UR: resolve("best.swpethusd.ether8.eth", addr)
    UR->>SR: resolve(name, data)
    SR-->>UR: revert OffchainLookup(gateway URLs, extraData)
    UR->>G: name, data
    G-->>G: match against the pinned dictionary (edit distance ≤ 2, confidence ≥ 0.85)
    G-->>UR: signed match + Merkle proof
    UR->>SR: resolveCallback(response, extraData)
    SR-->>SR: signature · dictionary hash · proof vs IndexRoot · canonical reserved and live
    SR->>T: record of best.swap-eth-usd
    T-->>A: holder address · status=live · canonical
    Note over A: The agent shows `canonical` and re-resolves it before paying
```

### Buying a call

```mermaid
sequenceDiagram
    actor B as Buyer agent
    participant R as Universal Router
    participant M as PoolManager
    participant H as RouteHook
    participant P as Provider agent

    B->>B: route(): resolve, verify records and ENSIP-28 accounts, check watcher alarms
    B->>R: V4_SWAP ETH→USDC→1 ticket, SETTLE_ALL, TAKE_ALL, SWEEP
    R->>M: swap (hookData: signed order)
    M->>H: beforeSwap
    H-->>H: check order · pick provider (SWRR) · reserve bond · USDC → ERC-6909 claims
    H-->>B: Routed(orderId, provider)
    B->>P: MCP tool call with the order id
    P->>H: deliver(responseHash)
    P-->>B: response + signed receipt
    B->>H: release(receipt)
    H-->>P: price (the fee stays in RouteHook; sweep sends it to the treasury)
    Note over B,H: No delivery in the window → refund, bond penalty · Dispute → price burned
```

## Feature → code → test

Code and test links are pinned to commit [`e225bb1`](https://github.com/charlesms1246/ether8/tree/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71). Solidity test names are functions in the linked file; TypeScript test names are quoted test titles. The per-part code tables are in [ENS.md](./ENS.md#where-ens-is-used) and [UNISWAP.md](./UNISWAP.md#where-uniswap-is-used).

| Feature | Code | Test |
|---|---|---|
| Canonical titles, aliases by record linking, the default record for unknown names | [TitleAwarder.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/TitleAwarder.sol), [AliasManager.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/AliasManager.sol) | [EnsTree.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/EnsTree.t.sol): `test_aliasesServeTheSameRecord`, `test_awardedCanonicalResolvesToRouting`, `test_unknownNamesResolveToTheDefaultRecord`; Lean [Alias.lean](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/lean/Ether8/Alias.lean) |
| Provider agent records, sealed so only the provider edits them | `spawn`, `_sealProvider` in [Ether8Tree.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/Ether8Tree.sol) | [EnsTree.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/EnsTree.t.sol): `test_providerWritesOnlyItsOwnRecords`, `test_operatorWritesOnlyItsKeysOnASealedProvider`, `test_providerRecordsResolve` |
| Search of misspelt and never-registered names through CCIP-Read | [SearchResolver.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SearchResolver.sol), [IndexRoot.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/IndexRoot.sol), gateway [match.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/gateway/src/match.ts) | [Search.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/Search.t.sol): `test_typoResolvesToTheCanonicalRecords`, `test_tamperedProofFails`, `test_throughTheUniversalResolverATamperedProofReverts`, `test_canonicalMustBeLive`; [match.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/gateway/test/match.test.ts), [e2e.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/gateway/test/e2e.test.ts) |
| `materialise`: anyone turns a proven match into an alias | [SearchResolver.sol#L159-L165](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SearchResolver.sol#L159-L165) | [Search.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/Search.t.sol): `test_materialiseChecksLikeTheCallback`, `test_materialiseNeverMovesALink`; "after materialise the name resolves with no gateway" in [e2e.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/gateway/test/e2e.test.ts) |
| ENSIP-28 account verification, on and off chain | [Ensip28Verifier.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/ensip28/Ensip28Verifier.sol), [verify.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/ensip28/src/verify.ts) | [Ensip28Verifier.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/ensip28/Ensip28Verifier.t.sol): `test_vectors`, `test_returnBombIsBounded`; [vectors.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/ensip28/test/vectors.test.ts); Lean [Ensip28.lean](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/lean/Ether8/Ensip28.lean); [conformance report](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/reports/ensip28-conformance.json) |
| Bonded commit-reveal probes, median scores, slashing | [ScoreBook.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/ScoreBook.sol), prober [prober.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/agents/src/prober.ts) | [Routing.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/Routing.t.sol): `test_exit1_dishonestProberIsSlashed`, `test_twoLiarsOfFiveAreOutvoted`, `test_commitAndRevealRules`, `test_aProberThatDoesNotCommitIsBenched` |
| Organic ranking and titles, with no person in the loop | [OrganicRanker.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/OrganicRanker.sol) | [Routing.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/Routing.t.sol): `test_exit2_organicTitleIsAwardedFromScoresAndResolves`, `test_exit3_belowFloorGetsNoOrganicWeight`, `test_onlyTheRankerAwards`; Lean [Routing.lean](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/lean/Ether8/Routing.lean) |
| The purchase as one swap: no liquidity, one ticket, `BeforeSwapDelta`, ERC-6909 claims | [RouteHook.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol), SDK [buy.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/buy.ts) | [RouteHook.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/route/RouteHook.t.sol): `test_buyDeliverRelease`, `test_onlyOneTicketExactOutput`, `test_noLiquidityNoDonationsNoOtherPools`, `test_permissionBits`; [RouteHookFork.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/route/RouteHookFork.t.sol): `test_ethToTicketInOneTransaction`; [buy.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/test/buy.test.ts) on a Sepolia fork |
| Provider selection by SWRR | [Swrr.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/Swrr.sol) | [Swrr.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/route/Swrr.t.sol): `test_leanTraces`, `testFuzz_matchesLeanStep`; Lean [Swrr.lean](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/lean/Ether8/Swrr.lean); replayer [replay.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/replayer/test/replay.test.ts) |
| Escrow: release, refund with bond penalty, dispute and burn, slash on equivocation | [Escrow.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/Escrow.sol), [RouteHook.sol#L413-L525](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L413-L525) | [EscrowInvariant.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/route/EscrowInvariant.t.sol): `invariant_conservation`, `invariant_matchesLeanApply`; [RouteHook.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/route/RouteHook.t.sol): `test_refundPenalisesTheBond`, `test_disputeBurns`, `test_slashOnConflictingReceipts`; Lean [Escrow.lean](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/lean/Ether8/Escrow.lean) |
| Steering does not pay | RouteHook selection and fees | [Steering.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/route/Steering.t.sol) (17 tests on a Sepolia fork); Lean `steering_unprofitable` in [Swrr.lean](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/lean/Ether8/Swrr.lean) |
| The sponsored CCA: gated bids, claims before the award, time-weighted units | [SponsoredMarket.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SponsoredMarket.sol), [RoutingUnits.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/RoutingUnits.sol), [EligibilityHook.sol](https://github.com/xavio2495/continuous-clearing-auction/blob/d5202cd4a8cdaf5b2753ac74e52dafed3134a8a6/src/periphery/validationHooks/EligibilityHook.sol) | [Sponsored.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/Sponsored.t.sol): `test_ineligibleBidsRevertWithTheirReason`, `test_theAwardWaitsForEveryClaim`, `test_partlyFilledBidsAreClaimedBeforeTheAward`, `test_unitsStayWithEligibleProvidersAndWeighByTimeHeld`; [SponsoredRoute.t.sol](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/test/route/SponsoredRoute.t.sol): `test_ordersFollowTheUnitWeights`; Lean `fill_eligible`, `title_top` in [Routing.lean](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/lean/Ether8/Routing.lean) |
| Buyer SDK: resolve, verify, route, cache until `validUntil` | [route.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/route.ts), [cache.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/cache.ts) | [cache.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/test/cache.test.ts): "a live answer is kept until validUntil less the margin, then read again", "an alarm on the title, the tree or a routed provider drops what it reaches, and only that" |
| Integrity watcher on block access lists | [watcher.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/watcher/src/watcher.ts), [policy.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/watcher/src/policy.ts) | [exit.fork.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/watcher/test/exit.fork.test.ts): "an unexpected registry write raises an alarm and the buyer stops routing the title" |
| MCP connector at `/mcp` | [server.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/src/server.ts), [route.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/web/app/mcp/route.ts) | [mcp.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/test/mcp.test.ts): "every tool is listed, read-only by annotation, with a bounded input schema"; [sale.fork.test.ts](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/test/sale.fork.test.ts) |

## Proof on testnet

Every link goes to Sepolia Etherscan. The live tree is `ether8-v3`; rows marked "previous tree" ran on the tree before it.

| What | Tx |
|---|---|
| A dishonest prober is slashed by `ScoreBook.close` (previous tree) | [`0xc5a1d2e6…cbaf6`](https://sepolia.etherscan.io/tx/0xc5a1d2e6db05f8c4aeaea4c0ccf3ffe0ffee53179889420376192dd5075cbaf6) |
| An organic title is awarded from scores (previous tree) | [`0x6d81b1ef…0be3`](https://sepolia.etherscan.io/tx/0x6d81b1ef41a03498b06aa57bbd676a9c695331aae12d3f136d3ae5202c2a0be3) |
| The search index root is committed to `IndexRoot` | [`0xf6fe35ed…9ef5`](https://sepolia.etherscan.io/tx/0xf6fe35ed102a92c54ea64f9e62ba1757ff22e5e252d4a1640a09e54bf77b9ef5) |
| Aliases are linked with record linking (5 transactions) | [`0x5b651de2`](https://sepolia.etherscan.io/tx/0x5b651de2d0f77a7c3a4eadcaa5f6632fcda4e39d7015dbeecbb2c60ffd87af42), [`0x77110810`](https://sepolia.etherscan.io/tx/0x77110810e61348a1a3238f504ce30d9be0c0faf97d95c2331281b701e7e844f9), [`0x8d3e36f0`](https://sepolia.etherscan.io/tx/0x8d3e36f0535d868eb7aafa40ec674b43aa01ecbb13211907dd13826f2c7c7932), [`0x2e36f243`](https://sepolia.etherscan.io/tx/0x2e36f2430942aba3e0783b58e22b4d66e5f79368c92e3b734720cd2b35c56366), [`0x3482926a`](https://sepolia.etherscan.io/tx/0x3482926a2e4f32a1bfae6fdb493e7b78646c8182d99871e4bf4f467cbd74ca93) |
| A never-registered name resolves through the gateway, then is materialised by an unrelated account (251,440 gas) | [materialise `0x585450b4…3a03`](https://sepolia.etherscan.io/tx/0x585450b4602e21ccdfa63877ccec30c95839b2e6981c356d49a6d1fc6c0d3a03) |
| **Order 1**: ETH to one ticket in one Universal Router transaction, delivered and released | [buy `0x799bbfc8…3ac7`](https://sepolia.etherscan.io/tx/0x799bbfc898565b14dfc2e0ea7416ba199280f1a0477c1c784e1515073ac13ac7), [deliver `0x8dc37f6a…0478`](https://sepolia.etherscan.io/tx/0x8dc37f6abfbff04534e84d48cf7c283e77c070fab07ca7c5e9e89b34fe300478), [release `0x4e4cb8c2…129a`](https://sepolia.etherscan.io/tx/0x4e4cb8c244088cbb3f3b328744843ee2f81f120c65eebcb3919c62ba1967129a) |
| **Order 2**: not delivered, refunded after the 120 s window; the provider's bond paid the penalty | [buy `0x0c0bd065…3322`](https://sepolia.etherscan.io/tx/0x0c0bd0651137793d6739fc29564d92dda69e4960b96a245234298690692f3322), [refund `0x585421fd…96cd`](https://sepolia.etherscan.io/tx/0x585421fd5756bdf29e4b46c2427692d5e3037f44eeb9bbf7de7ee4af782a96cd) |
| **Order 3**: delivered, disputed, burned after the 600 s window | [buy `0x97edde65…96f5`](https://sepolia.etherscan.io/tx/0x97edde6589f0ac537fac7d90781ebe36c523e800369916a7c6ea66f9b2f096f5), [dispute `0x54c9e3c9…392c`](https://sepolia.etherscan.io/tx/0x54c9e3c9dd6562e189641b24ba84fc5fcbf705c5063c0385f1bcf7698f77392c), [resolveDispute `0xe373ef14…69d8`](https://sepolia.etherscan.io/tx/0xe373ef144186edf556949c6614e77eb5044b2b85801784bb8f8e04d9c4f069d8) |
| **Sponsored auction**: opened through the CCA factory (sale epoch 5988477); two eligible bids accepted from the providers' operator accounts | [open `0xfc21f76b…a727`](https://sepolia.etherscan.io/tx/0xfc21f76baa79d17a102b41d63558dc3836238aaea0af797aa193fbc409f1a727) |
| **An ineligible bid reverts on chain** (`ValidationHookCallFailed` wrapping `AccountNotListed`; status 0, 311,130 gas) | [`0x2a61263a…7bb0`](https://sepolia.etherscan.io/tx/0x2a61263a4fa5e98d05965768c5dc66299d88ef624a80172da1760b6d28b47bb0) |
| **`featured.` awarded** (`ranking=sponsored`, alpha), sponsored pool synced at 6739 / 3261 (961,185 gas) | [award `0xbb3eb8cc…233c`](https://sepolia.etherscan.io/tx/0xbb3eb8cc6ac2139ab09734377397e53f162306b5120d334b2a501537032e233c) |
| **Sponsored orders follow unit weights**: three `featured` buys routed alpha, beta, alpha, exactly the SWRR sequence for 6739 / 3261; two released through the public site, one lapsed and refunded | buys [`0xd2602b00`](https://sepolia.etherscan.io/tx/0xd2602b003f2759f65be52191d04a5909d6aab9885a288626ab3f19a645120ddb), [`0x5e19e41a`](https://sepolia.etherscan.io/tx/0x5e19e41a1e20d3226ebac4da2e7095acb2136a7242f10d3947fa0d9b79fab4e1), [`0xd7931816`](https://sepolia.etherscan.io/tx/0xd793181614e5cfd85f7374ab261ce1fcb852462c86cf85c5770b53ba93138bba); released [`0xe603bc7b`](https://sepolia.etherscan.io/tx/0xe603bc7b2492fb5641d0f1c0587f66f09fe15d0d7b3f1dbc9adace9f7dde6f89), [`0x59209fcd`](https://sepolia.etherscan.io/tx/0x59209fcdb8f680c01666a4e4031ac94421525feb674bcae3302d1cec60c63340); refunded [`0x66e77f8a`](https://sepolia.etherscan.io/tx/0x66e77f8a9673af770a7dc42b8a66c3992598128a63510f1f37ea76f9c9608467) |
| The replayer recomputes every `Routed` selection from events | Blocks 12279646–12281039: 55 snapshots, 6 assignments, **0 differences** |
| Planned redeploy writes raised the watcher's `anchor_changed` alarm, and the SDK refused to route (the alarm is off chain) | [setSubregistry `0x9978c12a…19cd`](https://sepolia.etherscan.io/tx/0x9978c12abe8c9f2d482cc4dac85cc1012eec1c632bd19ac655135eed75f819cd), [setResolver `0x4e28e88f…63dc`](https://sepolia.etherscan.io/tx/0x4e28e88f08b8aca8757ffe7f5ca5b6adf01035f4dfa0bccb9636e2a3db9b63dc) |

Order prices come from rule v1 of `swap-eth-usd`: price 0.01 USDC, fee 0.001 USDC, delivery window 120 s, challenge window 600 s, provider bond 0.1 USDC. `RouteHook.burned()` read 32000 (0.032 USDC) on 2026-12-06: burned prices and non-delivery penalties together.

### Measured

| | Result |
|---|---|
| A routed purchase swap, 16 members, cold | about 140.9k gas more than a plain swap |
| `deliver` · `release` | 26.6k · 43.8k gas (77.5k for a provider's first payout) |
| Eligible CCA bids through EligibilityHook | 2,146,555 and 1,535,429 gas |
| Resolving a canonical title (p50, n = 30) | 451 ms |
| Resolving a misspelling through CCIP-Read and the gateway (p50, n = 30) | 2,085 ms |
| Full pre-payment route (resolve, verify each provider, choose; p50) | 1,260 ms with concurrent checks, 2,434 ms in turn: **1.93× faster**, one interleaved run |
| Organic ranking against the same epoch's probe scores (2 providers, one window: 106 epochs, blocks 12279646–12282373) | pairwise agreement **0.68** (chance 0.5); top pick held in 72 epochs; mean regret 31 score points |

The ranking figure is about two providers in one window; it is not a general claim about ranking quality. The evaluator is [`packages/replayer`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/replayer/src/evaluate.ts) (`npm run -s eval`).

### Fork-tested only

| Claim | Evidence |
|---|---|
| Steering does not pay | 17 steering tests on a Sepolia fork; Lean `steering_unprofitable` |
| A scripted unexpected registry write raises an alarm and the buyer stops | Watcher `exit.fork` test on a fork of the live tree |

### Formal verification

The Lean 4 project in [`lean/`](./lean) (toolchain `v4.36.0`, no external libraries) has **72 theorems** across six files. A grep finds no `sorry`, `admit` or `axiom`, and `lake build Ether8` completes.

| File | Theorems | What it proves |
|---|---|---|
| [`Swrr.lean`](./lean/Ether8/Swrr.lean) | 20 | Each window of Σw orders gives member i exactly w_i wins (`window_share`); no member is ever a whole order ahead (`never_one_order_ahead`); steering nets at most −fee per attacker order (`steering_unprofitable`, `steering_loses`) |
| [`Escrow.lean`](./lean/Ether8/Escrow.lean) | 10 | Claims always equal held orders plus fees plus burned (`conservation`); release, refund and burn each need their conditions; a disputed order is never refunded; settled orders are final |
| [`Routing.lean`](./lean/Ether8/Routing.lean) | 18 | Every filled bid passed the eligibility gate (`fill_eligible`); the title goes to the top eligible holder (`title_top`); organic weight goes only to providers at or above the floor; weights sum correctly |
| [`Alias.lean`](./lean/Ether8/Alias.lean) | 7 | Writes to a canonical record reach every alias (`aliases_follow`); a name with no record serves the default (`unknown_is_default`) |
| [`Ensip28.lean`](./lean/Ether8/Ensip28.lean) | 6 | ENSIP-28 verification as a decision procedure: the consent window, independence of each account's verdict, no replay for EOAs |
| [`Sum.lean`](./lean/Ether8/Sum.lean) | 11 | Finite-sum lemmas used by the others |

The proofs are about models. The Solidity matches them by design and by tests: the Swrr library is fuzzed against traces exported from Lean (`lake exe vectors`), and the ENSIP-28 vectors come from the Lean model. Bonds and reservations in RouteHook, prober benching in ScoreBook and the governance flows are tested, not proved: the models do not cover them.

## Reproduce locally

**Prerequisites:** Foundry, Node 24 and elan. Settings go in `.env` (git-ignored); keep keys in a separate file outside the repository and load both.

```sh
# Contracts
cd contracts && ./setup.sh && forge build
forge test                                  # fork tests need SEPOLIA_RPC_URL and the deployed addresses

# Lean proofs and the shared vectors
cd lean && lake build && lake exe vectors
cd packages/vectors && npm install && npm run sign

# Each package (likewise ensip28, names, indexer, gateway, agents, replayer, watcher, connector, signals)
cd packages/sdk && npm install && npm test

# ENSIP-28 conformance report
./scripts/conformance.sh

# Ranking evaluation over live events
cd packages/replayer && npm run -s eval -- --from 12279646
```

- **Gateway:** `cd packages/gateway && npm start` with `SEPOLIA_RPC_URL`, `SEARCH_RESOLVER` and `GATEWAY_SIGNER_KEY`. It serves a crawled index (`packages/indexer`, `npm run crawl`) and refuses to start if the index does not match its committed root.
- **Site:** `cd web && npm install && npm run dev` with `SEPOLIA_RPC_URL` and `ENS_UNIVERSAL_RESOLVER`. Optional: `ROUTE_HOOK`, `ERC8004_IDENTITY_REGISTRY`, `ETHER8_FROM_BLOCK`, `ETHERSCAN_API_KEY`, `AGENTS_ORIGINS`. Every Ether8 contract is discovered from chain.

### Test results

Measured on 2026-12-06, with the Sepolia-fork suites reading live state. The connector and signals packages were run at commit `e225bb1`; the rest at commit `425bc87`.

| Suite | Result |
|---|---|
| Foundry (15 suites including Sepolia-fork suites) | 187 passed |
| `packages/ensip28` | 58 passed |
| `packages/agents` | 56 passed |
| `packages/indexer` | 56 passed, 2 opt-in live tests skipped |
| `packages/connector` | 51 passed, 3 opt-in live tests skipped |
| `packages/watcher` | 28 passed |
| `packages/gateway` | 26 passed |
| `packages/sdk` | 22 passed, 3 opt-in live tests skipped |
| `packages/names` | 11 passed |
| `packages/signals` | 9 passed, 1 skipped |
| `packages/replayer` | 9 passed |
| Lean (`lake build Ether8`) | 72 theorems, no `sorry`, `admit` or `axiom` |

The fork suites fork a recent block from a public RPC pool; if a lagging node is asked for that block, `setUp` fails with "block not found" and a rerun passes.

## Deployments

Sepolia, tree `ether8-v3`. **Every Ether8 contract is source-verified on Etherscan:** the 13 contracts deployed directly, the two pool tickets and the two routing-unit contracts.

| Contract | Address |
|---|---|
| `ether8.eth` root registry | [`0x0E09f6D04F5EF5f52F00700dE539583214989e94`](https://sepolia.etherscan.io/address/0x0E09f6D04F5EF5f52F00700dE539583214989e94) |
| Provider registry (`providers.ether8.eth`) | [`0x5fc79bEaB87bd88428C63e009000f0a940911F0D`](https://sepolia.etherscan.io/address/0x5fc79bEaB87bd88428C63e009000f0a940911F0D) |
| Title resolver (PermissionedResolver) | [`0xfA9164c6dae0a6FE5162f20Ff4092D554AcF15Cf`](https://sepolia.etherscan.io/address/0xfA9164c6dae0a6FE5162f20Ff4092D554AcF15Cf) |
| Title registry, `swap-eth-usd` | [`0x68455f9132d5AAE6C8A24e3e4D9FEF58ba423FD5`](https://sepolia.etherscan.io/address/0x68455f9132d5AAE6C8A24e3e4D9FEF58ba423FD5) |
| SearchResolver (root resolver of `ether8.eth`) | [`0xc5ADF0cCc579320D31Ac5B430C6683F0Fe73859d`](https://sepolia.etherscan.io/address/0xc5ADF0cCc579320D31Ac5B430C6683F0Fe73859d#code) |
| AliasManager | [`0x9E59BE097901958c73288EC4233bA2A359CEe2e3`](https://sepolia.etherscan.io/address/0x9E59BE097901958c73288EC4233bA2A359CEe2e3#code) |
| IndexRoot | [`0xc283f7B22DC4Cd73fAd09CB907E91C272e0b05Eb`](https://sepolia.etherscan.io/address/0xc283f7B22DC4Cd73fAd09CB907E91C272e0b05Eb#code) |
| TitleAwarder | [`0xB32c44C08A2EEc979dBB3d2e028576847E8963C2`](https://sepolia.etherscan.io/address/0xB32c44C08A2EEc979dBB3d2e028576847E8963C2#code) |
| ScoreBook | [`0x175f35e75eBb0C296C0a59fe5C43ed6cc5349606`](https://sepolia.etherscan.io/address/0x175f35e75eBb0C296C0a59fe5C43ed6cc5349606#code) |
| ProviderBook | [`0xeE0c5d74Cd9Af8Daa48af602518A24B780eeb750`](https://sepolia.etherscan.io/address/0xeE0c5d74Cd9Af8Daa48af602518A24B780eeb750#code) |
| OrganicRanker | [`0x3701373b1Dd4165d9F0A4dad7ffe0A46f254d193`](https://sepolia.etherscan.io/address/0x3701373b1Dd4165d9F0A4dad7ffe0A46f254d193#code) |
| RouteHook | [`0x8d890178a37eb74da6987fc2c2f6b7691b2828a8`](https://sepolia.etherscan.io/address/0x8d890178a37eb74da6987fc2c2f6b7691b2828a8#code) |
| RouteSync (linked library) | [`0xf18a7139e89df0e5ebcd3abeef04227fbe1be182`](https://sepolia.etherscan.io/address/0xf18a7139e89df0e5ebcd3abeef04227fbe1be182#code) |
| TicketFactory | [`0x7540cd0f427195eb67570585af722ffbe709619b`](https://sepolia.etherscan.io/address/0x7540cd0f427195eb67570585af722ffbe709619b#code) |
| SponsoredMarket | [`0xE8705962e9F0594f7c6eae7f2709478996c1479D`](https://sepolia.etherscan.io/address/0xE8705962e9F0594f7c6eae7f2709478996c1479D#code) |
| EligibilityHook | [`0x651544aCEb663B5ffE5f6B5A6bA3d16Cd1A266F0`](https://sepolia.etherscan.io/address/0x651544aCEb663B5ffE5f6B5A6bA3d16Cd1A266F0#code) |
| ProviderNames | [`0xda9Ef0bC6e137748eB0D1d630dfaa07fA4282b0E`](https://sepolia.etherscan.io/address/0xda9Ef0bC6e137748eB0D1d630dfaa07fA4282b0E#code) |
| Provider resolver, alpha | [`0x88bbF1AE2778B791386F7d1723f9B4D29Fa049D1`](https://sepolia.etherscan.io/address/0x88bbF1AE2778B791386F7d1723f9B4D29Fa049D1) |
| Provider resolver, beta | [`0xF0422A49474201D02E045fD2aB85A6217734096C`](https://sepolia.etherscan.io/address/0xF0422A49474201D02E045fD2aB85A6217734096C) |

External contracts used: ENSv2 Universal Resolver `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`, ENSv2 `.eth` registry `0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4`, v4 PoolManager `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`, Universal Router `0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b`, CCA factory `0x000000001F26a0044BaA66024e7b6599c61963F8`, ERC-8004 identity registry `0x8004A818BFB912233c491871b3d84c89A494BD9e`, USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`.

Off chain: the site and MCP connector at https://ether8.xavio.dev, and the search gateway, provider agents, probers, keeper and watcher, run by the team.

The next release (v4) is being deployed. This README describes the live `ether8-v3` tree; where a behaviour waits for v4, the text says so.

## What is real vs simulated

- **Real, on Sepolia:** every transaction linked in this README and in [ENS.md](./ENS.md) and [UNISWAP.md](./UNISWAP.md): titles, aliases, the materialised name, the three settlement paths, the sponsored auction, its award and the sponsored orders. The USDC is Sepolia test USDC with no market value.
- **Run by the team:** both providers (alpha and beta), every prober, the keeper, the gateway signer and the watcher. The buyers in the linked orders were our own accounts, two of the sponsored orders placed through the public site.
- **Read live:** the site and the MCP connector read Sepolia on every request; nothing on them is recorded or fixed.
- **Fork-tested only:** the steering tests and the watcher's scripted unexpected write.
- **Small samples:** the latency figures (n = 30 each), the route speed-up (one interleaved run) and the ranking agreement (two providers, one window).

## Built with

ENSv2 (`v2-mainnet-deployment-1`: PermissionedRegistry, PermissionedResolver, Universal Resolver), ENSIP-10, 25, 26, 28 and 31, EIP-3668, ERC-8004, Uniswap v4 (PoolManager, Universal Router, v4-periphery, `HookMiner`), the Uniswap Continuous Clearing Auction (v2.1.0), Foundry, Lean 4, viem, `@modelcontextprotocol/sdk`, Next.js, Google Cloud Run and Vercel.

## License

MIT, see [LICENSE](./LICENSE).

> **Testnet software:** provided "as is", without warranty of any kind. Ether8 has not been independently audited.

<br>

<p align="center">
  <img src="media/ether8-cover.png" alt="Ether8: intent-based search for the agentic Web3 era" width="800">
</p>

<div align="center">

<h3>Built By

[xavio2495](https://github.com/xavio2495) x [Charles](https://github.com/charlesms1246)

</h3>
</div>
