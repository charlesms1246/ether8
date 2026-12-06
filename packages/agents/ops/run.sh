#!/bin/bash
# One container, three kinds of work, each restarted if it ever stops:
#   - one prober for each slot in SLOTS (default 0-6), honest
#   - the payer funding of those slots, ahead of the probing, for as long as the job runs: the pool's
#     balance is watched by the monitor, which raises an alarm while there is time to top it up
#   - the watcher that delivers the orders routed to alpha and beta
# The account's key material is the AGENT_MNEMONIC environment variable (from a secret), which is
# never printed. Every line of output carries its source. Settings: AGENT_MNEMONIC, SEPOLIA_RPC_URL,
# SCOREBOOK_ADDRESS, ROUTE_HOOK, V4_QUOTER, USDC_SEPOLIA, ENS_UNIVERSAL_RESOLVER, ROOT_LABEL.
# NODE can name another program for a test.
set -u
NODE=${NODE:-node}
SLOTS=${SLOTS:-0 1 2 3 4 5 6}
FUND_AHEAD=8
PROVIDERS=alpha.providers.${ROOT_LABEL:-ether8}.eth,beta.providers.${ROOT_LABEL:-ether8}.eth
export NODE_OPTIONS="--dns-result-order=ipv4first --max-old-space-size=200"
# the container's first process gets no default action for these: end every child with it
trap 'kill 0' TERM INT

# keep NAME: run COMMAND again, after a pause, whenever it ends. The node URL is hidden from output.
keep() {
  local name=$1; shift
  while :; do
    "$@" 2>&1 | sed -u "s|${SEPOLIA_RPC_URL:-@@none@@}|<rpc>|g; s/^/[$name] /"
    echo "[$name] ended, starting again in 10 s"
    sleep 10
  done
}

# Each pass tops up the next FUND_AHEAD epochs; payers already funded are skipped.
fund() {
  while :; do
    for slot in $SLOTS; do
      timeout 900 "$NODE" src/cli.ts fund --slot "$slot" --epochs "$FUND_AHEAD" --payers 10 --amount 1000 2>&1 | grep -v "^ " | tail -n 4
    done
    sleep 240
  done
}

for slot in $SLOTS; do
  keep "prober-$slot" "$NODE" src/cli.ts run --slot "$slot" --providers "$PROVIDERS" --requests probes.json --max-price 1000 --calls 5 &
done
keep fund fund &
keep watch "$NODE" provider/src/orders-cli.ts watch &
wait
