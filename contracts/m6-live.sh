#!/usr/bin/env bash
# The live M6 auction run on the deployed tree, step by step. Load .env, then the secrets: set -a; . ./.env; . ~/.config/ether8/secrets.env; set +a.
#
# Usage: ./m6-live.sh [--dry-run] [--operators] [intent] [alpha-index] [beta-index]   (swap-eth-usd 1 2)
#
# Opens one auction for featured.<intent> through the market; alpha and beta bid from their listed
# accounts; an account alpha has not listed bids and is refused by the hook (a mined, failed
# transaction); then every bid exits and claims, and the title is awarded, the pool synced and the
# proceeds swept.
#
# --operators: each provider's bidding account (listed next to its own under ENSIP-28) pays for the
# bid, so nothing is sent from a key a live agent settles with. The units and any refund still go
# to the provider: the bidding account only funds the bid.
#
# Funding: the deployer gives each paying account its USDC and, if it holds under 0.002 ETH, that
# much ETH for gas. This applies in the plain mode too.
#
# --dry-run runs it all on a fork this script starts on a random port (chain id 31337, so nothing
# signed is valid on Sepolia). The fork has no probers: the two providers are given scores in its
# storage, and the scored epochs are closed by hand.
#
# Takes about 12 minutes: it opens near the start of an epoch, the auction ends inside it, and the
# award is made in the next one, the only epoch it can be made in. DRY_BLOCK_TIME=15 makes the fork
# mine a block every 15 s, as Sepolia does, which shows the timing.
set -euo pipefail
cd "$(dirname "$0")"
die() { echo "m6-live: $*" >&2; exit 1; }

dry=
operators=
while [ "${1:-}" = --dry-run ] || [ "${1:-}" = --operators ]; do
  [ "$1" != --dry-run ] || dry=1
  [ "$1" != --operators ] || operators=1
  shift
done
intent=${1:-swap-eth-usd}
alpha=${2:-1}
beta=${3:-2}
alpha_label=${ALPHA_LABEL:-alpha}
beta_label=${BETA_LABEL:-beta}
: "${SEPOLIA_RPC_URL:?load .env first}"
ALPHA_BID=1200000   # 1.2 USDC
BETA_BID=600000     # 0.6 USDC
OUTSIDER_BID=300000

# kept in broadcast/, which a forge build does not clear; owner-only, without the RPC URL
mkdir -p broadcast
umask 077
log="broadcast/m6-live-$([ -n "$dry" ] && echo dry-run || echo live)-$(date +%Y%m%d-%H%M%S).log"
exec > >(while IFS= read -r line; do printf '%s\n' "${line//"$SEPOLIA_RPC_URL"/<rpc url>}"; done | tee -a "$log") 2>&1
started=$(date +%s)

if [ -n "$dry" ]; then
  fork_block=$(($(cast block-number --rpc-url "$SEPOLIA_RPC_URL") - 5))
  port=$((20000 + RANDOM % 30000))
  node_log=$(mktemp -t m6-live-anvil.XXXXXX)
  "${ANVIL:-anvil}" --fork-url "$SEPOLIA_RPC_URL" --fork-block-number "$fork_block" --chain-id 31337 \
    --port "$port" ${DRY_BLOCK_TIME:+--block-time "$DRY_BLOCK_TIME"} >"$node_log" 2>&1 &
  node_pid=$!
  trap 'status=$?
    kill "$node_pid" 2>/dev/null || echo "m6-live: the fork node had already exited: see $node_log" >&2
    [ "$status" != 0 ] || rm -f "$node_log"' EXIT
  until grep -q "Listening on 127.0.0.1:$port" "$node_log"; do
    kill -0 "$node_pid" 2>/dev/null || die "the fork node did not start: see $node_log"
    sleep 1
  done
  export SEPOLIA_RPC_URL="http://127.0.0.1:$port"
  chain=31337
  # a fork keeps the time of the block it forked from: set it to now, so epochs line up with the clock
  cast rpc anvil_setTime "$(date +%s)" --rpc-url "$SEPOLIA_RPC_URL" >/dev/null
