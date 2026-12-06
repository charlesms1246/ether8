#!/usr/bin/env bash
# Fetches only the submodules the build needs. Do not use --recursive: it also pulls large,
# unrelated trees (the whole Optimism monorepo, among others).
set -euo pipefail
cd "$(dirname "$0")"

git submodule update --init -- lib/forge-std lib/contracts-v2 lib/v4-periphery lib/v4-hooks-public \
    lib/continuous-clearing-auction lib/cca-eligibility
git -C lib/contracts-v2 submodule update --init --depth 1 -- \
    contracts/lib/{openzeppelin-contracts,openzeppelin-contracts-upgradeable,ens-contracts,buffer,verifiable-factory,solady}
git -C lib/v4-periphery submodule update --init --depth 1 -- lib/v4-core
git -C lib/v4-periphery/lib/v4-core submodule update --init --depth 1 -- lib/solmate
git -C lib/continuous-clearing-auction submodule update --init --depth 1 -- lib/liquidity-launcher
