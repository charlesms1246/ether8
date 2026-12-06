# Ether8 and Uniswap

Track: **Uniswap Foundation · Build with Uniswap**. Network: **Ethereum Sepolia**, on the deployed v4 PoolManager and Universal Router and the canonical CCA factory (v2.1.0).

Ether8 is intent search for agents, built as ENS name resolution. An agent asks for a service by name, receives the provider that ranks first for that intent, and pays for the call in one transaction. A name such as `best.swap-eth-usd` finds the service that earned the traffic, ranked by probe-verified reliability; Uniswap sells the sponsored slots and settles the purchase through a v4 hook. Search comes first: the organic answers are earned by probes alone and involve no payment. Uniswap enters where money moves, in two places:

- **A Uniswap v4 hook sells one service call as a swap.** RouteHook is a hook with custom accounting on a pool that holds no liquidity. In `beforeSwap` it checks the buyer's signed order, picks the provider, keeps the payment as ERC-6909 claims, and fills the swap itself. The claims stay in escrow until the provider delivers.
- **A Continuous Clearing Auction (CCA) sells routing weight.** For each intent and epoch, `SponsoredMarket` opens a CCA through the canonical factory that sells routing units for the sponsored title `featured.`. A validation hook, EligibilityHook, lets only providers above the quality floor bid.

This file covers how Ether8 uses each part, the code behind it, and the evidence on Sepolia. Our measured feedback for Uniswap is in **[FEEDBACK.md](./FEEDBACK.md)**. The [README](./README.md) has the whole system.

## How Ether8 uses Uniswap

1. **A pool with no liquidity.** Each intent has a v4 pool between USDC and a one-off ticket token. `beforeAddLiquidity` reverts, so the AMM curve is never used.
2. **The swap is the purchase.** A buyer swaps ETH for USDC and then USDC for one ticket, in a single Universal Router transaction. In `beforeSwap` the hook checks the signed order, picks the provider by smooth weighted round-robin (SWRR) from the epoch's snapshot, mints the USDC to itself as ERC-6909 claims, and returns a `BeforeSwapDelta` that fills the whole swap.
3. **Settle on delivery.** The provider delivers off chain, and both parties sign a receipt. `release` pays the provider. If the delivery window lapses, `refund` returns the buyer's payment and the provider's bond pays a penalty. A dispute that stands burns the price.
4. **Auction the sponsored slot.** `SponsoredMarket` opens one CCA per intent and epoch through the canonical factory. Every bid passes EligibilityHook. The units bought are time-weighted, and their holders become `featured.`, with routing weight in the sponsored pool.

## Where Uniswap is used

