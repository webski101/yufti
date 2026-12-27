#!/usr/bin/env bash
# Source-level checks of the four pure pricing functions. Reports go to reports/.
# Instructions are outside Qora's provable subset, hence one --function at a time.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p reports
one() {
  local f=$1
  qora prove main.qora --function "$f" --json --out "reports/prove-$f.json" > /dev/null
  qora test --property main.qora --function "$f" --cases 1000 --seed 42 --json --out "reports/property-$f.json" > /dev/null
  qora test --fuzz main.qora --function "$f" --cases 10000 --seed 42 --json --out "reports/fuzz-$f.json" > /dev/null
}
pids=()
for f in next_highest next_second clearing_price refund_after; do one "$f" & pids+=($!); done
for p in "${pids[@]}"; do wait "$p"; done

# The broken fixture must fail. If Z3 accepts it, the proofs above mean nothing.
if qora prove proofs/broken.qora --json --out reports/broken-counterexamples.json > /dev/null 2>&1; then
  echo "error: Z3 accepted proofs/broken.qora" >&2; exit 1
fi
node scripts/report.mjs
