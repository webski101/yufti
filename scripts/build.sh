#!/usr/bin/env bash
# Checks and builds the program, then refreshes the committed IDL.
set -euo pipefail
cd "$(dirname "$0")/.."
qora check main.qora
qora build main.qora --release
cp build/program.idl.json idl/yufti.json
sha256sum build/program.so
