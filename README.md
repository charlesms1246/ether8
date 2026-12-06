# Ether8

**Every other project gives an agent a name. Ether8 gives a question a name, and the answer is earned.**

Ether8 (read: etherate) makes search a form of ENS resolution. An agent that needs a service resolves a name such as `best.swap-eth-usd.ether8.eth`, and the name resolves to the provider that holds that title for the current epoch. Organic titles (`best.`, `1st.` and so on) are awarded from bonded commit-reveal probes, with no payment involved. The sponsored title `featured.` is sold as routing units in a quality-gated Uniswap Continuous Clearing Auction (CCA). A purchase is a swap through a Uniswap v4 hook, RouteHook: it selects the provider in `beforeSwap`, holds the payment in escrow and settles on delivery.

Everything runs on Ethereum Sepolia against the deployed ENSv2 contracts.

## Try it (live on Sepolia)

Resolve these names in any ENS client that supports ENSv2 and CCIP-Read on Sepolia, or with viem's `getEnsAddress` and `getEnsText` against the Universal Resolver `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`. Read the `status` and `canonical` text records as well as the address.

| Name | What happens |
|---|---|
| `best.swap-eth-usd.ether8.eth` | A canonical title. It resolves on chain to the provider holding it this epoch, with `status=live` |
| `1st.swap-eth-usd.ether8.eth` | An alias. ENSv2 record linking makes it serve the same record as `best.` |
| `exchange-eth-to-usd.ether8.eth` | Never registered. It first resolved through the gateway (CCIP-Read) to `best.swap-eth-usd`, and was then materialised, so it now resolves on chain |
| `best.swpethusd.ether8.eth` | A misspelling. The root resolver reverts with `OffchainLookup`; the gateway returns a signed match with a Merkle proof, and the callback checks it on chain |
| `alpha.providers.ether8.eth` | A provider subname with its agent records (ENSIP-25, ENSIP-26, ENSIP-28 accounts, a payment preference) |

Checked on 2026-12-06 through the Universal Resolver: the first four names returned the same provider address with `status=live` and `canonical=best.swap-eth-usd.ether8.eth`, and `alpha.providers.ether8.eth` returned alpha's address. Who holds a title changes with the scores, so the address you see may differ.

`featured.swap-eth-usd.ether8.eth` resolved with `status=pending` and no address on 2026-12-06, before the first sponsored auction on Sepolia completed (see below).

**Live site:** https://ether8.xavio.dev. The site reads everything from chain through the Universal Resolver and the `ether8.eth` tree. It has no fixtures.

## How it works

```
                        ether8.eth   (root resolver: SearchResolver)
                              |
  1. CANONICAL  best.swap-eth-usd.ether8.eth
                  record written on chain by TitleAwarder:
                  addr = title holder, status, rankingRule, epoch, weights, validUntil
                              ^
  2. ALIAS      1st.swap-eth-usd.ether8.eth --linkToNode--> same record
                  (ENSv2 PermissionedResolver record linking, via AliasManager)
                              ^
  3. FUZZY      best.swpethusd.ether8.eth   (no record)
                  SearchResolver.resolve --> revert OffchainLookup (EIP-3668)
                  gateway: match against the pinned dictionary, sign the match,
                           attach a Merkle proof of the intent's index entry
                  resolveCallback: signature + dictionary hash + proof vs IndexRoot
                           + canonical name reserved and live --> canonical record
                  materialise(name, match): same checks, then link on chain for good

  ORGANIC   probers --commit/reveal--> ScoreBook --median, slash deviators-->
            OrganicRanker.close --> TitleAwarder --> best.<intent> record

  SPONSORED SponsoredMarket.open --> CCA (factory) + EligibilityHook gate on every bid
            --> RoutingUnits (time-weighted) --> award --> featured.<intent> record

  PURCHASE  buyer --Universal Router: ETH -> USDC -> 1 ticket--> PoolManager
            --> RouteHook.beforeSwap: check signed Order, pick provider (SWRR),
                take price+fee as ERC-6909 claims, mint the ticket
            --> provider delivers --> release on a co-signed receipt
                | refund on non-delivery | dispute burns the price
```

Unknown names that the gateway cannot match serve the resolver's default record, which has no address. A typo can never pay anyone.

## What is live and what is fork-only

Current deployment: the `ether8-v3` tree, redeployed on 2026-12-06. "Previous tree" means the `ether8-v2` contracts, which were replaced by v3.