else
  chain=11155111
fi
rpc=$SEPOLIA_RPC_URL

# before anything is signed: the node is the one meant, on the chain meant
check_node() {
  if [ -n "$dry" ]; then
    kill -0 "$node_pid" 2>/dev/null || die "the fork node exited: see $node_log"
    cast rpc anvil_nodeInfo --rpc-url "$rpc" | grep -Eq "\"forkBlockNumber\": ?$fork_block[,}]" ||
      die "the node on port $port is not the fork started here"
  fi
  [ "$(cast chain-id --rpc-url "$rpc")" = "$chain" ] || die "the node is not on chain $chain"
}

send=(--rpc-url sepolia --broadcast --slow --skip-simulation)
step() {
  check_node
  forge script script/M6Live.s.sol:M6Live "${send[@]}" "$@"
}
view() { forge script script/M6Live.s.sol:M6Live --rpc-url sepolia "$@"; }
# a step that failed because a key's nonce moved (its agent sends from it too) is sent again
retry() {
  local attempt
  for attempt in 1 2 3 4 5 6; do
    "$@" && return
    echo "m6-live: attempt $attempt failed: $*" >&2
    sleep 5
  done
  die "gave up: $*"
}
DEPLOYER=4294967295
account() { view --sig "whois(uint32)" "$1" | sed -n 's/^ *account: *\(0x[0-9a-fA-F]*\).*/\1/p; s/^ *account  *\(0x[0-9a-fA-F]*\).*/\1/p' | head -1; }
epoch() { echo $(($(date +%s) / 300)); }
closed() { cast call "$SCOREBOOK_ADDRESS" 'lastClosed()(uint64)' --rpc-url "$rpc" | awk '{print $1}'; }
head_block() { cast block-number --rpc-url "$rpc"; }

# in a dry run the providers' scores, for `epoch`, are written into the fork
fake_scores() {
  local epoch=$1 provider inner slot value
  for provider in "$alpha_addr" "$beta_addr"; do
    inner=$(cast index uint256 $((epoch % 4)) 42)
    slot=$(cast index address "$provider" "$inner")
    value=$(python3 -I -c 'import sys; print("0x%064x" % ((6000 << 64) | int(sys.argv[1])))' "$epoch")
    cast rpc anvil_setStorageAt "$SCOREBOOK_ADDRESS" "$slot" "$value" --rpc-url "$rpc" >/dev/null
  done
}

# on a fork, time moves only with blocks: one block brings the head's clock to now
settle() { { [ -z "$dry" ] || [ -n "${DRY_BLOCK_TIME:-}" ]; } || cast rpc anvil_mine 0x1 --rpc-url "$rpc" >/dev/null; }

wait_epoch_start() {
  local offset=$(($(date +%s) % 300))
  [ "$offset" -lt 20 ] || { echo "waiting $((300 - offset + 3)) s for the next epoch"; sleep $((300 - offset + 3)); }
  settle
}

# until epoch `$1` has begun, and not at all once it has
wait_epoch() {
  [ "$(epoch)" -le "$1" ] || die "epoch $1, the only one the award is possible in, is over"
  while [ "$(epoch)" -lt "$1" ]; do
    echo "waiting for epoch $1"
    sleep $(((($1) * 300) - $(date +%s) + 3))
  done
  settle
  # the award simulates against the latest block, which can lag the clock by a block time
  until [ "$(cast block latest --field timestamp --rpc-url "$rpc")" -ge $(($1 * 300)) ]; do sleep 3; done
}

# the throwaway account sends from here: the same checks as for the other steps
send_as_outsider() {
  check_node
  cast send --private-key "$outsider_key" --rpc-url "$rpc" "$@"
}

