#!/usr/bin/env bash
# Regenerates the conformance vectors (git-ignored) that the verifier test suites read.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
(cd "$root/lean" && LEAN_NUM_THREADS="${LEAN_NUM_THREADS:-4}" lake exe vectors)
(cd "$root/packages/vectors" && npm install --silent --no-audit --no-fund && npm run -s sign)