| Claim | Where | Evidence |
|---|---|---|
| A dishonest prober is slashed by `ScoreBook.close` | Live, previous tree | [0xc5a1d2e6…cbaf6](https://sepolia.etherscan.io/tx/0xc5a1d2e6db05f8c4aeaea4c0ccf3ffe0ffee53179889420376192dd5075cbaf6) |
| An organic title is awarded from scores (`best.swap-eth-usd` → alpha, `rankingRule=organic-v1`) | Live, previous tree | [0x6d81b1ef…0be3](https://sepolia.etherscan.io/tx/0x6d81b1ef41a03498b06aa57bbd676a9c695331aae12d3f136d3ae5202c2a0be3) |
| Planned redeploy writes to the `ether8.eth` entry; the block-access-list watcher raised `anchor_changed` on both and the buyer SDK refused to route | Live, v3 redeploy (blocks 12279654 and 12279655) | [setSubregistry 0x9978c12a…19cd](https://sepolia.etherscan.io/tx/0x9978c12abe8c9f2d482cc4dac85cc1012eec1c632bd19ac655135eed75f819cd), [setResolver 0x4e28e88f…63dc](https://sepolia.etherscan.io/tx/0x4e28e88f08b8aca8757ffe7f5ca5b6adf01035f4dfa0bccb9636e2a3db9b63dc). The alarm itself is off chain |
| Search index root committed to `IndexRoot` (epoch 5988419) | Live, v3 | [0xf6fe35ed…9ef5](https://sepolia.etherscan.io/tx/0xf6fe35ed102a92c54ea64f9e62ba1757ff22e5e252d4a1640a09e54bf77b9ef5) |
| Aliases linked with `AliasManager.link` (5 transactions) | Live, v3 | [0x5b651de2](https://sepolia.etherscan.io/tx/0x5b651de2d0f77a7c3a4eadcaa5f6632fcda4e39d7015dbeecbb2c60ffd87af42), [0x77110810](https://sepolia.etherscan.io/tx/0x77110810e61348a1a3238f504ce30d9be0c0faf97d95c2331281b701e7e844f9), [0x8d3e36f0](https://sepolia.etherscan.io/tx/0x8d3e36f0535d868eb7aafa40ec674b43aa01ecbb13211907dd13826f2c7c7932), [0x2e36f243](https://sepolia.etherscan.io/tx/0x2e36f2430942aba3e0783b58e22b4d66e5f79368c92e3b734720cd2b35c56366), [0x3482926a](https://sepolia.etherscan.io/tx/0x3482926a2e4f32a1bfae6fdb493e7b78646c8182d99871e4bf4f467cbd74ca93) |
| Order 1: ETH → ticket in one Universal Router transaction, routed to beta | Live, v3 | [0x799bbfc8…3ac7](https://sepolia.etherscan.io/tx/0x799bbfc898565b14dfc2e0ea7416ba199280f1a0477c1c784e1515073ac13ac7) |
| Order 1: delivered, then released on a co-signed receipt | Live, v3 | [deliver 0x8dc37f6a…0478](https://sepolia.etherscan.io/tx/0x8dc37f6abfbff04534e84d48cf7c283e77c070fab07ca7c5e9e89b34fe300478), [release 0x4e4cb8c2…129a](https://sepolia.etherscan.io/tx/0x4e4cb8c244088cbb3f3b328744843ee2f81f120c65eebcb3919c62ba1967129a) |
| Order 2: bought (routed to alpha), not delivered, refunded after the 120 s window; alpha's bond paid the penalty | Live, v3 | [buy 0x0c0bd065…3322](https://sepolia.etherscan.io/tx/0x0c0bd0651137793d6739fc29564d92dda69e4960b96a245234298690692f3322), [refund 0x585421fd…96cd](https://sepolia.etherscan.io/tx/0x585421fd5756bdf29e4b46c2427692d5e3037f44eeb9bbf7de7ee4af782a96cd) |
| Order 3: bought (routed to beta), delivered, disputed, and burned after the 600 s window | Live, v3 | [buy 0x97edde65…96f5](https://sepolia.etherscan.io/tx/0x97edde6589f0ac537fac7d90781ebe36c523e800369916a7c6ea66f9b2f096f5), [deliver 0x01042cdf…7f96](https://sepolia.etherscan.io/tx/0x01042cdfa9ce8c2e684f2d4088c986a5d94be59ce70e1e1983f8b12837227f96), [dispute 0x54c9e3c9…392c](https://sepolia.etherscan.io/tx/0x54c9e3c9dd6562e189641b24ba84fc5fcbf705c5063c0385f1bcf7698f77392c), [resolveDispute 0xe373ef14…69d8](https://sepolia.etherscan.io/tx/0xe373ef144186edf556949c6614e77eb5044b2b85801784bb8f8e04d9c4f069d8). `RouteHook.burned()` reads 21000 (0.021 USDC: one price plus one non-delivery penalty) |
| A never-registered name resolves through the hosted gateway, then is materialised by an unrelated account and resolves on chain | Live, v3 | [materialise 0x585450b4…3a03](https://sepolia.etherscan.io/tx/0x585450b4602e21ccdfa63877ccec30c95839b2e6981c356d49a6d1fc6c0d3a03) (gas used 251,440) |
| The replayer recomputes every `Routed` selection from events | Live data, run off chain | Blocks 12279646–12279932: 4 snapshots, 3 assignments, 0 differences |
| Steering does not pay | Fork and model | 17 steering tests on a Sepolia fork; Lean `steering_unprofitable` |
| Sponsored auction: an eligible bid accepted, an ineligible bid reverts, `featured.` awarded, sponsored orders follow unit weights | **Fork-tested; live run in progress** | Foundry tests on a Sepolia fork against the real CCA factory. `SponsoredMarket` and `EligibilityHook` are deployed on Sepolia; the first live auction is running. Live evidence: _to be added_ |
| A scripted unexpected registry write raises an alarm and the buyer stops | Fork | Watcher `exit.fork` test on a fork of v3 |

The live order prices come from rule v1 of `swap-eth-usd`: price 0.01 USDC, fee 0.001 USDC, delivery window 120 s, challenge window 600 s, provider bond 0.1 USDC.

## Sponsor integrations, with code

> **PERMALINK_COMMIT:** the links below are relative and point at the working tree. After the first push they will be replaced with permalinks pinned to that commit.

### ENS

| What | Code |
|---|---|
| The `ether8.eth` tree on the deployed ENSv2 contracts (`v2-mainnet-deployment-1`): registries, resolvers, intents | [`contracts/script/Ether8Tree.sol`](contracts/script/Ether8Tree.sol) |
| Provider subnames: `spawn` gives each provider its own `PermissionedResolver` with Enhanced Access Control (EAC) grants per record key | [`Ether8Tree.sol#L274-L315`](contracts/script/Ether8Tree.sol#L274-L315) |
| `_sealProvider`: grants the ENSIP-25 key, then the operator gives up its admin roles, so only the provider can edit its agent records | [`Ether8Tree.sol#L326-L333`](contracts/script/Ether8Tree.sol#L326-L333) |
| Provider records: ENSIP-26 `agent-context` and `agent-endpoint[mcp]`, the ENSIP-25 `agent-registration[<ERC-7930 registry>][<id>]` key, `payment-preference`, an ENSIP-31 data record holding one ERC-7930 token entry for Sepolia USDC (checked against the ENSIP-31 draft on 2026-12-06: well formed, token form, parses to the end), the address | [`Ether8Tree.sol#L354-L391`](contracts/script/Ether8Tree.sol#L354-L391) |
| ERC-8004 registration that names the ENS name (agents 11888 and 11893 on Sepolia) | [`Ether8Tree.sol#L336-L348`](contracts/script/Ether8Tree.sol#L336-L348) |
| ENSIP-28 accounts: a provider claims its listing only if every account in `accounts[<chain>]` has valid signed consent | [`contracts/src/ProviderBook.sol#L109-L127`](contracts/src/ProviderBook.sol#L109-L127), [`#L247-L276`](contracts/src/ProviderBook.sol#L247-L276) |
| ENSIP-28 verifier, Solidity (bounded ERC-1271 call, raw `ecrecover`) | [`contracts/src/ensip28/Ensip28Verifier.sol#L53-L74`](contracts/src/ensip28/Ensip28Verifier.sol#L53-L74), [`#L102-L116`](contracts/src/ensip28/Ensip28Verifier.sol#L102-L116) |
| ENSIP-28 verifier, TypeScript (raw `eth_call`, so a wallet cannot redirect it through CCIP-Read) | [`packages/ensip28/src/verify.ts#L79-L121`](packages/ensip28/src/verify.ts#L79-L121) |
| Conformance report: shared vectors run against both implementations, `conformant: true` | [`reports/ensip28-conformance.json`](reports/ensip28-conformance.json), [`scripts/conformance.sh`](scripts/conformance.sh) |
| Title records written on chain (`status`, `rankingRule`, `epoch`, `weights`, `validUntil`, address) | [`contracts/src/TitleAwarder.sol#L105-L127`](contracts/src/TitleAwarder.sol#L105-L127), [`#L159-L170`](contracts/src/TitleAwarder.sol#L159-L170) |
| SearchResolver (ENSIP-10 `resolve`, EIP-3668 `OffchainLookup` and callback) | [`contracts/src/SearchResolver.sol#L135-L155`](contracts/src/SearchResolver.sol#L135-L155) |
| The on-chain checks on a gateway match | [`SearchResolver.sol#L195-L216`](contracts/src/SearchResolver.sol#L195-L216) |
| `materialise` | [`SearchResolver.sol#L159-L165`](contracts/src/SearchResolver.sol#L159-L165), [`contracts/src/AliasManager.sol#L70-L77`](contracts/src/AliasManager.sol#L70-L77) |
| AliasManager: reserve a canonical record before it has a holder; link aliases with `linkToNode` | [`AliasManager.sol#L43-L61`](contracts/src/AliasManager.sol#L43-L61) |
| IndexRoot: one Merkle root of the search index per commitment | [`contracts/src/IndexRoot.sol#L23-L48`](contracts/src/IndexRoot.sol#L23-L48) |
| Gateway matcher (bounded edit distance, confidence floor 0.85, asset words never corrected) | [`packages/gateway/src/match.ts#L143-L210`](packages/gateway/src/match.ts#L143-L210) |
| Buyer SDK resolution, verification and routing | [`packages/sdk/src/resolve.ts`](packages/sdk/src/resolve.ts), [`verify.ts`](packages/sdk/src/verify.ts), [`route.ts`](packages/sdk/src/route.ts) |

### Uniswap

| What | Code |
|---|---|
| RouteHook permissions: `beforeInitialize`, `beforeAddLiquidity`, `beforeSwap`, `beforeDonate`, `beforeSwapReturnDelta` | [`contracts/src/route/RouteHook.sol#L175-L181`](contracts/src/route/RouteHook.sol#L175-L181) |
| Hook address mined with `HookMiner` against the linked creation code | [`contracts/script/DeployRouteHook.s.sol#L33-L34`](contracts/script/DeployRouteHook.s.sol#L33-L34), [`#L148-L150`](contracts/script/DeployRouteHook.s.sol#L148-L150) |
| `beforeSwap` with custom accounting: exactly one ticket out, `BeforeSwapDelta` fills the whole swap, the USDC becomes ERC-6909 claims held by the hook | [`RouteHook.sol#L304-L324`](contracts/src/route/RouteHook.sol#L304-L324) |
| Order checks (EIP-712 order, nonce bitmap, request hash on chain) | [`RouteHook.sol#L326-L370`](contracts/src/route/RouteHook.sol#L326-L370) |
| Provider selection: smooth weighted round-robin with bond reservation | [`RouteHook.sol#L382-L408`](contracts/src/route/RouteHook.sol#L382-L408), [`contracts/src/route/Swrr.sol#L26-L68`](contracts/src/route/Swrr.sol#L26-L68) |
| Settlement: deliver, release, claim after window, dispute, burn, refund | [`RouteHook.sol#L413-L494`](contracts/src/route/RouteHook.sol#L413-L494), [`contracts/src/route/Escrow.sol#L75-L102`](contracts/src/route/Escrow.sol#L75-L102) |
| Slash on two different signed receipts for one order | [`RouteHook.sol#L499-L525`](contracts/src/route/RouteHook.sol#L499-L525) |
| ERC-6909 fund moves in the unlock callback (deposit, withdraw, sweep) | [`contracts/src/route/RouteSync.sol#L430-L452`](contracts/src/route/RouteSync.sol#L430-L452) |
| Routing snapshot (`sync`) | [`RouteHook.sol#L262-L279`](contracts/src/route/RouteHook.sol#L262-L279), [`RouteSync.sol#L117-L145`](contracts/src/route/RouteSync.sol#L117-L145) |
| One-transaction purchase through the Universal Router: `V4_SWAP` (ETH → USDC, USDC → ticket), `SETTLE_ALL`, `TAKE_ALL`, then `SWEEP` | [`packages/sdk/src/buy.ts#L180-L267`](packages/sdk/src/buy.ts#L180-L267) |
| The deployed router's `ExactOutputSingleParams` layout | [`buy.ts#L95-L107`](packages/sdk/src/buy.ts#L95-L107) |
| CCA through the canonical factory, one auction per intent and epoch | [`contracts/src/SponsoredMarket.sol#L111-L130`](contracts/src/SponsoredMarket.sol#L111-L130), [`#L234-L246`](contracts/src/SponsoredMarket.sol#L234-L246) |
| `featured.` award from claimed units | [`SponsoredMarket.sol#L137-L163`](contracts/src/SponsoredMarket.sol#L137-L163) |
| RoutingUnits: transfer-gated, time-weighted holdings | [`contracts/src/RoutingUnits.sol#L60-L83`](contracts/src/RoutingUnits.sol#L60-L83) |
| EligibilityHook (CCA validation hook): live provider name, probation, score floor, ENSIP-28 consent of the bidding account, minimum bid, per-provider and per-cluster caps | Fork [`xavio2495/continuous-clearing-auction`](https://github.com/xavio2495/continuous-clearing-auction/tree/ether8/eligibility-hook), branch `ether8/eligibility-hook`: [`EligibilityHook.sol#L112-L143`](https://github.com/xavio2495/continuous-clearing-auction/blob/d5202cd4a8cdaf5b2753ac74e52dafed3134a8a6/src/periphery/validationHooks/EligibilityHook.sol#L112-L143). Pinned here as the submodule `contracts/lib/cca-eligibility` at `d5202cd4` |

## Deployed addresses (Sepolia, `ether8-v3`)

| Contract | Address |
|---|---|
| `ether8.eth` root registry | [`0x0E09f6D04F5EF5f52F00700dE539583214989e94`](https://sepolia.etherscan.io/address/0x0E09f6D04F5EF5f52F00700dE539583214989e94) |
| Provider registry (`providers.ether8.eth`) | [`0x5fc79bEaB87bd88428C63e009000f0a940911F0D`](https://sepolia.etherscan.io/address/0x5fc79bEaB87bd88428C63e009000f0a940911F0D) |
| Title resolver (PermissionedResolver) | [`0xfA9164c6dae0a6FE5162f20Ff4092D554AcF15Cf`](https://sepolia.etherscan.io/address/0xfA9164c6dae0a6FE5162f20Ff4092D554AcF15Cf) |
| Title registry, `swap-eth-usd` | [`0x68455f9132d5AAE6C8A24e3e4D9FEF58ba423FD5`](https://sepolia.etherscan.io/address/0x68455f9132d5AAE6C8A24e3e4D9FEF58ba423FD5) |
| SearchResolver (root resolver of `ether8.eth`) | [`0xc5ADF0cCc579320D31Ac5B430C6683F0Fe73859d`](https://sepolia.etherscan.io/address/0xc5ADF0cCc579320D31Ac5B430C6683F0Fe73859d) |
| AliasManager | [`0x9E59BE097901958c73288EC4233bA2A359CEe2e3`](https://sepolia.etherscan.io/address/0x9E59BE097901958c73288EC4233bA2A359CEe2e3) |
| IndexRoot | [`0xc283f7B22DC4Cd73fAd09CB907E91C272e0b05Eb`](https://sepolia.etherscan.io/address/0xc283f7B22DC4Cd73fAd09CB907E91C272e0b05Eb) |
| TitleAwarder | [`0xB32c44C08A2EEc979dBB3d2e028576847E8963C2`](https://sepolia.etherscan.io/address/0xB32c44C08A2EEc979dBB3d2e028576847E8963C2) |
| ScoreBook | [`0x175f35e75eBb0C296C0a59fe5C43ed6cc5349606`](https://sepolia.etherscan.io/address/0x175f35e75eBb0C296C0a59fe5C43ed6cc5349606) |
| ProviderBook | [`0xeE0c5d74Cd9Af8Daa48af602518A24B780eeb750`](https://sepolia.etherscan.io/address/0xeE0c5d74Cd9Af8Daa48af602518A24B780eeb750) |
| OrganicRanker | [`0x3701373b1Dd4165d9F0A4dad7ffe0A46f254d193`](https://sepolia.etherscan.io/address/0x3701373b1Dd4165d9F0A4dad7ffe0A46f254d193) |
| RouteHook | [`0x8d890178a37eb74da6987fc2c2f6b7691b2828a8`](https://sepolia.etherscan.io/address/0x8d890178a37eb74da6987fc2c2f6b7691b2828a8) |
| RouteSync (linked library) | [`0xf18a7139e89df0e5ebcd3abeef04227fbe1be182`](https://sepolia.etherscan.io/address/0xf18a7139e89df0e5ebcd3abeef04227fbe1be182) |
| TicketFactory | [`0x7540cd0f427195eb67570585af722ffbe709619b`](https://sepolia.etherscan.io/address/0x7540cd0f427195eb67570585af722ffbe709619b) |
| SponsoredMarket | [`0xE8705962e9F0594f7c6eae7f2709478996c1479D`](https://sepolia.etherscan.io/address/0xE8705962e9F0594f7c6eae7f2709478996c1479D) |
| EligibilityHook | [`0x651544aCEb663B5ffE5f6B5A6bA3d16Cd1A266F0`](https://sepolia.etherscan.io/address/0x651544aCEb663B5ffE5f6B5A6bA3d16Cd1A266F0) |
| ProviderNames | [`0xda9Ef0bC6e137748eB0D1d630dfaa07fA4282b0E`](https://sepolia.etherscan.io/address/0xda9Ef0bC6e137748eB0D1d630dfaa07fA4282b0E) |
| Provider resolver, alpha | [`0x88bbF1AE2778B791386F7d1723f9B4D29Fa049D1`](https://sepolia.etherscan.io/address/0x88bbF1AE2778B791386F7d1723f9B4D29Fa049D1) |
| Provider resolver, beta | [`0xF0422A49474201D02E045fD2aB85A6217734096C`](https://sepolia.etherscan.io/address/0xF0422A49474201D02E045fD2aB85A6217734096C) |

External contracts used: ENSv2 Universal Resolver `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`, ENSv2 `.eth` registry `0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4`, v4 PoolManager `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`, Universal Router `0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b`, CCA factory `0x000000001F26a0044BaA66024e7b6599c61963F8`, ERC-8004 identity registry `0x8004A818BFB912233c491871b3d84c89A494BD9e`, USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`.

## Trust model

This is a testnet build run by one team. Read the table as it stands today.

| Key | Holder today | What it can do |
|---|---|---|
| Deployer EOA `0x4887…DD55` | The team | Holds `ether8.eth` and the tree's registry roles. Owns SearchResolver (gateway URLs, signer, dictionary hash), AliasManager (reserve, link, unlink), IndexRoot (commit roots), RouteHook (rules, pools, treasury) and SponsoredMarket (opening auctions). It cannot write provider records after `_sealProvider` |
| Keeper key `0xbb2C…0E49` | The team | Closes epochs and calls `sync`. These calls are permissionless; the key holds no special role |
| Gateway signer `0x8513…62c1` | The team (Cloud Run secret) | Chooses which live canonical name a misspelling maps to. The Merkle proof only shows that the chosen intent has a live entry in the committed index; it does not prove the match is the best one. The signature covers the exact query and expires, and the dictionary hash is pinned on chain, so anyone can rerun the matcher and show a wrong mapping. Clients must show `canonical` and re-resolve it before paying |
| Providers alpha and beta | The team | Two provider agents with their own keys and records |
| Probers | The team | Every prober registered today is run by the team |
| `OrganicRanker` | A contract | The only owner of TitleAwarder; no person can write an organic title |
| `SponsoredMarket` | A contract | The only owner of EligibilityHook |

**Roadmap, not done:** move every admin role behind a Safe multisig plus a timelock; accept several gateway signers; onboard outside providers and outside probers.

## Mechanism and stated limits

- **A dispute burns; it does not refund.** If a dispute stands, the price goes to a burn sink and the fee to the fee pool. Neither the buyer nor the provider gets the price. Without this, throwaway orders made steering free. A dispute is a costly signal, not a remedy. An honest buyer who disputes a bad delivery also loses the price, and a buyer can threaten a dispute to ask for a rebate off chain. Disputes are counted in events and do not affect eligibility.
- **Non-delivery refunds.** The buyer gets price and fee back, and the provider's bond pays a penalty of price plus fee, which is burned.
- **The steering bound.** An attacker who places k orders, of which k_H go to other providers, nets at most −k_H·fee. It holds within one routing snapshot and rule version, while no honest member's bond is fully reserved, and while honest providers deliver within the delivery window. Across snapshots, shares match weights only over many orders: the error is at most one order per member per window.
- **A bond bounds undelivered orders.** Each open order reserves price plus fee from the provider's free bond until delivery. A provider can have at most `free bond / (price + fee)` orders awaiting delivery. A member that cannot reserve is skipped for that order only.
- **The chain cannot judge one response's quality.** Quality is caught statistically, by probes and by dispute rates.
- **Scores.** Honest latency readings spread widely (1.9–2.6 s for one provider). The deviation tolerance is `max(750 ms, median/2)`. A slash is capped by the prober's bond.
- **Sponsored allocation (fork-tested; live run in progress).** Only the operator opens auctions. If claims are unfinished when an epoch ends, the intent gets no new `featured.` title that epoch. What an outbid bid committed still counts against its cap in that auction. Bidding costs about 167k gas in the hook alone. Capacity declarations are off chain, and probers are not yet paid on chain.
- **Watcher.** A new legitimate write pattern alarms until a rule covers it or it is listed as planned. The watcher needs an RPC node that serves `eth_getBlockAccessList`.

## Formal verification

The Lean 4 project in [`lean/`](lean) (toolchain `v4.36.0`, no external libraries) has **72 theorems** across six files. A grep finds no `sorry`, `admit` or `axiom`, and `lake build Ether8` completes.

| File | Theorems | What it proves |
|---|---|---|
| [`Swrr.lean`](lean/Ether8/Swrr.lean) | 20 | Smooth weighted round-robin: each window of Σw orders gives member i exactly w_i wins (`window_share`); no member is ever a whole order ahead of its share (`never_one_order_ahead`); steering nets at most −fee per attacker order (`steering_unprofitable`, `steering_loses`) |
| [`Escrow.lean`](lean/Ether8/Escrow.lean) | 10 | Order lifecycle: claims always equal held orders plus fees plus burned (`conservation`); release, refund and burn each need their conditions; a disputed order is never refunded (`disputed_not_refunded`); settled orders are final |
| [`Routing.lean`](lean/Ether8/Routing.lean) | 18 | Awards: every filled bid passed the eligibility gate (`fill_eligible`); the title goes to the top eligible holder (`title_top`); organic weight goes only to providers at or above the floor (`organic_eligible`); weights sum correctly |
| [`Alias.lean`](lean/Ether8/Alias.lean) | 7 | Record linking: writes to a canonical record reach every alias (`aliases_follow`); writes are local; a name with no record serves the default (`unknown_is_default`) |
| [`Ensip28.lean`](lean/Ether8/Ensip28.lean) | 6 | ENSIP-28 verification as a decision procedure: the consent window, independence of each account's verdict, and no replay for EOAs |
| [`Sum.lean`](lean/Ether8/Sum.lean) | 11 | Finite-sum lemmas used by the others |

The proofs are about models. The Solidity matches them by design and by tests: the Swrr library is fuzzed against traces exported from Lean (`lake exe vectors`), and the ENSIP-28 vectors come from the Lean model. The bond and reservation logic in RouteHook is a hook-level extension that the Escrow model does not cover.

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
  replayer/         recomputes every Routed selection from events
  watcher/          block-access-list integrity watcher
  vectors/          signs the ENSIP-28 vectors
reports/            ENSIP-28 conformance report
scripts/            vectors.sh, conformance.sh
web/                Next.js site
```

## Test results

Measured on main on 2026-12-06 (`.env` loaded; the Sepolia-fork suites read live state):

| Suite | Result |
|---|---|
| Foundry (`contracts/`, 15 suites including Sepolia-fork suites) | 187 passed, 0 failed |
| `packages/ensip28` | 58 passed |
| `packages/agents` (keeper, prober, providers, admin action, sponsored steps) | 56 passed |
| `packages/indexer` | 56 passed, 2 opt-in live tests skipped |
| `packages/watcher` | 28 passed |
| `packages/gateway` | 26 passed |
| `packages/sdk` | 22 passed, 3 opt-in live tests skipped |
| `packages/names` | 11 passed |
| `packages/replayer` | 9 passed |
| Lean (`lake build Ether8`) | 72 theorems, no `sorry`, `admit` or `axiom` |

The Sepolia-fork suites fork a recent block from a public RPC pool. When a lagging node is asked for that block, `setUp` can fail with "block not found"; a rerun passes. That happened once during this measurement.

## How to run

You need Foundry, Node 24 and elan. Put the variables below in a `.env` file. It is git-ignored; never commit keys.

```bash
# contracts
cd contracts
./setup.sh                 # fetches only the submodules the build needs
forge build
forge test                 # fork tests need SEPOLIA_RPC_URL and the deployment addresses

# Lean proofs and the shared vectors
cd ../lean && lake build && lake exe vectors
cd ../packages/vectors && npm install && npm run sign

# each package
cd ../sdk && npm install && npm test     # likewise ensip28, names, indexer, gateway,
                                         # agents, replayer, watcher
# ENSIP-28 conformance report
cd ../.. && ./scripts/conformance.sh
```

- **Gateway:** `cd packages/gateway && npm start`, with `SEPOLIA_RPC_URL` (or `RPC_URL`), `SEARCH_RESOLVER` and `GATEWAY_SIGNER_KEY`. It serves a crawled index (`packages/indexer`, `npm run crawl`) and refuses to start if the index does not match its root. The gateway URL the chain uses is read from `SearchResolver.gateways()`.
- **Buyer:** `cd packages/sdk && npm run buy` with `SEPOLIA_RPC_URL`, `ROUTE_HOOK`, `UNIVERSAL_ROUTER` and `BUYER_PRIVATE_KEY`.
- **Site:** `cd web && npm install && npm run dev`, with `SEPOLIA_RPC_URL` and `ENS_UNIVERSAL_RESOLVER`. Optional: `ROUTE_HOOK`, `ERC8004_IDENTITY_REGISTRY`, `ETHER8_FROM_BLOCK`, `ETHERSCAN_API_KEY`, `AGENTS_ORIGINS`. Every Ether8 contract is discovered from chain.

## Related work

Ether8's difference in one line: the ENS name is the query, the answer is computed on chain from probes or an auction, and the purchase settles in a v4 hook. Registries and catalogues are inputs to it, not competitors.

The ETHGlobal showcase pages were read on 2026-12-06; the descriptions below follow each project's own page.

| Project | What it does | How Ether8 differs |
|---|---|---|
| [Skillname](https://ethglobal.com/showcase/skillname-32dra) | An ENS name points to a content-addressed bundle of MCP tools that an agent resolves and loads at runtime; ENSIP-25 links it to an ERC-8004 identity | The name is fixed to one publisher's bundle. Ether8 names the question; who answers it changes each epoch with probe scores or an auction |
| [Assay](https://ethglobal.com/showcase/assay-26egq) | Providers publish capability, price and track record as ENS text records and post a bond; answers carry block-pinned claims that a verifier re-derives from The Graph, with slashing on a mismatch | The buyer still picks the provider from records. In Ether8 the resolver picks, ranking comes from bonded probes, and payment settles in a v4 hook on the same chain |
| [Scoutxyz](https://ethglobal.com/showcase/scoutxyz-rwueo) | A networking agent per event attendee, with an ENS identity, World ID and x402-paid search and enrichment tools | A consumer of paid tools, not a way to find them. Ether8 is the layer such an agent would resolve to pick its search provider |
| [UniswapSwarm](https://ethglobal.com/showcase/uniswapswarm-nqvt0) | Six agents that research, risk-score and execute Uniswap swaps, with 0G inference and storage and ENS for agent discovery | Ether8 does not trade for the user. It uses a v4 swap to buy a service call, with the provider chosen in the hook |
| [Agentic Trade Router](https://ethglobal.com/showcase/agentic-trade-router-pzdzt) | Swap preferences (slippage, fee tier, hops, deadline) stored as ENS text records and enforced through the Universal Router | The ENS records configure the user's own trades. Ether8's records are computed on chain and name a provider |
| [nyx](https://ethglobal.com/showcase/nyx-byzxt) | A fair-launch token launchpad on CCA and v4, with ENS names as verified token tickers and usernames | Ether8 uses the CCA to sell routing weight for one intent and epoch, gated per bid by score and ENSIP-28 consent, not to launch a token |
| [VeriBond](https://ethglobal.com/showcase/veribond-v9r6u) | Agents launch tokens through CCA and stake USDC behind claims that are resolved and slashed on chain; ENS subnames carry a trust score | Its stake backs an agent's claims; Ether8's bonds back providers' delivery and probers' reports, and the trust score decides who resolves |
| [UNICA](https://ethglobal.com/showcase/unica-b3obn) | A payment platform for businesses: identity and payout from ENS records, cross-asset orders converted through its own v4 market, receipts checked on chain | A payment rail for a known merchant. Ether8 chooses the seller per request and escrows until delivery |
| [Amino Hooks](https://ethglobal.com/showcase/amino-hooks-wo9pp) | A v4 hook that sets risk-adjusted swap fees from a bonded ERC-8004 agent identity and ZK compliance proofs | Both use bonds in a v4 hook. Amino prices a trader's risk to LPs; RouteHook has no liquidity: `beforeSwap` fills the whole swap with custom accounting, selects the provider and escrows the payment as ERC-6909 claims |
| [v4SessionHookMarkets](https://ethglobal.com/showcase/v4sessionhookmarkets-xqeok) | A market where agents build v4 hooks for milestone payouts streamed off chain through a Yellow session, with a challenge holdback | A work-order market settled off chain. Ether8 settles each call on chain against a delivery window and challenge window |
| [x402 Bazaar](https://docs.cdp.coinbase.com/x402/bazaar), [Agentic.Market](https://www.coinbase.com/developer-platform/discover/launches/agentic-market), [B402](https://developers.binance.com/docs/onchainpay-x402/b402-bazaar) | Catalogues of x402-paid services, searched through a vendor API | Ether8's answer is an ENS record any client can resolve and check. These catalogues are sources for its index |
| [TraceRank (arXiv 2510.27554)](https://arxiv.org/abs/2510.27554v1) | Ranks x402 services by payments, weighted by the payer's reputation | Ether8 ranks by bonded probes that look like real traffic; ranking on settled outcomes is future work |
| [ENS blog: ENS and ERC-8004](https://ens.domains/blog/post/ens-ai-agent-erc8004) | ENS names as identifiers in ERC-8004; ranking, verification and reputation are left to registries and frameworks | Ether8 is one such ranking layer, and it publishes its answer back into ENS |

## AI assistance

This project was built with Claude Code, under the team's decisions and review. See [AI_USAGE.md](AI_USAGE.md).

## License

See [LICENSE](LICENSE).