# a block passed on a fork has to be mined
wait_block() {
  if [ -n "$dry" ] && [ -z "${DRY_BLOCK_TIME:-}" ]; then
    local missing=$(($1 - $(head_block)))
    [ "$missing" -le 0 ] || cast rpc anvil_mine "$(printf '0x%x' "$missing")" --rpc-url "$rpc" >/dev/null
    return
  fi
  until [ "$(head_block)" -ge "$1" ]; do sleep 6; done
}

forge build --force
check_node
settle
alpha_addr=$(account "$alpha")
beta_addr=$(account "$beta")
echo "alpha $alpha_addr, beta $beta_addr"
if [ -n "$dry" ]; then
  # the consents of a provider's accounts are signed for a chain id: sign them for the fork's
  for who in "$alpha:$alpha_label" "$beta:$beta_label"; do
    check_node
    retry forge script script/Ether8.s.sol:Ether8 "${send[@]}" --sig "claim(string,uint32,string)" \
      "${who#*:}" "${who%%:*}" "$intent"
  done
  # the fork is a little behind the keeper: close what is due, then give the scored epochs a score
  retry step --sig "closeScores()"
  fake_scores "$(closed)"
  fake_scores "$(epoch)"
  fake_scores $(($(epoch) - 1))
fi
echo "== 0: is the run ready"
view --sig "check(string,uint32,uint32)" "$intent" "$alpha" "$beta"
[ -z "$operators" ] || view --sig "checkBidders(string,uint32,string,uint32)" "$alpha_label" "$alpha" "$beta_label" "$beta"

# who pays for a provider's bid: the provider, or its bidding account
payer() {
  [ -n "$operators" ] || { echo "$1"; return; }
  view --sig "bidderIndex(uint32)" "$1" | sed -n 's/^ *bidder:\? *\([0-9][0-9]*\).*/\1/p' | head -1
}
alpha_payer=$(payer "$alpha")
beta_payer=$(payer "$beta")
[ -n "$alpha_payer" ] && [ -n "$beta_payer" ] || die "could not read the bidding accounts"

echo "== 1: USDC for the bids, and Permit2's allowance"
retry step --sig "fund(uint32,uint256)" "$alpha_payer" "$ALPHA_BID"
retry step --sig "fund(uint32,uint256)" "$beta_payer" "$BETA_BID"
retry step --sig "allowUsdc(uint32)" "$alpha_payer"
retry step --sig "allowUsdc(uint32)" "$beta_payer"
# an account alpha has not listed: new, funded for gas and one refused bid
outsider=$(cast wallet new --json)
outsider_key=$(python3 -I -c 'import json,sys; print(json.load(sys.stdin)[0]["private_key"])' <<<"$outsider")
outsider_addr=$(python3 -I -c 'import json,sys; print(json.load(sys.stdin)[0]["address"])' <<<"$outsider")
retry step --sig "fundOutsider(address,uint256,uint256)" "$outsider_addr" 2000000000000000 "$OUTSIDER_BID"
send_as_outsider "$USDC_SEPOLIA" "approve(address,uint256)" "$PERMIT2" "$(cast max-uint)" >/dev/null

echo "== 2: open the auction at the start of an epoch"
[ -z "$dry" ] || fake_scores "$(epoch)"
wait_epoch_start
# little may stand between the start of the epoch and the opening: the auction takes the time left
if [ -z "$dry" ]; then
  for _ in $(seq 5); do [ "$(closed)" -ge $(($(epoch) - 1)) ] && break; sleep 4; done
  [ "$(closed)" -ge $(($(epoch) - 1)) ] || retry step --sig "closeScores()"
else
  retry step --sig "closeScores()"
  fake_scores "$(epoch)"
  fake_scores $(($(epoch) - 1))
