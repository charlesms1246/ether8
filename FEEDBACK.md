# Developer feedback: Uniswap v4 hooks, the Universal Router and the CCA (plus ENS)

From building Ether8 on Ethereum Sepolia in December 2026. Ether8 sells agent service calls through a Uniswap v4 hook (RouteHook) and sells sponsored routing weight through a CCA with a validation hook (EligibilityHook). Every item says what we did, what happened, and what we suggest. "Measured" means we ran or probed it ourselves.

## Uniswap

### 1. Universal Router: the deployed `ExactOutputSingleParams` layout differs from v4-periphery main

- **What we did.** We built a one-transaction purchase: ETH → USDC on an existing v4 pool, then USDC → one ticket on our hooked pool, through `V4_SWAP` with `SWAP_EXACT_OUT_SINGLE` twice, `SETTLE_ALL`, `TAKE_ALL`, then `SWEEP`. We encoded the params from the v4-periphery submodule we had pinned.
- **What happened (measured).** The pinned v4-periphery has `ExactOutputSingleParams { poolKey, zeroForOne, amountOut, amountInMaximum, minHopPriceX36, hookData }`. The Universal Router deployed on Sepolia (`0x3A9D…F98b`) decodes the v4-periphery 1.0 layout, which has no `minHopPriceX36`, so params encoded from the pinned source do not match what the router reads. We hand-wrote the 1.0 layout in our SDK ([`packages/sdk/src/buy.ts`](packages/sdk/src/buy.ts)).
- **Suggestion.** Publish, next to each deployed router address, the v4-periphery commit or tag it was built from, and keep a tagged ABI per deployment. A short note in the docs when a struct layout changes would also help.

### 2. Hook address mining and permission bits

- **What we did.** RouteHook uses `beforeInitialize`, `beforeAddLiquidity`, `beforeSwap`, `beforeDonate` and `beforeSwapReturnDelta`. We mined the CREATE2 salt with `HookMiner` and checked the permissions in the constructor with `Hooks.validateHookPermissions`.
- **What happened.**
  - The hook was too large for 24 KB, so we moved code into an external library (`RouteSync`). The salt must then be mined against the **linked** creation code. Mining against the unlinked artifact gives an address whose bits do not match the deployed code. Our deploy script reads the artifact, links it, then mines ([`contracts/script/DeployRouteHook.s.sol`](contracts/script/DeployRouteHook.s.sol)).
  - Our first spec listed `afterSwap`, which the hook never needed. Every permission bit is part of the address, so changing the set means mining again and redeploying. We dropped `afterSwap` before deploying.
  - The PoolManager does not call a hook for its own actions. Our `beforeInitialize` only blocks other initializers; the hook's own `initialize` never reaches it. That was not obvious from the interface.
  - Measured on the deployed hook: the 5 permission bits in the address match `getHookPermissions()`.
- **Suggestion.** Document the self-call skip next to each callback. Add a `HookMiner` helper or a Foundry recipe that mines against linked bytecode. A short "choose your bits before you mine" note in the hook docs would save a redeploy.

### 3. Custom accounting with `BeforeSwapDelta`, and ERC-6909 as escrow

