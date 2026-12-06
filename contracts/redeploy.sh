#!/usr/bin/env bash
# The whole redeploy, in order. Load .env, then the secrets: set -a; . ./.env; . ~/.config/ether8/secrets.env; set +a.
#
# Usage: ENS_TREE_SALT=<new salt> ./redeploy.sh [--dry-run | --resume] <intent> <label:mnemonic-index:agent-id>...
#
# --dry-run  run every step against a fork of Sepolia that this script starts on a free port. The
#            fork has another chain id, so nothing signed for it is valid on Sepolia.
# --resume   finish an interrupted run at the same salt. Set REUSE_ROUTE_HOOK to the hook it had
#            already deployed, or a second one is deployed. The block the run began at is kept in
#            broadcast/ and reused: claims made before the resume are indexed from there.
#
# The log goes to broadcast/ as well (`forge build --force` clears out/). Each opt-in step is one
# transaction, repeated when the provider's nonce moved because its agent sent from the same key;
# so are spawning, sealing and claiming. The log omits the RPC URL and is readable by its owner only.
#
# Needs SEARCH_GATEWAY_URLS and SEARCH_GATEWAY_SIGNER (placeholders in a dry run) and the indexer's
# packages installed. CRAWL_ARGS changes what is indexed. ANVIL may name another path to anvil.
set -euo pipefail
cd "$(dirname "$0")"
die() { echo "redeploy: $*" >&2; exit 1; }
: "${ENS_TREE_SALT:?set a salt that was not used before}"
export ENS_TREE_SALT

dry=
resume=
case "${1:-}" in
  --dry-run) dry=1 && shift ;;
  --resume) resume=1 && shift ;;