fi
open_out=$(step --sig "open(string)" "$intent" 2>&1) || { echo "$open_out" | tail -20; die "the auction was not opened"; }
echo "$open_out" | sed -n '/== Logs ==/,/^$/p'
end_block=$(sed -n 's/.*ends at block *\([0-9]*\).*/\1/p' <<<"$open_out" | head -1)
sale_epoch=$(sed -n 's/.*sale epoch *\([0-9]*\).*/\1/p' <<<"$open_out" | head -1)
[ -n "$end_block" ] && [ -n "$sale_epoch" ] || die "could not read the auction's end block and epoch"
echo "the sale is for epoch $sale_epoch"
auction=$(view --sig "auctionOf(string)" "$intent" | sed -n 's/^ *auction[: ]*\(0x[0-9a-fA-F]*\).*/\1/p' | head -1)

echo "== 3: bids"
retry step --sig "bid(uint32,uint32,string,string,uint128)" "$alpha_payer" "$alpha" "$alpha_label" "$intent" "$ALPHA_BID"
retry step --sig "bid(uint32,uint32,string,string,uint128)" "$beta_payer" "$beta" "$beta_label" "$intent" "$BETA_BID"

echo "== 4: the refused bid, from an account alpha has not listed"
max_price=$(python3 -I -c 'print(200 * ((1 << 96) // 10000))')
hook_data=$(cast abi-encode "f(string)" "$alpha_label")
send_as_outsider "$PERMIT2" "approve(address,address,uint160,uint48)" "$USDC_SEPOLIA" "$auction" "$OUTSIDER_BID" \
  "$(($(date +%s) + 3600))" >/dev/null
bad_args=("$auction" "submitBid(uint256,uint128,address,bytes)" "$max_price" "$OUTSIDER_BID" "$alpha_addr" "$hook_data")
echo "what the node says to it:"
cast call --from "$outsider_addr" --rpc-url "$rpc" "${bad_args[@]}" 2>&1 | sed -n '1,3p' | cut -c1-300 || true
echo "expected inside: AccountNotListed $(cast sig 'AccountNotListed(address)') for $outsider_addr"
bad=$(send_as_outsider --gas-limit 900000 --json "${bad_args[@]}" 2>/dev/null || true)
echo "refused bid: tx $(python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(d.get("transactionHash"), "status", d.get("status"), "gas", int(d.get("gasUsed","0x0"),16))' <<<"$bad")"

echo "== 5: exit and claim every bid"
wait_block $((end_block + 1))
retry step --sig "exitAll(string)" "$intent"
retry step --sig "claimAll(string)" "$intent"

echo "== 6: award in epoch $sale_epoch"
wait_epoch "$sale_epoch"
if [ -n "$dry" ]; then
  retry step --sig "closeScores()"
  fake_scores "$(($(epoch) - 1))"
else
  for _ in $(seq 15); do [ "$(closed)" -ge $(($(epoch) - 1)) ] && break; sleep 6; done
  [ "$(closed)" -ge $(($(epoch) - 1)) ] || retry step --sig "closeScores()"
fi
retry step --sig "award(string)" "$intent"
retry step --sig "sync(string)" "$intent"
retry step --sig "sweep(string)" "$intent"
view --sig "report(string)" "$intent" | sed -n '/== Logs ==/,/^$/p'

echo "== gas used, per transaction"
python3 -I - "$chain" "$started" <<'PY'
import glob, json, os, sys
chain, started = sys.argv[1], float(sys.argv[2])
rows = []
for path in glob.glob(f"broadcast/M6Live.s.sol/{chain}/run-*.json"):
    if os.path.getmtime(path) < started:
        continue
    run = json.load(open(path))
    names = {t["hash"]: t.get("function") for t in run.get("transactions", [])}
    for r in run.get("receipts", []):
        rows.append((int(r["blockNumber"], 16), names.get(r["transactionHash"]), int(r["gasUsed"], 16)))
for _, name, gas in sorted(rows):
    print(f"{gas:>12,}  {name}")
PY
echo "log: $log"
