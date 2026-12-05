#!/usr/bin/env bash
# Runs both ENSIP-28 verifiers against freshly generated vectors and writes a summary report.
# Test failures never abort the run: they are recorded, and the report says "conformant": false.
set -uo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
report="$root/reports/ensip28-conformance.json"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
rm -f "$report"

"$root/scripts/vectors.sh" >/dev/null || { echo "vector generation failed" >&2; exit 1; }
vectors="$root/lean/vectors/ensip28.vectors.json"

(cd "$root/packages/ensip28" && npm install --silent --no-audit --no-fund >/dev/null \
  && ENSIP28_VECTORS="$vectors" node --test --test-reporter=tap "test/*.test.ts") >"$tmp/ts.tap" 2>&1
ts_exit=$?
(cd "$root/contracts" && forge test --match-path 'test/ensip28/*' --json) >"$tmp/sol.json" 2>"$tmp/sol.err"
sol_exit=$?

python3 - "$vectors" "$tmp" "$ts_exit" "$sol_exit" "$root" >"$report" <<'PY'
import json, re, subprocess, sys
vectors, tmp, ts_exit, sol_exit, root = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
v = json.load(open(vectors))
tap = open(f"{tmp}/ts.tap").read()

def count(k):
    m = re.search(rf"^# {k} (\d+)", tap, re.M)
    return int(m.group(1)) if m else None

try:
    sol = json.load(open(f"{tmp}/sol.json"))
    sol_tests = {n: r["status"] for s in sol.values() for n, r in s["test_results"].items()}
except (ValueError, KeyError, AttributeError):
    sol_tests = {}
required = {"test_vectors()", "test_returnBombIsBounded()"}

git = lambda *a: subprocess.run(["git", "-C", root, *a], capture_output=True, text=True).stdout.strip()
tests, passed = count("tests"), count("pass")
print(json.dumps({
    "spec": "ENSIP-28 (name-owned accounts)",
    "commit": git("rev-parse", "--short", "HEAD"),
    "dirty": git("status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty") != "",
    "vectors": {"cases": len(v["cases"]), "accounts": sum(len(c["accounts"]) for c in v["cases"]),
                "source": "lean/Export.lean via packages/vectors"},
    "typescript": {"package": "packages/ensip28", "exit": ts_exit, "tests": tests, "pass": passed, "fail": count("fail")},
    "solidity": {"library": "contracts/src/ensip28/Ensip28Verifier.sol", "exit": sol_exit, "tests": sol_tests},
    "conformant": ts_exit == 0 and sol_exit == 0 and bool(tests) and passed == tests
                  and required <= sol_tests.keys() and all(s == "Success" for s in sol_tests.values()),
}, indent=2))
PY
[ -s "$tmp/sol.err" ] && { echo "forge stderr:" >&2; cat "$tmp/sol.err" >&2; }
cat "$report"
python3 -c "import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))[\"conformant\"] else 1)" "$report"