- **What we did.** The service pool has no liquidity (`beforeAddLiquidity` reverts). A purchase is an exact-output swap of exactly one ticket. In `beforeSwap` the hook mints the USDC input to itself as ERC-6909 claims, mints one ticket to the PoolManager and settles it, then returns a `BeforeSwapDelta` that fills the whole swap. The AMM curve is never touched. The claims stay in the PoolManager as escrow until settlement: `withdraw` burns claims and `take`s USDC; `sweep` sends burned claims to a burn address with `transfer` ([`RouteHook.sol` `beforeSwap`](contracts/src/route/RouteHook.sol), [`RouteSync.moveFunds`](contracts/src/route/RouteSync.sol)).
- **What happened (measured).**
  - It works through the Universal Router on Sepolia in one transaction (six live orders on the current hook: three released, two refunded, one burned).
  - A routed swap with 16 members costs about 140.9k gas more than a plain swap, cold. Before we packed each order into one storage word, it was about 177k.
  - `deliver` 26.6k gas, `release` 43.8k (77.5k for a provider's first payout).
  - Holding escrow as ERC-6909 claims kept the hook free of ERC-20 transfers on the hot path, and made the conservation invariant easy to state: claims = open obligations + fees + burned. We proved that invariant in a Lean model and checked it in a Foundry invariant test.
- **Suggestion.** This "hook is the whole market" pattern (no liquidity, delta fills the swap, claims as escrow) is useful beyond pricing tricks. A documented example would help. The sign conventions of `toBeforeSwapDelta` for exact-output swaps deserve a worked table in the docs.

### 4. CCA: the validation-hook interface and its limits

- **What we did.** We forked `Uniswap/continuous-clearing-auction` and added `EligibilityHook`, a validation hook that checks on every bid: a live provider ENS name, probation, a score floor, the bidder's ENSIP-28 consent, a minimum bid, and per-provider and per-cluster caps. Auctions are created through the canonical factory, one per intent and epoch.
- **What happened.**
  - **No callback when a bid is outbid or exited.** The hook sees only `validate` at submission. What an outbid bid committed stays counted against the bidder's cap for the rest of that auction. We state that as a limit.
  - **Partial fills.** A partly filled bid has to be exited with `exitPartiallyFilledBid` and checkpoint hints (the last checkpoint below the bid's price, and the outbid checkpoint, 0 if never outbid). Our keeper has to compute these. We added a test that both partial bids exit with a refund before our award runs.
  - **Award ordering.** Our award must wait until every bid is exited and claimed, or the first caller of `award` decides the outcome from partial claims. Tiny bids could make the number of claims to wait for unbounded, so we require `minBid × 10 ≥ cap`, so at most 10 bids fill a cap. A dust bid could also win ties, which the minimum bid fixes too.
  - **Dust.** Rounding left 2 base units in the auction in our partial-fill test. Our award tolerates less than one basis point of sold units unclaimed.
  - **Gas (measured).** On a fork, in forge's isolate mode: `submitBid` 598k for a first bid, 342k–380k after; `exitBid` 237k / 95k; `claimTokens` 70k–107k. Our `validate` costs about 167k, mostly ENS reads and the ENSIP-28 check. On Sepolia itself (live receipts, 2026-12-06): `submitBid` 1.54M–2.15M, `exitBid` 0.17M–0.60M, `claimTokens` 0.29M, `award` 0.96M (sold) and 3.12M (ungraduated). Size gas limits from these, not from fork figures.
  - **`market.open` gas.** Our `open` deploys the units token and the auction in one call. It used **36,407,960 gas** on Sepolia in both live runs; `eth_estimateGas` had said about 36.1M (29.1M auction + 7.0M units), and the same call on a Sepolia fork in anvil used 5,040,284 (7.2 times less). That is above the 16,777,216 per-transaction cap we had assumed. Sepolia does not enforce that cap: in 60 blocks (12280963–12281022), 82 of 8,005 transactions used more than 16,777,216 (one of them ours), the largest 109M; the block gas limit was 199,804,689 (measured).
- **Suggestion.** Add an optional hook callback on exit or outbid, so a validation hook can release committed amounts. Expose a view that returns the checkpoint hints for `exitPartiallyFilledBid`. Document the expected gas for `factory.create` on public testnets, and whether the per-transaction gas cap is expected to apply.

### 5. `forge script` simulation underestimates gas on Sepolia

- **What we did.** We deployed with `forge script --broadcast`.
- **What happened (measured).** Sepolia gas used ran 1.2–3.5 times the same calls on a Sepolia fork in anvil (matched pairs from our live auction runs), so limits taken from the simulation were too low. Our `open` (a units token and an auction deployed in one transaction) used 36.4M gas on Sepolia against 5.0M on the fork, 7.2 times. We now use `--skip-simulation`, ask the RPC's `eth_estimateGas`, and pad by 1.5.
- **Suggestion.** For Uniswap deploy scripts and docs that target Sepolia, recommend `--skip-simulation` with node estimates, or note the gap.

### 6. Block access lists on RPC providers

- **What we did.** Our integrity watcher reads `eth_getBlockAccessList` for every block, to catch any storage write to our ENS tree and contracts, including writes that emit no event.
- **What happened (measured).**
  - On a public Sepolia endpoint, only part of the backend pool serves the method: about 30–50% of calls returned `-32601` and needed retries. One backend kept about 10k blocks of history, others at least 100k. Each call took about 250–400 ms.
  - Anvil 1.7.1 does not implement it. On forks we derive the access list from `prestateTracer` in diff mode; it matched the real list slot for slot.
  - The access-list `index` is the transaction position plus one; 0 is the pre-execution system calls and n+1 the withdrawals. Storage keys are not always zero-padded.
  - The same endpoint pruned old log ranges, and a fallback rejected 10k-block log ranges or rate-limited them.
- **Suggestion.** For Uniswap's own tooling: an access-list view of a swap (which pools, hooks and slots it touched) would be a good debugging aid now that block access lists are live.

### 7. What worked well

- The deployed PoolManager, Universal Router and CCA factory on Sepolia were stable, and we never needed to fork v4-core.
- The v4 hook model let us put selection, pricing, escrow and settlement in one contract, while the purchase stays a normal router call that any wallet can make.
- ERC-6909 claims are a clean escrow primitive.
- The CCA's validation-hook seam was enough to add per-bid eligibility without changing auction logic. Our fork only adds files, plus one `foundry.toml` change.
- `HookMiner` and `Hooks.validateHookPermissions` caught mistakes early.

## ENS

- **Stale deployment addresses.** We first queried the addresses in the `sepolia-deployment-2026-09-15` tag and concluded our name was not registered. The live Sepolia deployment is the one in `contracts/deployments/sepolia` at `v2-mainnet-deployment-1`. The default branch also showed `setAlias`, which the deployed resolver does not have. Suggestion: mark older deployment tags as superseded, and say which tag matches the live deployment.
- **Transferring a name cleared its resolver** (measured). That surprised us; a line in the docs would help.
- **Record linking and EAC work well.** We reserve a canonical record before it has a holder, link aliases with `linkToNode`, and later writes reach every alias. Per-key setter roles let each provider edit only its own agent records after we give up our admin roles.
- **CCIP-Read and verification.** viem's `client.call` follows `OffchainLookup`. An ENSIP-28 verifier that uses it can be sent to an attacker's URL by a contract wallet. We use raw `eth_call`. A warning in the ENSIP-28 text or the docs would help other implementers.
- **A wildcard resolver at the root.** Clients that resolve with plain `eth_call` throw on `OffchainLookup` from a CCIP-Read root resolver. Our SDK treats it as unresolved unless search is enabled.
- **Agent ENSIPs.** ENSIP-25, ENSIP-26 and ENSIP-31 records carry no expiry and no signature; only ENSIP-28 has both. For agents paying agents, a stale endpoint or payment preference is a redirection risk if write rights leak.
- **Resolution latency, measured** (Sepolia through a public RPC, n=30 each, 2026-12-06):
  - Resolving a canonical title takes 451 ms at p50, and a misspelt name, through CCIP-Read and the gateway, takes 2,085 ms. A cached answer, kept only until the record's `validUntil` in chain time, costs a map lookup.
  - The full route an agent runs before paying (resolve, then ENS and ENSIP-28 checks for each provider) took 2,434 ms at p50 when providers were checked in turn and 1,260 ms when checked concurrently. That is 1.93 times faster, measured in one interleaved run.
  - The provider checks, not the name lookup, dominate. ENS reads that clients repeat for every provider (the block time, the registry walk) are worth batching.
- **ERC-8004 registries as a source for discovery** (crawl of 2026-12-06):
  - The identity registries hold tens of thousands of agents on Ethereum, about 1.23 million on Base and 11,942 on Sepolia.
  - Of the newest 2,000 per chain, only 36 described a service we could map to a callable intent.
  - Registrations say who an agent is, rarely what it serves in a form a client can match. That is the gap the ENS post leaves to "registries and frameworks", and the one an ENS name for the question (rather than for the agent) fills.
  - A suggestion: a short ENSIP-26-style convention for a machine-readable service intent in agent records would make these registries searchable.