esac
# kept apart from out/, which a forge build clears; readable by this user only, and without the
# RPC URL, which cast and forge print in their connection errors
mkdir -p broadcast
umask 077
log="broadcast/redeploy-${ENS_TREE_SALT//[^A-Za-z0-9._-]/_}-$([ -n "$dry" ] && echo dry-run || echo live).log"
exec > >(while IFS= read -r line; do printf '%s\n' "${line//"$SEPOLIA_RPC_URL"/<rpc url>}"; done | tee -a "$log") 2>&1
intent=${1:?name the intent}
shift
[ $# -gt 0 ] || die "name at least one provider as label:mnemonic-index:agent-id"
providers=("$@")
labels=$(printf '%s\n' "${providers[@]}" | cut -d: -f1 | paste -sd,)
: "${SEPOLIA_RPC_URL:?load .env first}"

if [ -n "$dry" ]; then
  # a few blocks back: a public node can lag behind the latest block it reports
  fork_block=$(($(cast block-number --rpc-url "$SEPOLIA_RPC_URL") - 5))
  # a random port: anvil refuses one that is taken, and the run stops
  port=$((20000 + RANDOM % 30000))
  log=$(mktemp -t ether8-anvil.XXXXXX)
  "${ANVIL:-anvil}" --fork-url "$SEPOLIA_RPC_URL" --fork-block-number "$fork_block" --chain-id 31337 \
    --port "$port" >"$log" 2>&1 &
  anvil_pid=$!
  # the log names the node this one forked from: kept only when something went wrong
  trap 'status=$?
    kill "$anvil_pid" 2>/dev/null || echo "redeploy: the fork node had already exited: see $log" >&2
    [ "$status" != 0 ] || rm -f "$log"' EXIT
  # only the node started here writes to this log, and only once it holds the port
  until grep -q "Listening on 127.0.0.1:$port" "$log"; do
    kill -0 "$anvil_pid" 2>/dev/null || die "the fork node did not start: see $log"
    sleep 1
  done
  export SEPOLIA_RPC_URL="http://127.0.0.1:$port"
  chain=31337
  export SEARCH_GATEWAY_URLS="${SEARCH_GATEWAY_URLS:-https://gateway.invalid/lookup}"
  export SEARCH_GATEWAY_SIGNER="${SEARCH_GATEWAY_SIGNER:-$ROOT_NAME_OWNER}"
  CRAWL_ARGS="${CRAWL_ARGS:---sources ether8 --liveness}"
  # kept apart from the index the gateway is built from
  crawl_dir="$PWD/out/dry-run-index"
else
  chain=11155111
  CRAWL_ARGS="${CRAWL_ARGS:---sources ether8,cdp,circle,mcp,defillama --liveness}"
  crawl_dir="$PWD/../packages/indexer/out"
fi
: "${SEARCH_GATEWAY_URLS:?}" "${SEARCH_GATEWAY_SIGNER:?}"
export INDEX_ROOT_JSON="$crawl_dir/root.json"

# before anything is signed: the node is the one meant, on the chain meant
check_node() {
  if [ -n "$dry" ]; then
    kill -0 "$anvil_pid" 2>/dev/null || die "the fork node exited: see $log"
    cast rpc anvil_nodeInfo --rpc-url "$SEPOLIA_RPC_URL" | grep -Eq "\"forkBlockNumber\": ?$fork_block[,}]" ||
      die "the node on port $port is not the fork started here"
  fi
  [ "$(cast chain-id --rpc-url "$SEPOLIA_RPC_URL")" = "$chain" ] || die "the node is not on chain $chain"
}

send=(--rpc-url sepolia --broadcast --slow --skip-simulation)
step() {
  check_node
  forge script script/Ether8.s.sol:Ether8 "${send[@]}" "$@"
}
router() {
  check_node
  forge script script/DeployRouteHook.s.sol:DeployRouteHook "${send[@]}" "$@"
}
# the NAME=value lines of a script's output
lines() { sed -n 's/^ *\([A-Z][A-Z0-9_]*=0x[0-9a-fA-F]*\)$/\1/p'; }
export_lines() { while IFS= read -r line; do export "${line?}"; done <<<"$1"; }

# a cache left by other builds can lack a script's bytecode
forge build --force
check_node
new=$(forge script script/Ether8.s.sol:Ether8 --rpc-url sepolia --sig "addresses(string,string[])" "$intent" "[$labels]" | lines)
export_lines "$new"
if [ -z "$resume" ] && [ "$(cast code "$ETHER8_ROOT_REGISTRY" --rpc-url "$SEPOLIA_RPC_URL")" != 0x ]; then
  die "a tree already exists at salt $ENS_TREE_SALT: use a new salt, or --resume to finish a run"
fi
# where this run began: a resumed one must index from there, as finished claims are not logged again
record="broadcast/redeploy-$chain-${ENS_TREE_SALT//[^A-Za-z0-9._-]/_}.from-block"
if [ -n "$resume" ]; then
  [ -s "$record" ] || die "no record of where this run began: write the block of its first transaction to contracts/$record"
else
  mkdir -p broadcast
  cast block-number --rpc-url "$SEPOLIA_RPC_URL" >"$record"
fi
ETHER8_FROM_BLOCK=$(<"$record")
export ETHER8_FROM_BLOCK

# a step that failed because the key's nonce moved is sent again; each is safe to repeat
retry() {
  local attempt
  for attempt in 1 2 3 4 5 6; do
    "$@" && return
    echo "redeploy: attempt $attempt failed: $*" >&2
    sleep 5
  done
  die "gave up: $*"
}

echo "== 1, 2, 5: tree, books, awarder and sponsored market"
# one step: the awarder takes the market as its sponsor before the ranker owns it
step
step --sig "intent(string)" "$intent"
for provider in "${providers[@]}"; do
  IFS=: read -r label index agent <<<"$provider"
  # these send from the providers' keys, which their agents use too
  retry step --sig "spawn(string,uint32)" "$label" "$index"
  retry step --sig "records(string,uint32,uint256)" "$label" "$index" "$agent"
  retry step --sig "claim(string,uint32,string)" "$label" "$index" "$intent"
done

echo "== 3: search resolver and index root"
step --sig "search()"

echo "== 4: crawl the index and commit its root"
rm -f "$crawl_dir/root.json" "$crawl_dir/entries.jsonl"
# shellcheck disable=SC2086 # CRAWL_ARGS is a list of arguments
(cd ../packages/indexer && ETHER8_INTENTS="$intent" node --dns-result-order=ipv4first src/cli.ts crawl $CRAWL_ARGS --out "$crawl_dir")
live=$(python3 -I -c '
import json, sys
entries = (json.loads(line) for line in open(sys.argv[1]) if line.strip())
print(sum(e["intent"] == sys.argv[2] and e["status"] == "live" for e in entries))' "$crawl_dir/entries.jsonl" "$intent")
[ "$live" -gt 0 ] || die "the index has no live entry for $intent: nothing was committed"
echo "live entries for $intent: $live"
step --sig "commitIndex()"

echo "== 6: route hook with the organic and sponsored pools"
if [ -n "${REUSE_ROUTE_HOOK:-}" ]; then
  routed="ROUTE_HOOK=$REUSE_ROUTE_HOOK"
else
  output=$(router)
  echo "$output"
  routed=$(lines <<<"$output")
fi
export_lines "$routed"

echo "== 7: providers opt in"
for provider in "${providers[@]}"; do
  IFS=: read -r _ index _ <<<"$provider"
  retry router --sig "fundBonds(uint32)" "$index"
  retry router --sig "approveBonds(uint32)" "$index"
  retry router --sig "optIn(uint32,string)" "$index" "$intent"
  retry router --sig "optIn(uint32,string)" "$index" "featured.$intent"
done

echo
echo "== .env lines${dry:+ (dry run: nothing was sent to Sepolia)}"
printf '%s\n' "$new" "$routed" "ETHER8_FROM_BLOCK=$ETHER8_FROM_BLOCK" "ENS_TREE_SALT=$ENS_TREE_SALT"
echo
echo "== 8: keeper environment"
printf 'INTENTS=%s\n' "$intent"
printf '%s\n' "$new" "$routed" | grep -E '^(SCOREBOOK_ADDRESS|ORGANIC_RANKER_ADDRESS|SPONSORED_MARKET|ROUTE_HOOK)='
echo "Then: update the keeper job with these, rebuild the gateway from the crawl's out/ directory, and register the probers."
