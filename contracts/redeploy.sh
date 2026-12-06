#!/usr/bin/env bash
# Deploys a whole new tree on Sepolia and brings the providers into it. Load .env first.
# Usage: ENS_TREE_SALT=<new salt> ./redeploy.sh <intent> <label:mnemonic-index:agent-id>...
# Pass --dry-run before the intent to simulate the first step only and send nothing.
set -euo pipefail
cd "$(dirname "$0")"
: "${ENS_TREE_SALT:?set a salt that was not used before}"
export ENS_TREE_SALT

send=(--broadcast --slow --skip-simulation)
dry=
if [ "${1:-}" = --dry-run ]; then
  send=()
  dry=1
  shift
fi
intent=$1
shift

# a cache left by other builds can lack the script's bytecode
forge build --force

step() { forge script script/Ether8.s.sol:Ether8 --rpc-url sepolia "${send[@]}" "$@"; }

step
[ -z "$dry" ] || exit 0
step --sig "intent(string)" "$intent"
for provider in "$@"; do
  IFS=: read -r label index agent <<<"$provider"
  step --sig "spawn(string,uint32)" "$label" "$index"
  step --sig "records(string,uint32,uint256)" "$label" "$index" "$agent"
  step --sig "claim(string,uint32,string)" "$label" "$index" "$intent"
done
