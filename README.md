<div align="center">
<!-- LOGO: the user supplies the logo and branding; insert <img width="120" alt="Ether8" src="…" /> here -->

# Ether8

### **Search as ENS resolution: a name for the question, an answer that is earned, and a purchase that settles in a Uniswap v4 hook**

<br>

[![License: MIT](https://img.shields.io/badge/License-MIT-3fcfaa?style=flat-square)](./LICENSE)
[![Network: Sepolia](https://img.shields.io/badge/Network-Sepolia-222222?style=flat-square&logo=ethereum&logoColor=white)](https://sepolia.etherscan.io)
[![ENSv2](https://img.shields.io/badge/ENS-v2-5298FF?style=flat-square)](https://docs.ens.domains/ensv2/overview)
[![Uniswap v4 hook](https://img.shields.io/badge/Uniswap-v4_hook-FF007A?style=flat-square)](#uniswap)
[![CCA v2.1.0](https://img.shields.io/badge/CCA-v2.1.0-FF007A?style=flat-square)](#uniswap)
[![Lean 4: 72 theorems](https://img.shields.io/badge/Lean_4-72_theorems-222222?style=flat-square)](#formal-verification)
[![Node 24](https://img.shields.io/badge/Node-24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](#development)
[![ENS · Best Integration of AI Agents with ENSv2](https://img.shields.io/badge/ENS-AI_Agents_with_ENSv2-5298FF?style=flat-square)](#ens)
[![Uniswap Foundation · Build with Uniswap](https://img.shields.io/badge/Uniswap_Foundation-Build_with_Uniswap-FF007A?style=flat-square)](#uniswap)

<br>

**[Sponsors](#sponsor-integrations)** · **[Background](#the-background)** · **[What it does](#what-it-does)** · **[Try it](#try-it)** · **[Architecture](#architecture)** · **[Flows](#flows)** · **[Results](#results)** · **[Trust](#trust-model-and-stated-limits)** · **[Proofs](#formal-verification)** · **[Addresses](#deployed-addresses)** · **[Related work](#related-work)** · **[Develop](#development)**

<br><br><br>
</div>

**Ether8** (read: *etherate*) turns a service search into an ENS lookup. An agent that needs a service resolves a name such as `best.swap-eth-usd.ether8.eth`, and the name answers with the provider that holds that title this epoch.

- **Organic titles** (`best.`, `cheapest.`, `second.`, with aliases such as `1st.`) are awarded from bonded commit-reveal probes. No payment is involved.
- **The sponsored title** `featured.` is sold as routing units in a quality-gated **Uniswap Continuous Clearing Auction (CCA)**.
- **A purchase is one swap** through a Uniswap v4 hook, **RouteHook**. It picks the provider in `beforeSwap`, holds the payment as ERC-6909 claims, and settles on delivery.
- **A misspelt or never-seen name** (`best.swpethusd.ether8.eth`) resolves through CCIP-Read to a signed, Merkle-proven match that the resolver checks on chain.

> ### ⚠️ Sepolia · testnet build · unaudited
> Ether8 runs on **Ethereum Sepolia only**, on the deployed ENSv2 contracts. It has **not been independently audited**, and every provider and prober today is run by the team. Measured figures come from a small number of live runs; read them as measured, not guaranteed.

---

## Sponsor integrations

### ENS

| Sponsor | Track | What Ether8 builds on |
|---|---|---|
| **ENS** | **Best Integration of AI Agents with ENSv2** | The deployed ENSv2 release `v2-mainnet-deployment-1` on Sepolia: PermissionedRegistry, PermissionedResolver with record linking and Enhanced Access Control, the Universal Resolver, plus ENSIP-10, ENSIP-25, ENSIP-26, ENSIP-28, ENSIP-31 and EIP-3668 |

In most projects an ENS name identifies an agent. In Ether8 **the name is the question**, and resolving it is the search. The title records are written on chain from scores or an auction, so `best.swap-eth-usd.ether8.eth` always answers with whoever earned it this epoch. Providers are ENS subnames that carry the agent records the prize asks for.

#### Where ENS is used

| ENS part | Used for | Code |
|---|---|---|
| The `ether8.eth` tree on ENSv2 (registries, resolvers, intents) | Every title, alias and provider is a name in this tree | [`Ether8Tree.sol`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/script/Ether8Tree.sol) |
| Provider subnames with their own PermissionedResolver and **EAC** grants per record key (`spawn`) | A fleet of agents under one namespace | [`Ether8Tree.sol#L274-L315`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/script/Ether8Tree.sol#L274-L315) |
| `_sealProvider`: grant the ENSIP-25 key, then the operator gives up its admin roles | Only the provider can edit its agent records | [`Ether8Tree.sol#L326-L333`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/script/Ether8Tree.sol#L326-L333) |
| **ENSIP-26** `agent-context`, `agent-endpoint[mcp]`; **ENSIP-31** `payment-preference` (one ERC-7930 entry for Sepolia USDC, checked against the draft) | What an agent does, how to reach it over MCP, how it wants to be paid | [`Ether8Tree.sol#L354-L391`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/script/Ether8Tree.sol#L354-L391) |
| **ENSIP-25** `agent-registration[<ERC-7930 registry>][<id>]` and the ERC-8004 registration that names the ENS name (agents 11888, 11893) | Name ↔ on-chain agent registry, both directions | [`Ether8Tree.sol#L336-L348`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/script/Ether8Tree.sol#L336-L348) |
| **ENSIP-28** accounts with signed consent | A provider is listed only if every account it operates consented | [`ProviderBook.sol#L109-L127`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/ProviderBook.sol#L109-L127), [`#L247-L276`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/ProviderBook.sol#L247-L276) |
| ENSIP-28 verifier, Solidity (bounded ERC-1271, raw `ecrecover`) and TypeScript (raw `eth_call`, so a wallet cannot redirect it through CCIP-Read) | Same verdicts on and off chain, from shared vectors | [`Ensip28Verifier.sol#L53-L74`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/ensip28/Ensip28Verifier.sol#L53-L74), [`verify.ts#L79-L121`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/ensip28/src/verify.ts#L79-L121), [conformance report](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/reports/ensip28-conformance.json) |
| Title records written on chain (`status`, `rankingRule`, `epoch`, `weights`, `validUntil`, address) | The answer to a search | [`TitleAwarder.sol#L105-L127`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/TitleAwarder.sol#L105-L127), [`#L159-L170`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/TitleAwarder.sol#L159-L170) |
| **Record linking** (`linkToNode`) through AliasManager | `1st.` serves the same record as `best.`; materialised misspellings link for good | [`AliasManager.sol#L43-L61`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/AliasManager.sol#L43-L61), [`#L70-L77`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/AliasManager.sol#L70-L77) |
| **ENSIP-10 + EIP-3668** at the root: `resolve` reverts `OffchainLookup`; the callback checks the gateway's match on chain | Misspelt and never-registered names | [`SearchResolver.sol#L135-L155`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/SearchResolver.sol#L135-L155), [`#L195-L216`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/SearchResolver.sol#L195-L216) |
| `materialise` | Anyone can turn a proven match into an on-chain alias | [`SearchResolver.sol#L159-L165`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/SearchResolver.sol#L159-L165) |
| IndexRoot | One Merkle root of the search index per commitment | [`IndexRoot.sol#L23-L48`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/IndexRoot.sol#L23-L48) |
| Gateway matcher (bounded edit distance, confidence floor 0.85, asset words never corrected) | The fuzzy half of the search | [`match.ts#L143-L210`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/gateway/src/match.ts#L143-L210) |
| Buyer SDK: resolve through the Universal Resolver, verify the records, route | What an agent runs before it pays | [`resolve.ts`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/sdk/src/resolve.ts), [`verify.ts`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/sdk/src/verify.ts), [`route.ts`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/sdk/src/route.ts) |

#### How ENS is used

1. **Reserve the question.** For each intent (`swap-eth-usd`) the tree reserves canonical title names (`best.`, `cheapest.`, `second.`, `featured.`) before anyone holds them, and links aliases (`1st.`) with ENSv2 record linking.
2. **Write the answer from evidence.** Each epoch, `OrganicRanker` turns the closed epoch's probe scores into weights, and `TitleAwarder`, the only writer, sets the record: the holder's address, `status`, `rankingRule`, `epoch`, `weights` and `validUntil`. No person can write an organic title.
3. **Answer what was never registered.** A name with no record of its own falls through to the root's `SearchResolver`, which reverts `OffchainLookup`. The gateway matches it against a dictionary whose hash is pinned on chain and signs the match, with a Merkle proof of the intent's index entry. The callback checks the signature, the dictionary hash, the proof against `IndexRoot` and that the canonical name is reserved and live. A name that matches nothing gets the default record, which has no address, so **a typo can never pay anyone**.
4. **Make the providers real agents.** Each provider is a subname with ENSIP-25, ENSIP-26, ENSIP-28 and ENSIP-31 records that only it can edit (EAC), linked both ways to its ERC-8004 registration.

### Uniswap

| Sponsor | Track | What Ether8 builds on |
|---|---|---|
| **Uniswap Foundation** | **Build with Uniswap** | The deployed v4 PoolManager and Universal Router on Sepolia, a new v4 hook with custom accounting, the canonical CCA factory (v2.1.0), and a CCA validation hook ([fork](https://github.com/xavio2495/continuous-clearing-auction/tree/ether8/eligibility-hook)) |

Ether8 uses Uniswap twice: **v4** to sell one service call as a swap, and the **CCA** to sell routing weight for an intent and epoch. Both sit where the money moves, not on the side.

#### Where Uniswap is used

| Uniswap part | Used for | Code |
|---|---|---|
| **RouteHook permissions**: `beforeInitialize`, `beforeAddLiquidity`, `beforeSwap`, `beforeDonate`, `beforeSwapReturnDelta` | A pool with no liquidity whose swaps the hook fills itself | [`RouteHook.sol#L175-L181`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteHook.sol#L175-L181) |
| Hook address mined with `HookMiner` against the linked creation code | The permission bits in the address | [`DeployRouteHook.s.sol#L33-L34`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/script/DeployRouteHook.s.sol#L33-L34), [`#L148-L150`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/script/DeployRouteHook.s.sol#L148-L150) |
| **`beforeSwap` with custom accounting**: exactly one ticket out; `BeforeSwapDelta` fills the whole swap; the USDC becomes ERC-6909 claims held by the hook | The purchase and the escrow, in one call | [`RouteHook.sol#L304-L324`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteHook.sol#L304-L324) |
| Order checks (EIP-712 order, nonce bitmap, request hash on chain) | One signed order, one swap | [`RouteHook.sol#L326-L370`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteHook.sol#L326-L370) |
| Provider selection: smooth weighted round-robin with bond reservation | The hook picks who serves | [`RouteHook.sol#L382-L408`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteHook.sol#L382-L408), [`Swrr.sol#L26-L68`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/Swrr.sol#L26-L68) |
| Settlement: deliver, release, claim after the window, dispute, burn, refund | Escrow until delivery | [`RouteHook.sol#L413-L494`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteHook.sol#L413-L494), [`Escrow.sol#L75-L102`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/Escrow.sol#L75-L102) |
| Slash on two different signed receipts for one order | Equivocation costs the bond | [`RouteHook.sol#L499-L525`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteHook.sol#L499-L525) |
| ERC-6909 fund moves in the unlock callback (deposit, withdraw, sweep) | Bonds and payouts inside the PoolManager | [`RouteSync.sol#L430-L452`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteSync.sol#L430-L452) |
| Routing snapshot (`sync`) | Weights from the title, once per epoch | [`RouteHook.sol#L262-L279`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteHook.sol#L262-L279), [`RouteSync.sol#L117-L145`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/route/RouteSync.sol#L117-L145) |
| **Universal Router**, one transaction: `V4_SWAP` (ETH → USDC, USDC → ticket), `SETTLE_ALL`, `TAKE_ALL`, `SWEEP` | How a buyer pays | [`buy.ts#L198-L286`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/sdk/src/buy.ts#L198-L286), the deployed router's params layout [`buy.ts#L95-L107`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/sdk/src/buy.ts#L95-L107) |
| **CCA** through the canonical factory, one auction per intent and epoch | Selling `featured.` | [`SponsoredMarket.sol#L111-L130`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/SponsoredMarket.sol#L111-L130), [`#L234-L246`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/SponsoredMarket.sol#L234-L246) |
| `featured.` award from claimed units | The auction's result becomes a title | [`SponsoredMarket.sol#L137-L163`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/SponsoredMarket.sol#L137-L163) |
| RoutingUnits: transfer-gated, time-weighted holdings | Units can't be bought by the unqualified after the sale | [`RoutingUnits.sol#L60-L83`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/contracts/src/RoutingUnits.sol#L60-L83) |
| **EligibilityHook**, a CCA validation hook: live provider name, probation, score floor, ENSIP-28 consent of the bidding account, minimum bid, per-provider and per-cluster caps | Only quality-gated providers can bid | [`EligibilityHook.sol#L112-L143`](https://github.com/xavio2495/continuous-clearing-auction/blob/d5202cd4a8cdaf5b2753ac74e52dafed3134a8a6/src/periphery/validationHooks/EligibilityHook.sol#L112-L143), pinned as the submodule `contracts/lib/cca-eligibility` at `d5202cd4` |

#### How Uniswap is used

1. **A pool with no liquidity.** Each intent has a v4 pool between USDC and a one-off ticket token. `beforeAddLiquidity` reverts, so the AMM curve is never used.
2. **The swap is the purchase.** A buyer swaps ETH → USDC → one ticket in a single Universal Router transaction. In `beforeSwap` the hook checks the signed order, picks the provider by smooth weighted round-robin from the epoch's snapshot, mints the USDC to itself as ERC-6909 claims, and returns a `BeforeSwapDelta` that fills the whole swap.
3. **Settle on delivery.** The provider delivers off chain and both sign a receipt. `release` pays the provider; a lapsed delivery window `refund`s the buyer and the provider's bond pays a penalty; a dispute burns the price.
4. **Auction the sponsored slot.** `SponsoredMarket` opens one CCA per intent and epoch through the canonical factory. Every bid passes `EligibilityHook`. Units are time-weighted, and their holders become `featured.` with routing weight in the sponsored pool.

### Feedback

Measured feedback for both sponsors (gas, a router layout mismatch, CCA hook limits, access-list RPCs, ENSv2 deployment tags, CCIP-Read pitfalls in ENSIP-28 verification, resolution latency, the ERC-8004 crawl) is in **[FEEDBACK.md](./FEEDBACK.md)**.

---

## The Background

Agents that pay for services need to choose a provider, and today they choose from a catalogue:

- **Catalogues are lists, not answers.** A vendor API or a registry returns candidates; the agent's own code decides, usually by whoever paid to be listed or whoever is first.
- **Names identify agents, not needs.** An ENS name for an agent says who it is. Nothing tells an agent which name to resolve for "swap ETH to USD, reliably".
- **Reputation is cheap to fake.** Star ratings and self-reported uptime cost nothing to inflate.
- **Paid placement is invisible.** Where placement is sold, buyers can't tell sponsored answers from earned ones.

**Ether8 makes the need itself a name, and makes every answer earned in the open.**

1. **The question is the name.** `best.swap-eth-usd.ether8.eth` is resolvable by any ENS client, including misspellings.
2. **Organic answers come from bonded probes.** Probers commit and reveal measurements; the median wins and deviators are slashed.
3. **Sponsored answers are labelled and gated.** `featured.` is sold in a CCA that only providers above the quality floor can bid in.
4. **The purchase is escrowed by the same system.** The v4 hook that sells the call also holds the money until delivery.

---

## What it does

- **Search as resolution:** canonical titles resolve on chain; misspelt and never-registered names resolve through CCIP-Read to a signed, proven match, and can be materialised on chain by anyone.
- **Organic ranking:** bonded commit-reveal probers measure each provider every epoch; scores become weights and titles with no human in the loop.
- **Sponsored ranking:** a Uniswap CCA per intent and epoch sells routing units, gated by score, probation, ENSIP-28 consent and caps.
- **Purchase as a swap:** one Universal Router transaction buys a service call; the hook selects the provider and escrows the payment.
- **Settlement:** release on a co-signed receipt, refund on non-delivery (with a bond penalty), burn on dispute, slash on equivocation.
- **Agent identity:** each provider is an ENS subname with ENSIP-25/26/28/31 records, sealed so only it can edit them.
- **Integrity watch:** a block-access-list watcher alarms on unexpected writes to the tree, and the buyer SDK stops routing while an alarm stands.

---

## Try it

Resolve these names in any ENS client that supports ENSv2 and CCIP-Read on Sepolia, or with viem's `getEnsAddress` and `getEnsText` against the Universal Resolver `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`. Read the `status` and `canonical` text records as well as the address.

| Name | What happens |
|---|---|
| `best.swap-eth-usd.ether8.eth` | A canonical title. It resolves on chain to this epoch's holder, with `status=live` |
| `1st.swap-eth-usd.ether8.eth` | An alias. ENSv2 record linking serves the same record as `best.` |
| `exchange-eth-to-usd.ether8.eth` | Never registered. It resolved through the gateway to `best.swap-eth-usd`, was then materialised, and now resolves on chain |
| `best.swpethusd.ether8.eth` | A misspelling. The root resolver reverts `OffchainLookup`; the gateway returns a signed match with a Merkle proof; the callback checks it on chain |
| `alpha.providers.ether8.eth` | A provider subname with its agent records |
| `featured.swap-eth-usd.ether8.eth` | The sponsored title. Awarded live in epoch 5988477 (see [Results](#results)). Titles last one epoch, so until a sale runs every epoch (v4) the record you read is expired and clients refuse it |

**Live site:** **https://ether8.xavio.dev**. Every value is read from chain through the Universal Resolver and the `ether8.eth` tree; there are no fixtures. Type any name, including a misspelling, to see the resolution path, the gateway's signed match and proof, and the SDK's verdict.

**Buy a call** (Sepolia ETH, the buyer key outside the repo):

```sh
cd packages/sdk && npm install
node src/cli.ts route --intent swap-eth-usd                     # dry run: resolve, verify, choose
node src/cli.ts buy --intent swap-eth-usd --max-eth 0.001 --request \
  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"quote_swap","arguments":{"amountInWei":"1000000000000000"}}}'
```

---

## Architecture

```mermaid
flowchart TB
    subgraph Clients["Agents and ENS clients"]
        Agent["Buyer agent<br/>packages/sdk"]
        ENSApp["Any ENSv2 client<br/>(Universal Resolver)"]
        Site["Site<br/>ether8.xavio.dev"]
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
    Hook -->|"weights from titles (sync)"| Titles
    ProviderAgents -->|"deliver"| Hook
    Agent -->|"call"| ProviderAgents
    Watcher -.->|"alarms"| Agent
```

---

## Flows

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
    participant H as RouteHook
    participant P as Provider agent

    B->>B: route(): resolve, verify records and ENSIP-28 accounts, check watcher alarms
    B->>R: V4_SWAP ETH→USDC→1 ticket, SETTLE_ALL, TAKE_ALL, SWEEP
    R->>H: beforeSwap(signed order)
    H-->>H: check order · pick provider (SWRR) · reserve bond · USDC → ERC-6909 claims
    H-->>B: Routed(orderId, provider)
    B->>P: MCP tool call with the order id
    P->>H: deliver(responseHash)
    P-->>B: response + signed receipt
    B->>H: release(receipt)
    H-->>P: price (fee to the pool)
    Note over B,H: No delivery in the window → refund, bond penalty · Dispute → price burned
```

---

## Results

### Live on Sepolia

| Claim | Evidence |
|---|---|
| A dishonest prober is slashed by `ScoreBook.close` (previous tree) | [0xc5a1d2e6…cbaf6](https://sepolia.etherscan.io/tx/0xc5a1d2e6db05f8c4aeaea4c0ccf3ffe0ffee53179889420376192dd5075cbaf6) |
| An organic title is awarded from scores (previous tree) | [0x6d81b1ef…0be3](https://sepolia.etherscan.io/tx/0x6d81b1ef41a03498b06aa57bbd676a9c695331aae12d3f136d3ae5202c2a0be3) |
| Search index root committed to `IndexRoot` | [0xf6fe35ed…9ef5](https://sepolia.etherscan.io/tx/0xf6fe35ed102a92c54ea64f9e62ba1757ff22e5e252d4a1640a09e54bf77b9ef5) |
| Aliases linked with record linking (5 transactions) | [0x5b651de2](https://sepolia.etherscan.io/tx/0x5b651de2d0f77a7c3a4eadcaa5f6632fcda4e39d7015dbeecbb2c60ffd87af42), [0x77110810](https://sepolia.etherscan.io/tx/0x77110810e61348a1a3238f504ce30d9be0c0faf97d95c2331281b701e7e844f9), [0x8d3e36f0](https://sepolia.etherscan.io/tx/0x8d3e36f0535d868eb7aafa40ec674b43aa01ecbb13211907dd13826f2c7c7932), [0x2e36f243](https://sepolia.etherscan.io/tx/0x2e36f2430942aba3e0783b58e22b4d66e5f79368c92e3b734720cd2b35c56366), [0x3482926a](https://sepolia.etherscan.io/tx/0x3482926a2e4f32a1bfae6fdb493e7b78646c8182d99871e4bf4f467cbd74ca93) |
| A never-registered name resolves through the gateway, then is materialised by an unrelated account | [materialise 0x585450b4…3a03](https://sepolia.etherscan.io/tx/0x585450b4602e21ccdfa63877ccec30c95839b2e6981c356d49a6d1fc6c0d3a03) (251,440 gas) |
| Order 1: ETH → ticket in one Universal Router transaction, delivered and released | [buy 0x799bbfc8…3ac7](https://sepolia.etherscan.io/tx/0x799bbfc898565b14dfc2e0ea7416ba199280f1a0477c1c784e1515073ac13ac7), [deliver 0x8dc37f6a…0478](https://sepolia.etherscan.io/tx/0x8dc37f6abfbff04534e84d48cf7c283e77c070fab07ca7c5e9e89b34fe300478), [release 0x4e4cb8c2…129a](https://sepolia.etherscan.io/tx/0x4e4cb8c244088cbb3f3b328744843ee2f81f120c65eebcb3919c62ba1967129a) |
| Order 2: not delivered, refunded after the 120 s window; the provider's bond paid the penalty | [buy 0x0c0bd065…3322](https://sepolia.etherscan.io/tx/0x0c0bd0651137793d6739fc29564d92dda69e4960b96a245234298690692f3322), [refund 0x585421fd…96cd](https://sepolia.etherscan.io/tx/0x585421fd5756bdf29e4b46c2427692d5e3037f44eeb9bbf7de7ee4af782a96cd) |
| Order 3: delivered, disputed, burned after the 600 s window | [buy 0x97edde65…96f5](https://sepolia.etherscan.io/tx/0x97edde6589f0ac537fac7d90781ebe36c523e800369916a7c6ea66f9b2f096f5), [dispute 0x54c9e3c9…392c](https://sepolia.etherscan.io/tx/0x54c9e3c9dd6562e189641b24ba84fc5fcbf705c5063c0385f1bcf7698f77392c), [resolveDispute 0xe373ef14…69d8](https://sepolia.etherscan.io/tx/0xe373ef144186edf556949c6614e77eb5044b2b85801784bb8f8e04d9c4f069d8) |
| **Sponsored auction:** opened through the CCA factory (sale epoch 5988477); two eligible bids accepted from the providers' operator accounts | [open 0xfc21f76b…a727](https://sepolia.etherscan.io/tx/0xfc21f76baa79d17a102b41d63558dc3836238aaea0af797aa193fbc409f1a727) |
| **An ineligible bid reverts on chain** (`ValidationHookCallFailed` wrapping `AccountNotListed`) | [0x2a61263a…7bb0](https://sepolia.etherscan.io/tx/0x2a61263a4fa5e98d05965768c5dc66299d88ef624a80172da1760b6d28b47bb0) (status 0, 311,130 gas) |
| **`featured.` awarded** (`ranking=sponsored`, alpha), sponsored pool synced at 6739 / 3261 | [award 0xbb3eb8cc…233c](https://sepolia.etherscan.io/tx/0xbb3eb8cc6ac2139ab09734377397e53f162306b5120d334b2a501537032e233c) (961,185 gas) |
| **Sponsored orders follow unit weights**: three `featured` buys routed alpha, beta, alpha, exactly the SWRR sequence for 6739 / 3261; two released through the public site path, one lapsed and refunded | [0xd2602b00](https://sepolia.etherscan.io/tx/0xd2602b003f2759f65be52191d04a5909d6aab9885a288626ab3f19a645120ddb), [0x5e19e41a](https://sepolia.etherscan.io/tx/0x5e19e41a1e20d3226ebac4da2e7095acb2136a7242f10d3947fa0d9b79fab4e1), [0xd7931816](https://sepolia.etherscan.io/tx/0xd793181614e5cfd85f7374ab261ce1fcb852462c86cf85c5770b53ba93138bba); released [0xe603bc7b](https://sepolia.etherscan.io/tx/0xe603bc7b2492fb5641d0f1c0587f66f09fe15d0d7b3f1dbc9adace9f7dde6f89), [0x59209fcd](https://sepolia.etherscan.io/tx/0x59209fcdb8f680c01666a4e4031ac94421525feb674bcae3302d1cec60c63340); refunded [0x66e77f8a](https://sepolia.etherscan.io/tx/0x66e77f8a9673af770a7dc42b8a66c3992598128a63510f1f37ea76f9c9608467) |
| The replayer recomputes every `Routed` selection from events | Blocks 12279646–12281039: 55 snapshots, 6 assignments, **0 differences** |
| Planned redeploy writes raised the watcher's `anchor_changed` alarm and the SDK refused to route | [setSubregistry 0x9978c12a…19cd](https://sepolia.etherscan.io/tx/0x9978c12abe8c9f2d482cc4dac85cc1012eec1c632bd19ac655135eed75f819cd), [setResolver 0x4e28e88f…63dc](https://sepolia.etherscan.io/tx/0x4e28e88f08b8aca8757ffe7f5ca5b6adf01035f4dfa0bccb9636e2a3db9b63dc); the alarm is off chain |

Order prices come from rule v1 of `swap-eth-usd`: price 0.01 USDC, fee 0.001 USDC, delivery window 120 s, challenge window 600 s, provider bond 0.1 USDC. `RouteHook.burned()` reads 32000 (0.032 USDC) on 2026-12-06: burned prices and non-delivery penalties together.

### Measured

| | Result |
|---|---|
| A routed purchase swap, 16 members, cold | about 140.9k gas more than a plain swap |
| `deliver` · `release` | 26.6k · 43.8k gas (77.5k for a provider's first payout) |
| Eligible CCA bids through `EligibilityHook` | 2,146,555 and 1,535,429 gas |
| Resolving a canonical title (p50, n=30) | 451 ms |
| Resolving a misspelling through CCIP-Read and the gateway (p50, n=30) | 2,085 ms |
| Full pre-payment route (resolve, verify each provider, choose; p50) | 1,260 ms with concurrent checks, 2,434 ms in turn: **1.93× faster**, one interleaved run |
| Organic ranking vs the same epoch's probe scores (2 providers, one window: 106 epochs, blocks 12279646–12282373) | pairwise agreement **0.68** (chance 0.5); top pick held in 72 epochs; mean regret 31 score points |

The ranking figure is about two providers in one window; it is not a general claim about ranking quality. The evaluator is [`packages/replayer`](https://github.com/charlesms1246/ether8/blob/3481f011eccff4e4041a4a518e054d702248da95/packages/replayer/src/evaluate.ts) (`npm run -s eval`).

### Fork-tested only

| Claim | Evidence |
|---|---|
| Steering does not pay | 17 steering tests on a Sepolia fork; Lean `steering_unprofitable` |
| A scripted unexpected registry write raises an alarm and the buyer stops | Watcher `exit.fork` test on a fork of the live tree |

---

## Trust model and stated limits

This is a testnet build run by one team. Read the table as it stands today.

| Key | Holder today | What it can do |
|---|---|---|
| Deployer `0x4887…DD55` | The team | Holds `ether8.eth` and the tree's registry roles. Owns SearchResolver (gateway URLs, signer, dictionary hash), AliasManager, IndexRoot, RouteHook (rules, pools, treasury) and SponsoredMarket (opening auctions). It cannot write provider records after `_sealProvider` |
| Keeper `0xbb2C…0E49` | The team | Closes epochs and calls `sync`; these calls are permissionless |
| Gateway signer `0x8513…62c1` | The team (a Cloud Run secret) | Chooses which live canonical name a misspelling maps to. The proof only shows the chosen intent is live in the committed index. The signature covers the exact query and expires, and the dictionary hash is pinned, so anyone can rerun the matcher and show a wrong mapping. Clients must show `canonical` and re-resolve it before paying |
| Providers alpha and beta | The team | Two provider agents with their own keys and records |
| Probers | The team | Every registered prober is run by the team |
| `OrganicRanker` | A contract | The only owner of TitleAwarder: no person can write an organic title |
| `SponsoredMarket` | A contract | The only owner of EligibilityHook |

**Stated limits**

- **Prober admission is open on the live tree.** Anyone can register as a prober with a 0.01 ETH bond, so a funded attacker could fill most draws and set the median. Test ETH is free, so a bigger bond would not fix this on Sepolia. The next release requires owner approval to register (built and tested, not deployed).
- **A dispute burns; it does not refund.** If a dispute stands, the price is burned and the fee goes to the fee pool. Without this, throwaway orders made steering free. An honest buyer who disputes also loses the price.
- **Non-delivery refunds.** The buyer gets price and fee back; the provider's bond pays a penalty of price plus fee, which is burned.
- **The steering bound.** An attacker who places k orders, of which k_H go to other providers, nets at most −k_H·fee, within one routing snapshot and rule version, while no honest member's bond is fully reserved and honest providers deliver in time.
- **A bond bounds undelivered orders.** Each open order reserves price plus fee from the provider's free bond, so a provider can have at most `free bond / (price + fee)` orders awaiting delivery.
- **The chain cannot judge one response's quality.** Quality is caught statistically, by probes and dispute rates.
- **Scores.** Honest latency readings spread widely (1.9–2.6 s for one provider). The deviation tolerance is `max(750 ms, median/2)`, and a slash is capped by the prober's bond.
- **Sponsored allocation.** Only the operator opens auctions today, so `featured.` is not sold every epoch. If claims are unfinished when an epoch ends, the intent gets no new `featured.` title that epoch. Probers are not yet paid on chain.
- **The listing bond in ProviderBook is a refundable deposit.** Penalties are taken from the per-intent bond in RouteHook.
- **Watcher.** A new legitimate write pattern alarms until a rule covers it. The watcher needs an RPC node that serves `eth_getBlockAccessList`.

**Next release (built and fork-tested, not deployed):** every admin role behind a 2-of-3 Safe and a 1-hour timelock; several gateway signers; anyone can open each epoch's auction; prober admission by approval; prober rewards; auction timing measured from chain. A mainnet mirror resolver, so that mainnet Etherscan's name lookup can resolve Ether8 titles through CCIP-Read, is built and fork-tested and waits on mainnet funds.

---

## Formal verification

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

---

## Deployed addresses

Sepolia, tree `ether8-v3`. **All 17 Ether8 contracts are source-verified on Etherscan.**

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

---

## Related work

Ether8's difference in one line: **the ENS name is the query, the answer is computed on chain from probes or an auction, and the purchase settles in a v4 hook.** Registries and catalogues are inputs to it, not competitors.

Each description follows the project's own ETHGlobal page or repository README, read on 2026-12-06.

| Project | What it does | How Ether8 differs |
|---|---|---|
| [ACL](https://ethglobal.com/showcase/acl-6hwos) | Agents found under `*.acl.eth` wildcard names through CCIP-Read, searched by task domain, with escrowed jobs | The buyer's SDK ranks and chooses, and the name identifies an agent. In Ether8 the name is the question and the chain computes the answer |
| [Skillname](https://ethglobal.com/showcase/skillname-32dra) | An ENS name points to a content-addressed bundle of MCP tools that an agent loads at runtime; ENSIP-25 links it to an ERC-8004 identity | The name is fixed to one publisher's bundle; Ether8's answer changes each epoch with probe scores or an auction |
| [Assay](https://ethglobal.com/showcase/assay-26egq) (Lisbon 2026) | Providers publish capability, price and track record as ENS records and post a bond; answers carry claims a verifier re-derives, with slashing | The buyer still picks from records. In Ether8 the resolver picks, and payment settles in a v4 hook |
| [Assay](https://ethglobal.com/showcase/assay-qiz12) (ETHOnline 2026) | A paid pre-flight check of an ERC-8004 agent's reputation, with verdicts such as `WASH_REPUTATION_DETECTED` | A check the buyer runs on a chosen agent; Ether8 does the choosing |
| [vet402](https://ethglobal.com/showcase/payorrefuse-opboo) | Pays x402 sellers with its own money, records whether they delivered, and gives ALLOW/WARN/BLOCK verdicts | One central measurer. Ether8's probers are bonded, commit-reveal and slashable, and their result is an ENS answer |
| [AgentRouter](https://ethglobal.com/showcase/agentrouter-deqhv) | An exchange routes each inference call to the cheapest provider; a verifier slashes providers that serve a cheaper model | Routing happens in an off-chain exchange. Ether8 routes in the v4 hook, from weights any client can read in ENS |
| [Reckn](https://ethglobal.com/showcase/reckn-47t6m) | An escrow released when the job reproduces; the settlement writes an ENS record that a v4 `beforeSwap` reads as a pass | The hook gates trading and the escrow sits outside it. RouteHook is the escrow and chooses the seller |
| [Kura](https://ethglobal.com/showcase/kura-so3wx) | Card shards sold in a CCA where every bid carries a World ID ticket | A gated CCA that sells a token, gated by personhood. Ether8's CCA sells routing weight, gated by measured quality and ENSIP-28 consent |
| [Accrue](https://ethglobal.com/showcase/accrue-racfy) | Advertisers bid in an on-chain auction for an ad slot served to agents | Sells screen space. Ether8 sells a labelled share of real traffic, and only to providers above the quality floor |
| [UniswapSwarm](https://ethglobal.com/showcase/uniswapswarm-nqvt0) | Six agents that research, risk-score and execute Uniswap swaps, with ENS for agent discovery | Ether8 does not trade for the user; it uses a v4 swap to buy a service call |
| [Agentic Trade Router](https://ethglobal.com/showcase/agentic-trade-router-pzdzt) | Swap preferences stored as ENS text records and enforced through the Universal Router | The records configure the user's own trades; Ether8's records are computed on chain and name a provider |
| [nyx](https://ethglobal.com/showcase/nyx-byzxt) | A fair-launch launchpad on CCA and v4, with ENS names as verified tickers | Ether8's CCA sells routing weight for one intent and epoch, not a token |
| [VeriBond](https://ethglobal.com/showcase/veribond-v9r6u) | Agents launch tokens through CCA and stake USDC behind claims that are slashed on chain | Its stake backs an agent's claims; Ether8's bonds back delivery and probe reports, and the score decides who resolves |
| [UNICA](https://ethglobal.com/showcase/unica-b3obn) | Business payments with identity from ENS and cross-asset orders through its own v4 market | A rail for a known merchant; Ether8 chooses the seller per request and escrows until delivery |
| [Amino Hooks](https://ethglobal.com/showcase/amino-hooks-wo9pp) | A v4 hook that prices swap fees from a bonded ERC-8004 identity and ZK compliance proofs | Amino prices a trader's risk to LPs; RouteHook has no liquidity and fills the swap itself to sell a call |
| [v4SessionHookMarkets](https://ethglobal.com/showcase/v4sessionhookmarkets-xqeok) | A market for building v4 hooks, with milestone payouts streamed off chain | Settled off chain; Ether8 settles each call on chain against delivery and challenge windows |
| [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar), [Agentic.Market](https://www.coinbase.com/developer-platform/discover/launches/agentic-market), [B402](https://developers.binance.com/docs/onchainpay-x402/b402-bazaar) | Catalogues of x402-paid services behind a vendor API | Ether8's answer is an ENS record any client can resolve and check; these catalogues are sources for its index |
| [TraceRank (arXiv 2510.27554)](https://arxiv.org/abs/2510.27554v1) | Ranks x402 services by payments, weighted by the payer's reputation | Ether8 ranks by bonded probes; outcome signals are designed as penalty-only, because good outcomes are cheap to fake |
| [ENS blog: ENS and ERC-8004](https://ens.domains/blog/post/ens-ai-agent-erc8004) | ENS names as identifiers in ERC-8004; ranking is left to registries and frameworks | Ether8 is such a ranking layer, and it publishes its answer back into ENS |

---

## Repository layout

```
contracts/          Foundry project
  src/              ScoreBook, ProviderBook, OrganicRanker, TitleAwarder, AliasManager,
                    SearchResolver, IndexRoot, SponsoredMarket, RoutingUnits, ProviderNames
  src/route/        RouteHook, RouteSync, Swrr, Escrow, Ticket
  src/ensip28/      Ensip28Verifier
  script/           tree, routing, search, sponsored and hook deployment scripts
  test/             unit, invariant and Sepolia-fork tests
  lib/              submodules: ENSv2 contracts-v2, v4-periphery, v4-hooks-public, CCA, the CCA fork
lean/               Lean 4 models and proofs, plus the vector exporter
packages/
  ensip28/          ENSIP-28 verifier (TypeScript)
  names/            dictionary and name parser
  indexer/          catalogue crawler and Merkle index
  gateway/          CCIP-Read search gateway
  agents/           provider agents, probers, keeper
  sdk/              buyer SDK: resolve, verify, route, buy, release, dispute, refund
  replayer/         recomputes every Routed selection, and the per-epoch ranking evaluation
  watcher/          block-access-list integrity watcher
  vectors/          signs the ENSIP-28 vectors
reports/            ENSIP-28 conformance report
scripts/            vectors.sh, conformance.sh
web/                Next.js site (Vercel)
```

---

## Development

**Prerequisites:** Foundry, Node 24 and elan. Settings go in `.env` (git-ignored); keep keys in a separate file outside the repository and load both.

```sh
# Contracts
cd contracts && ./setup.sh && forge build
forge test                                  # fork tests need SEPOLIA_RPC_URL and the deployed addresses

# Lean proofs and the shared vectors
cd lean && lake build && lake exe vectors
cd packages/vectors && npm install && npm run sign

# Each package (likewise ensip28, names, indexer, gateway, agents, replayer, watcher)
cd packages/sdk && npm install && npm test

# ENSIP-28 conformance report
./scripts/conformance.sh

# Ranking evaluation over live events
cd packages/replayer && npm run -s eval -- --from 12279646
```

- **Gateway:** `cd packages/gateway && npm start` with `SEPOLIA_RPC_URL`, `SEARCH_RESOLVER` and `GATEWAY_SIGNER_KEY`. It serves a crawled index (`packages/indexer`, `npm run crawl`) and refuses to start if the index does not match its committed root.
- **Site:** `cd web && npm install && npm run dev` with `SEPOLIA_RPC_URL` and `ENS_UNIVERSAL_RESOLVER`. Optional: `ROUTE_HOOK`, `ERC8004_IDENTITY_REGISTRY`, `ETHER8_FROM_BLOCK`, `ETHERSCAN_API_KEY`, `AGENTS_ORIGINS`. Every Ether8 contract is discovered from chain.

### Test results

Measured on 2026-12-06 at commit `425bc87`, with the Sepolia-fork suites reading live state:

| Suite | Result |
|---|---|
| Foundry (15 suites including Sepolia-fork suites) | 187 passed |
| `packages/ensip28` | 58 passed |
| `packages/agents` | 56 passed |
| `packages/indexer` | 56 passed, 2 opt-in live tests skipped |
| `packages/watcher` | 28 passed |
| `packages/gateway` | 26 passed |
| `packages/sdk` | 22 passed, 3 opt-in live tests skipped |
| `packages/names` | 11 passed |
| `packages/replayer` | 9 passed |
| Lean (`lake build Ether8`) | 72 theorems, no `sorry`, `admit` or `axiom` |

The fork suites fork a recent block from a public RPC pool; if a lagging node is asked for that block, `setUp` fails with "block not found" and a rerun passes.

---

## AI assistance

Built with Claude Code, under the team's decisions and review. See [AI_USAGE.md](./AI_USAGE.md).

## License

MIT, see [LICENSE](./LICENSE).

> **Testnet software:** provided "as is", without warranty of any kind. Ether8 has not been independently audited.

---

<br><br>

<div align="center">

<h3>Built By

[xavio2495](https://github.com/xavio2495)

</h3>
</div>