Code links are pinned to commit [`e225bb1`](https://github.com/charlesms1246/ether8/tree/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71). EligibilityHook lives in our fork of the CCA repository, pinned as the submodule `contracts/lib/cca-eligibility`.

| Uniswap part | Used for | Code |
|---|---|---|
| **RouteHook permissions**: `beforeInitialize`, `beforeAddLiquidity`, `beforeSwap`, `beforeDonate`, `beforeSwapReturnDelta` | A pool with no liquidity whose swaps the hook fills itself | [`RouteHook.sol#L175-L181`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L175-L181) |
| Hook address mined with `HookMiner` against the linked creation code | The permission bits in the address | [`DeployRouteHook.s.sol#L33-L34`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/DeployRouteHook.s.sol#L33-L34), [`#L148-L150`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/script/DeployRouteHook.s.sol#L148-L150) |
| **`beforeSwap` with custom accounting**: exactly one ticket out; `BeforeSwapDelta` fills the whole swap; the USDC becomes ERC-6909 claims held by the hook | The purchase and the escrow, in one call | [`RouteHook.sol#L304-L324`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L304-L324) |
| Order checks (EIP-712 order, nonce bitmap, request hash on chain) | One signed order, one swap | [`RouteHook.sol#L326-L370`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L326-L370) |
| Provider selection: SWRR with bond reservation | The hook picks who serves | [`RouteHook.sol#L382-L408`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L382-L408), [`Swrr.sol#L26-L68`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/Swrr.sol#L26-L68) |
| Settlement: deliver, release, claim after the window, dispute, burn, refund | Escrow until delivery | [`RouteHook.sol#L413-L494`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L413-L494), [`Escrow.sol#L75-L102`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/Escrow.sol#L75-L102) |
| Slash on two different signed receipts for one order | Equivocation costs the bond | [`RouteHook.sol#L499-L525`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L499-L525) |
| ERC-6909 fund moves in the unlock callback (deposit, withdraw, sweep) | Bonds and payouts inside the PoolManager | [`RouteSync.sol#L430-L452`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteSync.sol#L430-L452) |
| Routing snapshot (`sync`) | Weights once per epoch, from OrganicRanker for the organic pool and from SponsoredMarket for the `featured.` pool | [`RouteHook.sol#L262-L279`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteHook.sol#L262-L279), [`RouteSync.sol#L117-L145`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/route/RouteSync.sol#L117-L145) |
| **Universal Router**, one transaction: `V4_SWAP` (ETH to USDC, USDC to ticket), `SETTLE_ALL`, `TAKE_ALL`, `SWEEP` | How a buyer pays | [`buy.ts#L286-L353`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/buy.ts#L286-L353); the deployed router's params layout, [`buy.ts#L95-L107`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/sdk/src/buy.ts#L95-L107) |
| **CCA** through the canonical factory, one auction per intent and epoch | Selling `featured.` | [`SponsoredMarket.sol#L111-L130`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SponsoredMarket.sol#L111-L130), [`#L234-L246`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SponsoredMarket.sol#L234-L246) |
| `featured.` award from claimed units | The auction's result becomes a title | [`SponsoredMarket.sol#L137-L163`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/SponsoredMarket.sol#L137-L163) |
| RoutingUnits: transfer-gated, time-weighted holdings | After the sale, units cannot pass to providers who would not qualify | [`RoutingUnits.sol#L60-L83`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/contracts/src/RoutingUnits.sol#L60-L83) |
| **EligibilityHook**, a CCA validation hook: live provider name, probation, score floor, ENSIP-28 consent of the bidding account, minimum bid, per-provider and per-cluster caps | Only quality-gated providers can bid | [`EligibilityHook.sol#L112-L143`](https://github.com/xavio2495/continuous-clearing-auction/blob/d5202cd4a8cdaf5b2753ac74e52dafed3134a8a6/src/periphery/validationHooks/EligibilityHook.sol#L112-L143), at fork commit `d5202cd4` |
| MCP connector: `quote`, `prepare_purchase`, `assemble_purchase`, `prepare_settlement`, `auction_status`, `check_eligibility`, `prepare_bid`, `prepare_exit_and_claim` | Any MCP client can buy a call or bid in the auction; the connector prepares calldata and never holds a key | [`purchase.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/src/purchase.ts), [`sale.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/src/sale.ts), [`bid.ts`](https://github.com/charlesms1246/ether8/blob/e225bb1bb9bfbf93f4c8f4f91a372bcd8981cb71/packages/connector/src/bid.ts) |

## Live evidence on Sepolia

Every link goes to Sepolia Etherscan. All rows ran on the live tree `ether8-v3` and its RouteHook.

Prices come from rule v1 of `swap-eth-usd`: price 0.01 USDC, fee 0.001 USDC, delivery window 120 s, challenge window 600 s, provider bond 0.1 USDC.

| What | Tx |
|---|---|
| **Order 1**: ETH to one ticket in one Universal Router transaction, delivered and released | [buy `0x799bbfc8…3ac7`](https://sepolia.etherscan.io/tx/0x799bbfc898565b14dfc2e0ea7416ba199280f1a0477c1c784e1515073ac13ac7), [deliver `0x8dc37f6a…0478`](https://sepolia.etherscan.io/tx/0x8dc37f6abfbff04534e84d48cf7c283e77c070fab07ca7c5e9e89b34fe300478), [release `0x4e4cb8c2…129a`](https://sepolia.etherscan.io/tx/0x4e4cb8c244088cbb3f3b328744843ee2f81f120c65eebcb3919c62ba1967129a) |
| **Order 2**: not delivered, refunded after the 120 s window; the provider's bond paid the penalty | [buy `0x0c0bd065…3322`](https://sepolia.etherscan.io/tx/0x0c0bd0651137793d6739fc29564d92dda69e4960b96a245234298690692f3322), [refund `0x585421fd…96cd`](https://sepolia.etherscan.io/tx/0x585421fd5756bdf29e4b46c2427692d5e3037f44eeb9bbf7de7ee4af782a96cd) |
| **Order 3**: delivered, disputed, burned after the 600 s window | [buy `0x97edde65…96f5`](https://sepolia.etherscan.io/tx/0x97edde6589f0ac537fac7d90781ebe36c523e800369916a7c6ea66f9b2f096f5), [dispute `0x54c9e3c9…392c`](https://sepolia.etherscan.io/tx/0x54c9e3c9dd6562e189641b24ba84fc5fcbf705c5063c0385f1bcf7698f77392c), [resolveDispute `0xe373ef14…69d8`](https://sepolia.etherscan.io/tx/0xe373ef144186edf556949c6614e77eb5044b2b85801784bb8f8e04d9c4f069d8) |
| **The sponsored auction** is opened through the CCA factory (sale epoch 5988477); two eligible bids are accepted from the providers' operator accounts | [open `0xfc21f76b…a727`](https://sepolia.etherscan.io/tx/0xfc21f76baa79d17a102b41d63558dc3836238aaea0af797aa193fbc409f1a727) |
| **An ineligible bid reverts on chain** (`ValidationHookCallFailed` wrapping `AccountNotListed`; status 0, 311,130 gas) | [`0x2a61263a…7bb0`](https://sepolia.etherscan.io/tx/0x2a61263a4fa5e98d05965768c5dc66299d88ef624a80172da1760b6d28b47bb0) |
| **`featured.` is awarded** (`ranking=sponsored`, alpha), and the sponsored pool is synced at 6739 / 3261 (961,185 gas) | [award `0xbb3eb8cc…233c`](https://sepolia.etherscan.io/tx/0xbb3eb8cc6ac2139ab09734377397e53f162306b5120d334b2a501537032e233c) |
| **Sponsored orders follow the unit weights**: three `featured` buys are routed alpha, beta, alpha, exactly the SWRR sequence for 6739 / 3261; two are released through the public site, one lapses and is refunded | buys [`0xd2602b00`](https://sepolia.etherscan.io/tx/0xd2602b003f2759f65be52191d04a5909d6aab9885a288626ab3f19a645120ddb), [`0x5e19e41a`](https://sepolia.etherscan.io/tx/0x5e19e41a1e20d3226ebac4da2e7095acb2136a7242f10d3947fa0d9b79fab4e1), [`0xd7931816`](https://sepolia.etherscan.io/tx/0xd793181614e5cfd85f7374ab261ce1fcb852462c86cf85c5770b53ba93138bba); released [`0xe603bc7b`](https://sepolia.etherscan.io/tx/0xe603bc7b2492fb5641d0f1c0587f66f09fe15d0d7b3f1dbc9adace9f7dde6f89), [`0x59209fcd`](https://sepolia.etherscan.io/tx/0x59209fcdb8f680c01666a4e4031ac94421525feb674bcae3302d1cec60c63340); refunded [`0x66e77f8a`](https://sepolia.etherscan.io/tx/0x66e77f8a9673af770a7dc42b8a66c3992598128a63510f1f37ea76f9c9608467) |
| An independent replayer recomputes every `Routed` selection from events | Blocks 12279646–12281039: 55 snapshots, 6 assignments, **0 differences** |

`RouteHook.burned()` read 32000 (0.032 USDC) on 2026-12-06: the burned prices and non-delivery penalties together.

### Measured

| | Result |
|---|---|
| A routed purchase swap, 16 members, cold | about 140.9k gas more than a plain swap |
| `deliver` · `release` | 26.6k · 43.8k gas (77.5k for a provider's first payout) |
| Eligible CCA bids through EligibilityHook, on Sepolia | 2,146,555 and 1,535,429 gas |

### Contracts

| Contract | Address |
|---|---|
| RouteHook | [`0x8d890178a37eb74da6987fc2c2f6b7691b2828a8`](https://sepolia.etherscan.io/address/0x8d890178a37eb74da6987fc2c2f6b7691b2828a8#code) |
| RouteSync (linked library) | [`0xf18a7139e89df0e5ebcd3abeef04227fbe1be182`](https://sepolia.etherscan.io/address/0xf18a7139e89df0e5ebcd3abeef04227fbe1be182#code) |
| TicketFactory | [`0x7540cd0f427195eb67570585af722ffbe709619b`](https://sepolia.etherscan.io/address/0x7540cd0f427195eb67570585af722ffbe709619b#code) |
| SponsoredMarket | [`0xE8705962e9F0594f7c6eae7f2709478996c1479D`](https://sepolia.etherscan.io/address/0xE8705962e9F0594f7c6eae7f2709478996c1479D#code) |
| EligibilityHook | [`0x651544aCEb663B5ffE5f6B5A6bA3d16Cd1A266F0`](https://sepolia.etherscan.io/address/0x651544aCEb663B5ffE5f6B5A6bA3d16Cd1A266F0#code) |

Uniswap contracts used: v4 PoolManager `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`, Universal Router `0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b`, CCA factory `0x000000001F26a0044BaA66024e7b6599c61963F8`. The payment token is Sepolia USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`.

## Feedback for Uniswap

The full feedback, with what we did, what we measured and what we suggest, is in **[FEEDBACK.md](./FEEDBACK.md)**. It covers:

1. the Universal Router on Sepolia decoding a different `ExactOutputSingleParams` layout from v4-periphery main;
2. hook address mining against linked bytecode, and choosing permission bits before mining;
3. custom accounting with `BeforeSwapDelta`, and ERC-6909 claims as escrow;
4. the CCA validation-hook interface: no callback on outbid or exit, partial-fill hints, award ordering, dust and gas;
5. `forge script` simulation underestimating gas on Sepolia;
6. block access lists on RPC providers;
7. what worked well.
